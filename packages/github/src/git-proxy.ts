import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as HttpBody from "effect/http/HttpBody"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientRequest from "effect/http/HttpClientRequest"

/**
 * Smart-HTTP git through our own host, so a sandbox never holds a GitHub credential and the same route works on
 * every platform. Only three endpoints exist: `info/refs`, `git-upload-pack` (read), and `git-receive-pack`
 * (write only). The upstream URL is built from validated parts and always points at github.com.
 */

export class GitProxyRefused extends Schema.TaggedError<GitProxyRefused>()("GitProxyRefused", {
  status: Schema.Number,
  reason: Schema.String,
}) {}

export class GitProxyUpstream extends Schema.TaggedError<GitProxyUpstream>()("GitProxyUpstream", {
  status: Schema.Number,
  reason: Schema.String,
}) {}

export class GitProxyTooLarge extends Schema.TaggedError<GitProxyTooLarge>()("GitProxyTooLarge", {
  bytes: Schema.Number,
}) {}

export interface LeaseGrant {
  readonly owner: string
  readonly repo: string
  readonly contents: "read" | "write"
}

const NAME = /^[A-Za-z0-9._-]+$/

/** Validates a lease's repository ("owner/repo") and contents permission. Anything else is refused. */
export const parseLeaseGrant = (input: { readonly repository: string; readonly contents: string }): Effect.Effect<LeaseGrant, GitProxyRefused> => {
  const [owner, repo, extra] = input.repository.split("/")
  if (owner === undefined || repo === undefined || extra !== undefined) {
    return Effect.fail(new GitProxyRefused({ status: 400, reason: "repository must be owner/repo" }))
  }
  if (!NAME.test(owner) || !NAME.test(repo) || owner === "." || repo === "." || owner === ".." || repo === "..") {
    return Effect.fail(new GitProxyRefused({ status: 400, reason: "repository name has characters outside [A-Za-z0-9._-]" }))
  }
  if (input.contents !== "read" && input.contents !== "write") {
    return Effect.fail(new GitProxyRefused({ status: 400, reason: "contents must be read or write" }))
  }
  return Effect.succeed({ owner, repo, contents: input.contents })
}

const FORWARDED_REQUEST_HEADERS = ["content-type", "content-encoding", "accept", "git-protocol"] as const
const FORWARDED_RESPONSE_HEADERS = ["content-type", "cache-control", "expires", "pragma"] as const
const UPSTREAM = "https://github.com"

const base64 = (text: string): string => {
  const bytes = new TextEncoder().encode(text)
  let binary = ""
  for (const b of bytes) binary += String.fromCharCode(b)
  return btoa(binary)
}

/**
 * Turns an incoming git smart-HTTP request into the matching github.com request, streaming in both directions.
 * `token` is called with the permission this request needs, and only after the request has been accepted, so a
 * refused request never mints a token.
 */
export const gitProxy = <E>(input: {
  readonly request: Request
  readonly grant: LeaseGrant
  readonly token: (contents: "read" | "write") => Effect.Effect<Redacted.Redacted<string>, E>
}): Effect.Effect<Response, GitProxyRefused | GitProxyUpstream, HttpClient.HttpClient> =>
  Effect.gen(function*() {
    const { owner, repo, contents } = input.grant
    // The URL is normalized by the parser, so `..` and %2e cannot reach a different repository: the exact
    // path comparisons below then refuse anything that is not one of the three endpoints.
    const incoming = new URL(input.request.url)
    const prefix = `/git/${owner}/${repo}`
    const method = input.request.method
    const path = incoming.pathname

    let upstreamPath: string
    let needs: "read" | "write"
    let verb: "GET" | "POST"
    if (path === `${prefix}/info/refs`) {
      if (method !== "GET") return yield* new GitProxyRefused({ status: 405, reason: "info/refs is GET" })
      verb = "GET"
      const names = [...incoming.searchParams.keys()]
      if (names.length !== 1 || names[0] !== "service") {
        return yield* new GitProxyRefused({ status: 400, reason: "info/refs takes only service" })
      }
      const service = incoming.searchParams.get("service")
      if (service === "git-upload-pack") needs = "read"
      else if (service === "git-receive-pack") needs = "write"
      else return yield* new GitProxyRefused({ status: 403, reason: "unknown git service" })
      upstreamPath = `/${owner}/${repo}.git/info/refs?service=${service}`
    } else if (path === `${prefix}/git-upload-pack`) {
      if (method !== "POST") return yield* new GitProxyRefused({ status: 405, reason: "git-upload-pack is POST" })
      verb = "POST"
      needs = "read"
      upstreamPath = `/${owner}/${repo}.git/git-upload-pack`
    } else if (path === `${prefix}/git-receive-pack`) {
      if (method !== "POST") return yield* new GitProxyRefused({ status: 405, reason: "git-receive-pack is POST" })
      verb = "POST"
      needs = "write"
      upstreamPath = `/${owner}/${repo}.git/git-receive-pack`
    } else {
      return yield* new GitProxyRefused({ status: 404, reason: "not a git endpoint for this repository" })
    }
    if (needs === "write" && contents !== "write") {
      return yield* new GitProxyRefused({ status: 403, reason: "lease does not grant contents: write" })
    }

    const http = yield* HttpClient.HttpClient
    const token = yield* input.token(needs).pipe(
      Effect.mapError(() => new GitProxyUpstream({ status: 502, reason: "installation token unavailable" })),
    )
    const headers: Record<string, string> = {
      authorization: `Basic ${base64(`x-access-token:${Redacted.value(token)}`)}`,
      "user-agent": "cf-ci-git-proxy",
    }
    for (const name of FORWARDED_REQUEST_HEADERS) {
      const value = input.request.headers.get(name)
      if (value !== null) headers[name] = value
    }

    let req = HttpClientRequest.make(verb)(`${UPSTREAM}${upstreamPath}`, { headers })
    if (verb === "POST") {
      const body = input.request.body
      if (body !== null) {
        const stream = Stream.fromReadableStream({ evaluate: () => body, onError: (e) => e })
        req = HttpClientRequest.setBody(HttpBody.stream(stream, input.request.headers.get("content-type") ?? undefined))(req)
      }
    }

    const response = yield* http.execute(req).pipe(
      Effect.mapError(() => new GitProxyUpstream({ status: 502, reason: "upstream request failed" })),
    )
    // Redirects are never followed: a 3xx would carry credentials to wherever it points.
    if (response.status >= 300 && response.status < 400) {
      return yield* new GitProxyUpstream({ status: 502, reason: "upstream redirected; refused" })
    }
    const outHeaders = new Headers()
    for (const name of FORWARDED_RESPONSE_HEADERS) {
      const value = response.headers[name]
      if (value !== undefined) outHeaders.set(name, value)
    }
    const body = Stream.toReadableStream(response.stream)
    return new Response(body, { status: response.status, headers: outHeaders })
  })

/** 64 MiB: as much as one Durable Object can hold while it hands the pack on to R2. */
export const PACK_MAX_BYTES = 64 * 1024 * 1024

const MAGIC = new TextEncoder().encode("PACK")

/** The v0 packet-line body of a fetch of one commit: no `thin-pack`, because we send no `have`, so the pack stands alone. */
const uploadPackBody = (sha: string, depth: number): string => {
  const packet = (text: string): string => (text.length + 4).toString(16).padStart(4, "0") + text
  return `${packet(`want ${sha} ofs-delta\n`)}${depth > 0 ? packet(`deepen ${depth}\n`) : ""}0000${packet("done\n")}`
}

/**
 * The pack out of a v0 `git-upload-pack` reply: the shallow lines and the acknowledgement are packet-lines, and the
 * pack begins at the `PACK` magic after them. A reply with no pack is an error, never an empty pack.
 */
const splitPackReply = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => {
  let at = 0
  while (at + 4 <= bytes.length && !MAGIC.every((byte, i) => bytes[at + i] === byte)) {
    const field = String.fromCharCode(bytes[at]!, bytes[at + 1]!, bytes[at + 2]!, bytes[at + 3]!)
    // A packet-line length is hex, so it can never start with the pack's magic; anything else ends the walk.
    if (!/^[0-9a-f]{4}$/.test(field)) break
    const length = Number.parseInt(field, 16)
    // Flush, delimiter and response-end packets carry no payload; every step must move forward.
    at += Math.max(4, length)
  }
  if (at + MAGIC.length > bytes.length) throw new GitProxyUpstream({ status: 502, reason: "the upload-pack reply held no pack" })
  const pack = new Uint8Array(bytes.byteLength - at)
  pack.set(bytes.subarray(at))
  return pack
}

/** The whole reply, or `GitProxyTooLarge` as soon as it passes `maxBytes`. */
const readReply = (response: Response, maxBytes: number): Effect.Effect<Uint8Array<ArrayBuffer>, GitProxyUpstream | GitProxyTooLarge> =>
  Effect.tryPromise({
    try: async () => {
      const body = response.body
      if (body === null) throw new GitProxyUpstream({ status: 502, reason: "upload-pack sent no body" })
      const reader = body.getReader()
      const parts: Array<Uint8Array> = []
      let total = 0
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined)
          throw new GitProxyTooLarge({ bytes: total })
        }
        parts.push(value)
      }
      const out = new Uint8Array(total)
      let at = 0
      for (const part of parts) {
        out.set(part, at)
        at += part.byteLength
      }
      return out
    },
    catch: (error) => (error instanceof GitProxyTooLarge || error instanceof GitProxyUpstream ? error : new GitProxyUpstream({ status: 502, reason: "upload-pack reply could not be read" })),
  })

/**
 * The pack for one commit, made on the server: the same endpoint and installation token the runner would have
 * used, so a private repository's pack is made with a credential its machine never holds.
 */
export const fetchPack = <E>(input: {
  readonly repository: string
  readonly sha: string
  readonly depth: number
  readonly maxBytes?: number
  readonly token: (contents: "read" | "write") => Effect.Effect<Redacted.Redacted<string>, E>
}): Effect.Effect<Uint8Array<ArrayBuffer>, GitProxyRefused | GitProxyUpstream | GitProxyTooLarge, HttpClient.HttpClient> =>
  Effect.gen(function*() {
    const request = new Request(`https://cf-ci.internal/git/${input.repository}/git-upload-pack`, {
      method: "POST",
      headers: { "content-type": "application/x-git-upload-pack-request", accept: "application/x-git-upload-pack-result" },
      body: uploadPackBody(input.sha, input.depth),
    })
    const grant = yield* parseLeaseGrant({ repository: input.repository, contents: "read" })
    const response = yield* gitProxy({ request, grant, token: input.token })
    if (response.status !== 200) return yield* new GitProxyUpstream({ status: 502, reason: `upload-pack answered ${response.status}` })
    const bytes = yield* readReply(response, input.maxBytes ?? PACK_MAX_BYTES)
    return yield* Effect.try({
      try: () => splitPackReply(bytes),
      catch: (error) => (error instanceof GitProxyUpstream ? error : new GitProxyUpstream({ status: 502, reason: "the upload-pack reply could not be split" })),
    })
  })
