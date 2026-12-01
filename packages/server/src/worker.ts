import { acceptDelivery, GitProxyRefused, gitProxy, noRedirectTransport, parseLeaseGrant } from "@cf-ci/github"
import { content, handleGet, handlePut, handleTurbo, verifyToken } from "@cf-ci/blobs"
import { consoleHtml, consoleCsp } from "@cf-ci/console"
import { WorkerEntrypoint } from "cloudflare:workers"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Redacted from "effect/Redacted"
import { api } from "./api.ts"
import { assets } from "./assets.ts"
import { config, type Env } from "./config.ts"
import { message, parseToken } from "./util.ts"

const text = (status: number, body: string): Response => new Response(body, { status })
const json = (status: number, body: string | undefined): Response => new Response(body ?? "null", { status, headers: { "content-type": "application/json" } })
const bytesOf = (b64: string): Uint8Array => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
let advertised: { readonly at: number; readonly body: ArrayBuffer } | undefined
const MAX_DELIVERY = 25 * 1024 * 1024

const attempt = (env: Env, id: string) => env.ATTEMPT.getByName(id, { locationHint: config().locationHint })

const bounded = async (request: Request, max: number): Promise<Uint8Array | undefined> => {
  if (Number(request.headers.get("content-length") ?? "0") > max) return undefined
  const body = new Uint8Array(await request.arrayBuffer())
  return body.length > max ? undefined : body
}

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

/** A sandbox without internet reaches only this. `props` come from the Durable Object, never from the sandbox. */
export class Egress extends WorkerEntrypoint<Env, { attempt: string; hosts: ReadonlyArray<string> }> {
  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    if (url.hostname === "cf-ci.internal") {
      // The sandbox may only speak for its own attempt, whatever token it presents.
      const who = parseToken(request.headers.get("authorization"))
      if (who !== undefined && who.attempt !== this.ctx.props.attempt) return text(403, "not this attempt")
      return (await sandboxRoutes(request, this.env, this.ctx)) ?? text(404, "not found")
    }
    if (url.protocol === "https:" && this.ctx.props.hosts.includes(url.hostname)) return fetch(request)
    return text(403, `cf-ci: ${url.hostname} is not allowed for this job`)
  }
}

export const handler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      const url = new URL(request.url)
      if (url.pathname === "/github" && request.method === "POST") return await webhook(request, env)
      const routed = await sandboxRoutes(request, env, ctx)
      if (routed !== undefined) return routed
      if (url.pathname.startsWith("/api/")) return await api(request, env)
      if (url.pathname === "/" && request.method === "GET") {
        return new Response(consoleHtml, { headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": consoleCsp, "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "cache-control": "no-store" } })
      }
      return text(404, "not found")
    } catch (e) {
      console.error(message(e))
      return text(500, "internal error")
    }
  },
}

const webhook = async (request: Request, env: Env): Promise<Response> => {
  const body = await bounded(request, MAX_DELIVERY)
  if (body === undefined) return text(413, "too large")
  const exit = await Effect.runPromiseExit(acceptDelivery(Redacted.make(env.GITHUB_WEBHOOK_SECRET), request.headers, body))
  if (Exit.isFailure(exit)) return text(400, "delivery refused")
  const d = exit.value
  if (d._tag === "Ignored" || d.repository === undefined) return text(202, "ignored")
  const name = d.repository.fullName
  if (!config().repositories.some((r) => r.toLowerCase() === name.toLowerCase())) return text(202, "repository not configured")
  await env.HUB.getByName(name.toLowerCase(), { locationHint: config().locationHint }).deliver(name, d)
  return text(202, "accepted")
}
