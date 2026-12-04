import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { gunzipSync } from "node:zlib"
import * as Schema from "effect/Schema"
import { SyncRequest, type ClaimReply } from "@cf-ci/plan"

type WireEvent = (typeof SyncRequest.Type)["events"][number]

/** The body of `POST /evaluate/claim`. */
export interface EvaluateReply {
  readonly leaseToken: string
  readonly checkout: { readonly url: string; readonly sha: string; readonly depth: number }
  readonly commitMillis: number
  readonly seed: string
}

export interface StoredPut {
  readonly key: string
  readonly sha256: string
  readonly bytes: number
  readonly body: Buffer
  /** Events stored when the upload arrived. */
  readonly storedAt: number
}

/**
 * A control plane that speaks the runner protocol over real HTTP. It stores events by seq and
 * deduplicates, returns presigned upload URLs, serves git over smart HTTP, and can drop replies,
 * go down, or ask for cancellation.
 */
export class Plane {
  readonly #claimToken: string
  #reply: ClaimReply
  #server: Server
  #port = 0
  #claimedBy: string | undefined
  readonly #gitRoots = new Map<string, string>()
  readonly #cacheObjects = new Map<string, Buffer>()
  /** Cache objects whose responses end early: the headers promise the whole body, and the connection closes after half. */
  readonly #truncatedCache = new Set<string>()
  readonly #bundles = new Map<string, Buffer>()
  #evaluateReply: EvaluateReply | undefined
  #evaluateClaimedBy: string | undefined

  /** Accepted events in seq order. */
  readonly events: WireEvent[] = []
  readonly puts: StoredPut[] = []
  /** Every `/sync` request received, including the ones whose reply was dropped. */
  syncRequests = 0
  /** Batches answered to a dynamic split's asks, in order. An ask on an empty list answers `done`. */
  readonly batches: Array<{ readonly files: ReadonlyArray<string>; readonly values: Record<string, unknown> }> = []
  /** Every batch ask received, by request id, in order: a resend repeats the id. */
  readonly batchAsks: Array<string> = []
  readonly #batchAnswers = new Map<string, unknown>()
  #batchId = 0
  /** Replies to drop: the request is processed, then the connection is closed with no reply. */
  dropReplies = 0
  cancel = false
  /** While true, uploads answer 500. */
  failPuts = false
  /** Every `POST /evaluate/result` body received, in order. */
  readonly evaluateResults: unknown[] = []
  /** While true, `/sync` answers 410: the lease is gone. */
  leaseLost = false
  baseSaved: boolean | undefined
  workspaceSaved: boolean | undefined
  release = false
  readonly oidcRequests: Array<{ readonly aud: string }> = []
  oidcTokenValue: string | undefined
  oidcError: string | undefined

  constructor(claimToken: string, reply: ClaimReply) {
    this.#claimToken = claimToken
    this.#reply = reply
    this.#server = createServer((req, res) => {
      void this.#handle(req, res).catch(() => {
        res.statusCode = 500
        res.end()
      })
    })
  }

  get claimed(): boolean {
    return this.#claimedBy !== undefined
  }

  get origin(): string {
    return `http://127.0.0.1:${this.#port}`
  }

  /** Base URL of the attempt: `CF_CI_URL`. */
  get url(): string {
    return `${this.origin}/attempt/a1`
  }

  setReply(reply: ClaimReply): void {
    this.#reply = reply
  }

  addGitRepo(name: string, dir: string): void {
    this.#gitRoots.set(name, dir)
  }

  addCacheObject(name: string, body: Buffer): void {
    this.#cacheObjects.set(name, body)
  }

  /** A cache object served short: its headers give the full length, and the connection closes after half the body. */
  addTruncatedCacheObject(name: string, body: Buffer): void {
    this.#cacheObjects.set(name, body)
    this.#truncatedCache.add(name)
  }

  /** A bundle served at `/bundle/<digest>` to any lease. */
  addBundle(digest: string, body: Buffer): void {
    this.#bundles.set(digest, body)
  }

  /** The reply to `POST /evaluate/claim`. */
  setEvaluateReply(reply: EvaluateReply): void {
    this.#evaluateReply = reply
  }

  async listen(): Promise<void> {
    await new Promise<void>((resolve) => this.#server.listen(0, "127.0.0.1", () => resolve()))
    const address = this.#server.address()
    this.#port = typeof address === "object" && address !== null ? address.port : 0
  }

  /** Stops accepting connections for `millis`, then listens again on the same port. */
  outage(millis: number): Promise<void> {
    this.#server.closeAllConnections()
    this.#server.close()
    return new Promise((resolve, reject) => {
      setTimeout(() => {
        this.#server = createServer((req, res) => {
          void this.#handle(req, res).catch(() => {
            res.statusCode = 500
            res.end()
          })
        })
        this.#server.once("error", reject)
        this.#server.listen(this.#port, "127.0.0.1", () => resolve())
      }, millis)
    })
  }

  async close(): Promise<void> {
    this.#server.closeAllConnections()
    await new Promise<void>((resolve) => this.#server.close(() => resolve()))
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.origin)
    const body = await readBody(req)
    const bearer = req.headers["authorization"]
    if (url.pathname === "/attempt/a1/claim" && req.method === "POST") return this.#claim(bearer, body, res)
    if (url.pathname === "/attempt/a1/evaluate/claim" && req.method === "POST") return this.#evaluateClaim(bearer, body, res)
    if (url.pathname === "/attempt/a1/evaluate/result" && req.method === "POST") return this.#evaluateResult(bearer, body, res)
    if (url.pathname.startsWith("/attempt/a1/bundle/") && req.method === "GET") return this.#serveBundle(url, bearer, res)
    if (url.pathname === "/attempt/a1/sync" && req.method === "POST") return this.#sync(bearer, body, req, res)
    if (url.pathname === "/attempt/a1/oidc" && req.method === "POST") return this.#oidc(bearer, body, res)
    if (url.pathname.startsWith("/upload/") && req.method === "PUT") return this.#upload(url, body, res)
    if (url.pathname.startsWith("/cache/") && req.method === "GET") return this.#serveCache(url, res)
    if (url.pathname.startsWith("/git/")) return this.#git(url, req, body, res)
    res.statusCode = 404
    res.end()
  }

  #claim(bearer: string | undefined, body: Buffer, res: ServerResponse): void {
    if (bearer !== `Bearer ${this.#claimToken}`) return void respond(res, 401)
    const request = JSON.parse(body.toString("utf8")) as { nonce: string }
    if (this.#claimedBy !== undefined && this.#claimedBy !== request.nonce) return void respond(res, 409)
    this.#claimedBy = request.nonce
    respondJson(res, 200, this.#reply)
  }

  #evaluateClaim(bearer: string | undefined, body: Buffer, res: ServerResponse): void {
    if (bearer !== `Bearer ${this.#claimToken}`) return void respond(res, 401)
    const reply = this.#evaluateReply
    if (reply === undefined) return void respond(res, 404)
    const request = JSON.parse(body.toString("utf8")) as { nonce: string }
    if (this.#evaluateClaimedBy !== undefined && this.#evaluateClaimedBy !== request.nonce) return void respond(res, 409)
    this.#evaluateClaimedBy = request.nonce
    respondJson(res, 200, reply)
  }

  #evaluateResult(bearer: string | undefined, body: Buffer, res: ServerResponse): void {
    if (bearer !== `Bearer ${this.#evaluateReply?.leaseToken}`) return void respond(res, 401)
    this.evaluateResults.push(JSON.parse(body.toString("utf8")))
    respond(res, 200)
  }

  #serveBundle(url: URL, bearer: string | undefined, res: ServerResponse): void {
    const leases = [this.#reply.leaseToken, this.#evaluateReply?.leaseToken].map((token) => `Bearer ${token}`)
    if (!leases.includes(bearer ?? "")) return void respond(res, 401)
    const bundle = this.#bundles.get(url.pathname.slice("/attempt/a1/bundle/".length))
    if (bundle === undefined) return void respond(res, 404)
    res.statusCode = 200
    res.end(bundle)
  }

  #sync(bearer: string | undefined, body: Buffer, req: IncomingMessage, res: ServerResponse): void {
    if (bearer !== `Bearer ${this.#reply.leaseToken}`) return void respond(res, 401)
    const request = Schema.decodeUnknownSync(SyncRequest)(JSON.parse(body.toString("utf8")))
    this.syncRequests += 1
    if (this.leaseLost) return void respond(res, 410)
    for (const [index, event] of request.events.entries()) {
      if (request.seq + index === this.events.length) this.events.push(event)
    }
    const uploads: Record<string, string> = {}
    for (const entry of request.presign) {
      const key = `${entry.kind}/${entry.name}`
      uploads[key] = `${this.origin}/upload/${encodeURIComponent(key)}`
    }
    if (this.dropReplies > 0) {
      this.dropReplies -= 1
      req.socket.destroy()
      return
    }
    // A dynamic split's ask: the first request id takes the next batch and keeps it, so a resend answers the same one.
    const answer = request.batch === undefined ? undefined : this.#batch(request.batch.request)
    respondJson(res, 200, {
      acked: this.events.length,
      leaseMillis: this.#reply.leaseMillis,
      uploads,
      cancel: this.cancel,
      ...(this.baseSaved === undefined ? {} : { baseSaved: this.baseSaved }),
      ...(this.workspaceSaved === undefined ? {} : { workspaceSaved: this.workspaceSaved }),
      ...(this.release ? { release: true } : {}),
      ...(answer === undefined ? {} : { batch: answer }),
    })
  }

  #oidc(bearer: string | undefined, body: Buffer, res: ServerResponse): void {
    if (bearer !== `Bearer ${this.#reply.leaseToken}`) return void respond(res, 401)
    const parsed = JSON.parse(body.toString("utf8")) as { readonly aud?: unknown }
    const aud = typeof parsed.aud === "string" ? parsed.aud : ""
    this.oidcRequests.push({ aud })
    if (this.oidcError !== undefined) return void respondJson(res, 403, { error: this.oidcError })
    respondJson(res, 200, { token: this.oidcTokenValue ?? `oidc-token-for:${aud}` })
  }

  #batch(request: string): unknown {
    this.batchAsks.push(request)
    const known = this.#batchAnswers.get(request)
    if (known !== undefined) return known
    const next = this.batches.shift()
    const answer = next === undefined ? { done: true } : { id: ++this.#batchId, files: [...next.files], values: next.values }
    this.#batchAnswers.set(request, answer)
    return answer
  }

  #upload(url: URL, body: Buffer, res: ServerResponse): void {
    if (this.failPuts) return void respond(res, 500)
    const key = decodeURIComponent(url.pathname.slice("/upload/".length))
    this.puts.push({ key, sha256: createHash("sha256").update(body).digest("hex"), bytes: body.length, body, storedAt: this.events.length })
    respond(res, 200)
  }

  #serveCache(url: URL, res: ServerResponse): void {
    const name = url.pathname.slice("/cache/".length)
    const object = this.#cacheObjects.get(name)
    if (object === undefined) return void respond(res, 404)
    res.statusCode = 200
    if (this.#truncatedCache.has(name)) {
      res.setHeader("content-length", String(object.length))
      res.write(object.subarray(0, Math.floor(object.length / 2)))
      res.destroy()
      return
    }
    res.end(object)
  }

  #git(url: URL, req: IncomingMessage, body: Buffer, res: ServerResponse): void {
    const leases = [this.#reply.leaseToken, this.#evaluateReply?.leaseToken].map((token) => `Bearer ${token}`)
    if (!leases.includes(String(req.headers["authorization"] ?? ""))) return void respond(res, 401)
    const [, , name = "", service = ""] = url.pathname.split("/")
    const dir = this.#gitRoots.get(name)
    if (dir === undefined) return void respond(res, 404)
    const env = { ...process.env, GIT_PROTOCOL: String(req.headers["git-protocol"] ?? "") }
    if (url.pathname.endsWith("/info/refs")) {
      const advert = spawn("git", ["upload-pack", "--stateless-rpc", "--advertise-refs", dir], { env })
      const header = pktLine("# service=git-upload-pack\n") + "0000"
      res.writeHead(200, { "content-type": "application/x-git-upload-pack-advertisement" })
      res.write(header)
      advert.stdout.pipe(res)
      return void advert.once("close", () => res.end())
    }
    if (service === "git-upload-pack" && req.method === "POST") {
      const pack = spawn("git", ["upload-pack", "--stateless-rpc", dir], { env })
      res.writeHead(200, { "content-type": "application/x-git-upload-pack-result" })
      pack.stdout.pipe(res)
      pack.stdin.end(body)
      return void pack.once("close", () => res.end())
    }
    respond(res, 404)
  }
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  const raw = Buffer.concat(chunks)
  return req.headers["content-encoding"] === "gzip" ? gunzipSync(raw) : raw
}

function respond(res: ServerResponse, status: number): void {
  res.statusCode = status
  res.end()
}

function respondJson(res: ServerResponse, status: number, value: unknown): void {
  res.statusCode = status
  res.setHeader("content-type", "application/json")
  res.end(JSON.stringify(value))
}

function pktLine(text: string): string {
  return (text.length + 4).toString(16).padStart(4, "0") + text
}
