import { acceptDelivery, GitProxyRefused, gitProxy, noRedirectTransport, parseLeaseGrant } from "@cf-ci/github"
import { asBucket, content, handleGet, handlePut, handleTurbo, verifyToken } from "@cf-ci/blobs"
import { consoleHtml, consoleCsp } from "@cf-ci/console"
import { WorkerEntrypoint } from "cloudflare:workers"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Metric from "effect/Metric"
import * as Redacted from "effect/Redacted"
import { httpErrors, httpLatency, httpRequests } from "./observability.ts"
import { api } from "./api.ts"
import { assets } from "./assets.ts"
import { config, type Env } from "./config.ts"
import { bounded, message, parseToken, sameText } from "./util.ts"
import { ociRoute } from "./oci.ts"
import { normalizedRepo, parseRef } from "@cf-ci/plan"
import { hookRoute } from "./hooks.ts"
import { APT_HOSTS, DOWNLOAD_HOSTS, IMAGE_PULL_HOSTS } from "./policy.ts"
import { jwksDocument, openidConfiguration, type OidcPublicJwk } from "./oidc.ts"

interface OidcJwksHubStub {
  oidcJwks(): Promise<ReadonlyArray<OidcPublicJwk>>
}

const encoder = new TextEncoder()

const b64urlBytes = (bytes: Uint8Array): string => {
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")
}

const unb64urlBytes = (text: string): Uint8Array<ArrayBuffer> | undefined => {
  if (text.length === 0 || !/^[A-Za-z0-9_-]+$/.test(text)) return undefined
  const pad = (4 - (text.length % 4)) % 4
  const normalized = text.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat(pad)
  try {
    const binary = atob(normalized)
    const out = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
    return out
  } catch {
    return undefined
  }
}

export const signPreviewToken = async (signingKey: string, attemptId: string, expSec: number): Promise<string> => {
  const key = await crypto.subtle.importKey("raw", encoder.encode(signingKey), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const payload = encoder.encode(`cf-ci/preview/v1:${attemptId}:${expSec}`)
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, payload))
  return `${expSec}.${b64urlBytes(sig)}`
}

export const verifyPreviewToken = async (signingKey: string, attemptId: string, token: string, nowSec = Math.floor(Date.now() / 1000)): Promise<boolean> => {
  if (signingKey.length === 0) return false
  const parts = token.split(".")
  if (parts.length !== 2 || !parts[0] || !parts[1]) return false
  const expSec = Number(parts[0])
  if (!Number.isSafeInteger(expSec) || nowSec >= expSec) return false
  const sig = unb64urlBytes(parts[1])
  if (sig === undefined) return false
  const key = await crypto.subtle.importKey("raw", encoder.encode(signingKey), { name: "HMAC", hash: "SHA-256" }, false, ["verify"])
  const payload = encoder.encode(`cf-ci/preview/v1:${attemptId}:${expSec}`)
  return crypto.subtle.verify("HMAC", key, sig, payload)
}

const text = (status: number, body: string): Response => new Response(body, { status })
const json = (status: number, body: string | undefined): Response => new Response(body ?? "null", { status, headers: { "content-type": "application/json" } })
const bytesOf = (b64: string): Uint8Array => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
let advertised: { readonly at: number; readonly body: ArrayBuffer } | undefined
const MAX_DELIVERY = 25 * 1024 * 1024

const attempt = (env: Env, id: string) => env.ATTEMPT.getByName(id, { locationHint: config().locationHint })

/** Everything a sandbox may call. Each route proves itself with the attempt's own token; none trusts an address. */
export const sandboxRoutes = async (request: Request, env: Env, ctx: { waitUntil(p: Promise<unknown>): void }): Promise<Response | undefined> => {
  const url = new URL(request.url)
  const path = url.pathname
  if (path.startsWith("/runner/") && request.method === "GET") {
    const headers = { "cache-control": "public, max-age=31536000, immutable" }
    if (path === `/runner/${assets.runnerDigest}.mjs`) return new Response(bytesOf(assets.runner), { headers: { ...headers, "content-type": "text/javascript" } })
    if (path === `/runner/${assets.homeDigest}.tgz`) return new Response(bytesOf(assets.home), { headers: { ...headers, "content-type": "application/gzip" } })
    return text(404, "unknown runner")
  }
  if (path === "/claim" || path === "/evaluate/claim" || path === "/sync" || path === "/evaluate/result") {
    if (request.method !== "POST") return text(405, "POST")
    const who = parseToken(request.headers.get("authorization"))
    if (who === undefined) return text(401, "no token")
    const raw = await bounded(request, path === "/evaluate/result" ? 24 * 1024 * 1024 : 2 * 1024 * 1024)
    if (raw === undefined) return text(413, "too large")
    const body = new TextDecoder().decode(raw)
    const stub = attempt(env, who.attempt)
    if (path === "/sync") { const r = await stub.sync(who.token, body); return json(r.status, r.body) }
    if (path === "/evaluate/result") return text(await stub.evaluated(who.token, body), "")
    let parsed: unknown
    try { parsed = JSON.parse(body) } catch { return text(400, "not JSON") }
    const nonce = (parsed as { nonce?: unknown } | null)?.nonce
    if (typeof nonce !== "string" || nonce.length < 8 || nonce.length > 200) return text(400, "nonce")
    const r = await stub.claim(who.token, nonce, path === "/claim" ? "job" : "evaluate", Number((parsed as { bootMillis?: unknown }).bootMillis) || 0)
    return json(r.status, r.body)
  }
  if (path.startsWith("/git/")) {
    const who = parseToken(request.headers.get("authorization"))
    const grant = who === undefined ? null : await attempt(env, who.attempt).authorize(who.token)
    if (grant === null) return text(401, "no lease")
    // Under protocol v2 this reply is the server's capabilities and names no refs, so it is the same for everyone.
    const advert = /^version=2\b/.test(request.headers.get("git-protocol") ?? "") && url.searchParams.get("service") === "git-upload-pack" && path === `/git/${grant.repository}/info/refs`
    if (advert && advertised !== undefined && Date.now() - advertised.at < 600_000) return new Response(advertised.body, { headers: { "content-type": "application/x-git-upload-pack-advertisement", "cache-control": "no-cache" } })
    const exit = await Effect.runPromiseExit(Effect.gen(function* () {
      const lease = yield* parseLeaseGrant({ repository: grant.repository, contents: grant.contents })
      return yield* gitProxy({
        request, grant: lease,
        token: (contents) => Effect.tryPromise(() => env.HUB.getByName(grant.repository.toLowerCase(), { locationHint: config().locationHint }).gitToken(grant.repository, grant.installationId, contents)).pipe(Effect.map(Redacted.make)),
      })
    }).pipe(Effect.provide(noRedirectTransport)))
    if (Exit.isSuccess(exit)) {
      if (!advert || exit.value.status !== 200) return exit.value
      const body = await exit.value.arrayBuffer()
      if (body.byteLength < 2048 && new TextDecoder().decode(body).includes("version 2")) advertised = { at: Date.now(), body }
      return new Response(body, { headers: exit.value.headers })
    }
    const failed = exit.cause.reasons.find((r) => r._tag === "Fail")
    if (failed?._tag === "Fail" && failed.error instanceof GitProxyRefused) return text(failed.error.status, failed.error.reason)
    return text(502, "git upstream")
  }
  if (path.startsWith("/bundle/")) {
    const who = parseToken(request.headers.get("authorization"))
    if (who === undefined || (await attempt(env, who.attempt).authorize(who.token)) === null) return text(401, "no lease")
    const bytes = await content.get(env.BUCKET, path.slice("/bundle/".length)).catch(() => null)
    return bytes === null ? text(404, "no bundle") : new Response(bytes, { headers: { "content-type": "application/octet-stream" } })
  }
  if (path === "/oidc") {
    if (request.method !== "POST") return text(405, "POST")
    const who = parseToken(request.headers.get("authorization"))
    if (who === undefined) return text(401, "no token")
    const raw = await bounded(request, 8192)
    if (raw === undefined) return text(413, "too large")
    let parsed: unknown
    try { parsed = JSON.parse(new TextDecoder().decode(raw)) } catch { return text(400, "not JSON") }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return text(400, "invalid body")
    const obj = parsed as { readonly aud?: unknown; readonly audience?: unknown; readonly ttlSec?: unknown }
    const audience = typeof obj.aud === "string" ? obj.aud : typeof obj.audience === "string" ? obj.audience : undefined
    if (audience === undefined) return text(400, "audience is required")
    if (obj.ttlSec !== undefined && typeof obj.ttlSec !== "number") return text(400, "ttlSec must be a number")
    const res = await attempt(env, who.attempt).mintOidc(who.token, audience, obj.ttlSec)
    return res.ok ? Response.json({ token: res.token }, { status: 200 }) : text(res.status, res.reason)
  }
  if (path.startsWith("/oci/")) {
    const who = parseToken(request.headers.get("authorization"))
    const oci = who === undefined ? null : await attempt(env, who.attempt).ociRefs(who.token)
    if (oci === null) return text(401, "no lease")
    const refs = oci.refs.map(parseRef)
    const allowed = refs.map(normalizedRepo)
    return ociRoute(request, {
      bucket: asBucket(env.BUCKET),
      allowed,
      tags: refs.flatMap((r, i) => (r.tag === undefined ? [] : [`${allowed[i]}:${r.tag}`])),
      ...(oci.registryAuth === undefined ? {} : { registryAuth: oci.registryAuth }),
    })
  }
  if (path === "/blob") {
    const claims = await verifyToken(Redacted.make(env.SIGNING_KEY), url.searchParams.get("token") ?? "", Math.floor(Date.now() / 1000)).catch(() => undefined)
    if (claims?.use === "get" && (request.method === "GET" || request.method === "HEAD")) return handleGet(env.BUCKET, request, claims, { cache: caches.default, waitUntil: (p) => ctx.waitUntil(p) })
    if (claims?.use === "put") return handlePut(env.BUCKET, request, claims)
    return text(401, "bad token")
  }
  if (path.startsWith("/turbo/")) {
    const token = /^Bearer (\S+)$/.exec(request.headers.get("authorization") ?? "")?.[1] ?? ""
    const claims = await verifyToken(Redacted.make(env.SIGNING_KEY), token, Math.floor(Date.now() / 1000)).catch(() => undefined)
    if (claims?.use !== "turbo") return text(401, "bad token")
    return handleTurbo(env.BUCKET, request, claims, { prefix: "/turbo" })
  }
  return undefined
}

/** An entry is a host, or `*.` and the end of one. */
const listed = (hosts: ReadonlyArray<string>, host: string): boolean => hosts.some((h) => h === host || (h.startsWith("*.") && host.endsWith(h.slice(1))))

/** Pure policy check for external HTTP/HTTPS egress from a sandbox. */
export const egressDecision = (
  url: URL,
  method: string,
  props: { readonly hosts: ReadonlyArray<string>; readonly imageWrites?: boolean },
): { readonly allow: true } | { readonly allow: false; readonly reason: string } => {
  if (url.port !== "" || !listed(props.hosts, url.hostname)) {
    return { allow: false, reason: `cf-ci: ${url.hostname} is not allowed for this job` }
  }
  const isApt = listed(APT_HOSTS, url.hostname)
  if (url.protocol !== "https:" && !(isApt && url.protocol === "http:")) {
    return { allow: false, reason: `cf-ci: ${url.hostname} is not allowed for this job` }
  }
  if ((isApt || listed(DOWNLOAD_HOSTS, url.hostname)) && method !== "GET" && method !== "HEAD") {
    return { allow: false, reason: `cf-ci: ${url.hostname} allows only GET and HEAD: package registries are read-only through this gateway` }
  }
  if (props.imageWrites !== true && listed(IMAGE_PULL_HOSTS, url.hostname) && method !== "GET" && method !== "HEAD") {
    return { allow: false, reason: `cf-ci: ${url.hostname} allows only GET and HEAD: image registries are read-only through this gateway` }
  }
  return { allow: true }
}

/** A sandbox without internet reaches only this. `props` come from the Durable Object, never from the sandbox. */
export class Egress extends WorkerEntrypoint<Env, { attempt: string; hosts: ReadonlyArray<string>; injected?: ReadonlyArray<string>; imageWrites?: boolean }> {
  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    if (url.hostname === "cf-ci.internal") {
      // The sandbox may only speak for its own attempt, whatever token it presents. Turbo's token names a cache, not an attempt.
      const who = url.pathname.startsWith("/turbo/") ? undefined : parseToken(request.headers.get("authorization"))
      if (who !== undefined && who.attempt !== this.ctx.props.attempt) return text(403, "not this attempt")
      return (await sandboxRoutes(request, this.env, this.ctx)) ?? text(404, "not found")
    }
    const decision = egressDecision(url, request.method, this.ctx.props)
    if (!decision.allow) return text(403, decision.reason)
    const added = this.ctx.props.injected?.includes(url.hostname) === true ? await attempt(this.env, this.ctx.props.attempt).headersFor(url.hostname) : []
    if (added === null) return text(503, "cf-ci: secrets are not available")
    const headers = new Headers(request.headers)
    for (const h of added) headers.set(h.header, h.value)
    // Redirects go back to the sandbox: following one here would carry the header, and the request, to a host it may not reach.
    return fetch(new Request(request, { headers, redirect: "manual" }))
  }
}

const previewRoute = async (request: Request, env: Env): Promise<Response> => {
  const url = new URL(request.url)
  const rest = url.pathname.slice("/preview/".length)
  const slash = rest.indexOf("/")
  const rawAttempt = slash === -1 ? rest : rest.slice(0, slash)
  let attemptId: string
  try { attemptId = decodeURIComponent(rawAttempt) } catch { return text(400, "bad preview path") }
  if (attemptId.length === 0 || attemptId.length > 512 || attemptId.includes("/") || attemptId.includes("..") || /[\u0000-\u001f\u007f]/.test(attemptId)) {
    return text(400, "bad preview attempt")
  }
  const bearer = /^Bearer (\S+)$/.exec(request.headers.get("authorization") ?? "")?.[1] ?? ""
  const isOperator = env.OPERATOR_TOKEN.length >= 20 && sameText(bearer, env.OPERATOR_TOKEN)
  const previewToken = url.searchParams.get("_preview")
  const hasPreviewToken = previewToken !== null && await verifyPreviewToken(env.SIGNING_KEY, attemptId, previewToken)
  if (!isOperator && !hasPreviewToken) return text(401, "unauthorized")
  return attempt(env, attemptId).preview(request)
}

const route = async (request: Request, env: Env, ctx: ExecutionContext): Promise<Response> => {
  const url = new URL(request.url)
  if (url.pathname === "/.well-known/openid-configuration" && request.method === "GET") {
    return Response.json(openidConfiguration(env.PUBLIC_URL), { status: 200, headers: { "cache-control": "public, max-age=300" } })
  }
  if (url.pathname === "/.well-known/jwks.json" && request.method === "GET") {
    const keys = await (env.HUB.getByName("@install", { locationHint: config().locationHint }) as unknown as OidcJwksHubStub).oidcJwks()
    return Response.json(jwksDocument(keys), { status: 200, headers: { "cache-control": "public, max-age=300" } })
  }
  if (url.pathname === "/github" && request.method === "POST") return await webhook(request, env)
  if (url.pathname.startsWith("/hooks/")) return await hookRoute(request, env)
  const routed = await sandboxRoutes(request, env, ctx)
  if (routed !== undefined) return routed
  if (url.pathname.startsWith("/preview/")) return await previewRoute(request, env)
  if (url.pathname.startsWith("/api/")) return await api(request, env)
  if (url.pathname === "/" && request.method === "GET") {
    return new Response(consoleHtml, { headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": consoleCsp, "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "cache-control": "no-store" } })
  }
  return text(404, "not found")
}

const observed = (request: Request, env: Env, ctx: ExecutionContext, started: number) =>
  Effect.tryPromise(() => route(request, env, ctx)).pipe(
    Effect.withSpan("http.request", {
      kind: "server",
      attributes: { "http.method": request.method, "http.route": new URL(request.url).pathname },
    }),
    Effect.annotateLogs({ service: "cf-ci", "http.method": request.method }),
    Effect.ensuring(Metric.update(httpRequests, 1)),
    Effect.tapError(() => Metric.update(httpErrors, 1)),
    Effect.tap(() => Metric.update(httpLatency, Date.now() - started)),
    Effect.exit,
  )

export const handler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const exit = await Effect.runPromise(observed(request, env, ctx, Date.now()))
    if (Exit.isFailure(exit)) {
      console.error(message(exit.cause))
      return text(500, "internal error")
    }
    return exit.value
  },
}

const webhook = async (request: Request, env: Env): Promise<Response> => {
  const secret = env.GITHUB_WEBHOOK_SECRET?.trim() ?? ""
  if (secret === "") return text(503, "github webhook secret is not configured")
  const body = await bounded(request, MAX_DELIVERY)
  if (body === undefined) return text(413, "too large")
  const exit = await Effect.runPromiseExit(acceptDelivery(Redacted.make(secret), request.headers, body))
  if (Exit.isFailure(exit)) return text(400, "delivery refused")
  const d = exit.value
  if (d._tag === "Ignored" || d.repository === undefined) return text(202, "ignored")
  const name = d.repository.fullName
  if (!config().repositories.some((r) => r.toLowerCase() === name.toLowerCase())) return text(202, "repository not configured")
  await env.HUB.getByName(name.toLowerCase(), { locationHint: config().locationHint }).deliver(name, d)
  return text(202, "accepted")
}
