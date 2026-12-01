import { createHash, randomBytes } from "node:crypto"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AddressInfo } from "node:net"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { digestFile, downloadVerified, DigestMismatch, putFile, type Digest } from "../src/archive.ts"

// Failures this file is written to catch, in order of harm:
// 1. A multipart upload completes with parts that are not the file (a wrong offset, a dropped part, a reordered part).
// 2. A failed part is not retried, so a transient 500 loses the upload; or a refused part is retried forever.
// 3. A failed multipart upload is not aborted, and the server keeps the parts.
// 4. A download is accepted when it is short, or when its bytes are not the digest the plan names.
// 5. A ranged download writes a range at the wrong offset, or accepts a range that answers another span.

const MIB = 1024 * 1024
const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex")

/**
 * A blob server that does what the control plane's `handlePut` and object GET do, for the requests the runner makes: a single
 * PUT with `x-content-sha256`, `?create`, `?part=N&upload=ID`, `?complete&upload=ID` (JSON `{etags}`), `?abort&upload=ID`, and
 * GET with single ranges. Objects are keyed by the `token` query value, as the runner's upload URLs are.
 */
class BlobServer {
  readonly objects = new Map<string, Buffer>()
  readonly uploads = new Map<string, { readonly key: string; readonly sha: string; readonly parts: Map<number, { etag: string; data: Buffer }> }>()
  /** Part number → how many attempts fail with 500 before one succeeds. */
  readonly failures = new Map<number, number>()
  /** Object keys whose GET bodies end early: the connection closes before the length the headers promised. */
  readonly truncated = new Set<string>()
  readonly requests: string[] = []
  ranges = 0
  aborts = 0
  #server: Server | undefined
  origin = ""

  url(key: string): string {
    return `${this.origin}/blob?token=${key}`
  }

  async listen(): Promise<void> {
    this.#server = createServer((req, res) => {
      this.#handle(req, res).catch(() => {
        res.statusCode = 500
        res.end()
      })
    })
    await new Promise<void>((resolve) => this.#server?.listen(0, "127.0.0.1", () => resolve()))
    const address = this.#server?.address() as AddressInfo
    this.origin = `http://127.0.0.1:${address.port}`
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => this.#server?.close(() => resolve()))
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.origin)
    const params = url.searchParams
    const key = params.get("token") ?? ""
    const body = await readBody(req)
    this.requests.push(`${req.method} ${[...params.keys()].filter((name) => name !== "token").join("&") || "object"}`)
    if (key === "") return reply(res, 400, { error: "no token" })

    if (req.method === "GET") {
      const object = this.objects.get(key)
      if (object === undefined) return reply(res, 404, { error: "not found" })
      let status = 200
      let slice = object
      const headers: Record<string, string> = {}
      const range = req.headers["range"]
      if (range !== undefined) {
        const match = /^bytes=(\d+)-(\d+)$/.exec(range)
        if (match === null) return reply(res, 416, { error: "range" })
        const start = Number(match[1])
        const end = Math.min(Number(match[2]), object.length - 1)
        slice = object.subarray(start, end + 1)
        status = 206
        headers["content-range"] = `bytes ${start}-${end}/${object.length}`
        this.ranges++
      }
      headers["content-length"] = String(slice.length)
      res.writeHead(status, headers)
      if (this.truncated.has(key)) {
        res.write(slice.subarray(0, Math.floor(slice.length / 2)))
        res.destroy()
        return
      }
      res.end(slice)
      return
    }

    const sha = req.headers["x-content-sha256"]
    if (params.has("create")) {
      if (typeof sha !== "string") return reply(res, 400, { error: "x-content-sha256 is required" })
      const upload = `upload-${this.uploads.size + 1}-${randomBytes(4).toString("hex")}`
      this.uploads.set(upload, { key, sha, parts: new Map() })
      return reply(res, 200, { upload })
    }
    const upload = this.uploads.get(params.get("upload") ?? "")
    const uploadId = params.get("upload") ?? ""
    if (params.has("part")) {
      if (upload === undefined) return reply(res, 404, { error: "no upload" })
      const number = Number(params.get("part"))
      const left = this.failures.get(number) ?? 0
      if (left > 0) {
        this.failures.set(number, left - 1)
        return reply(res, 500, { error: "injected" })
      }
      const etag = `"${sha256(body)}"`
      upload.parts.set(number, { etag, data: body })
      return reply(res, 200, { etag })
    }
    if (params.has("complete")) {
      if (upload === undefined) return reply(res, 404, { error: "no upload" })
      const etags = (JSON.parse(body.toString("utf8")) as { etags: string[] }).etags
      const pieces: Buffer[] = []
      for (const [index, etag] of etags.entries()) {
        const part = upload.parts.get(index + 1)
        if (part === undefined || part.etag !== etag) return reply(res, 400, { error: `part ${index + 1} is not the one uploaded` })
        pieces.push(part.data)
      }
      const data = Buffer.concat(pieces)
      if (sha256(data) !== upload.sha) return reply(res, 400, { error: "sha256 mismatch" })
      this.objects.set(upload.key, data)
      this.uploads.delete(uploadId)
      return reply(res, 200, { object: upload.key, bytes: data.length, sha256: upload.sha })
    }
    if (params.has("abort")) {
      this.uploads.delete(uploadId)
      this.aborts++
      return reply(res, 200, { aborted: true })
    }
    // A single PUT. The server verifies the sha256 the runner declares, as R2 does.
    if (typeof sha !== "string") return reply(res, 400, { error: "x-content-sha256 is required" })
    if (sha256(body) !== sha) return reply(res, 400, { error: "sha256 mismatch" })
    this.objects.set(key, body)
    return reply(res, 200, { object: key, bytes: body.length, sha256: sha })
  }
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk: Buffer) => chunks.push(chunk))
    req.once("end", () => resolve(Buffer.concat(chunks)))
    req.once("error", reject)
  })
}

function reply(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" })
  res.end(JSON.stringify(body))
}

let server: BlobServer
let dir: string

beforeEach(async () => {
  server = new BlobServer()
  await server.listen()
  dir = mkdtempSync(join(tmpdir(), "cf-ci-transfer-"))
})

afterEach(async () => {
  await server.close()
  rmSync(dir, { recursive: true, force: true })
})

function fileWith(bytes: Buffer): string {
  const file = join(dir, `file-${Math.random().toString(36).slice(2)}`)
  writeFileSync(file, bytes)
  return file
}

async function digestOf(file: string): Promise<Digest> {
  return digestFile(file)
}

describe("upload", () => {
  it("a file of 64 MiB or less is one PUT, with the sha256 the server verifies", { timeout: 60_000 }, async () => {
    const bytes = randomBytes(1 * MIB)
    const file = fileWith(bytes)
    await putFile(server.url("small"), file, await digestOf(file))
    expect(server.objects.get("small")?.equals(bytes)).toBe(true)
    expect(server.requests).toEqual(["PUT object"])
  })

  it("a PUT whose declared sha256 is not the body's is refused once, not retried", { timeout: 60_000 }, async () => {
    const file = fileWith(randomBytes(64 * 1024))
    const wrong = { sha256: "0".repeat(64), bytes: (await digestOf(file)).bytes }
    await expect(putFile(server.url("wrong"), file, wrong)).rejects.toThrow("HTTP 400")
    expect(server.requests).toEqual(["PUT object"])
    expect(server.objects.has("wrong")).toBe(false)
  })

  it("a file over 64 MiB is multipart: create, 32 MiB parts, complete; the stored object is the file", { timeout: 120_000 }, async () => {
    const bytes = randomBytes(65 * MIB)
    const file = fileWith(bytes)
    await putFile(server.url("big"), file, await digestOf(file))
    expect(server.objects.get("big")?.equals(bytes)).toBe(true)
    expect(server.requests.filter((r) => r.startsWith("POST create")).length).toBe(1)
    expect(server.requests.filter((r) => r.startsWith("PUT part")).length).toBe(3)
    expect(server.requests.filter((r) => r.startsWith("POST complete")).length).toBe(1)
    expect(server.uploads.size).toBe(0)
  })

  it("a part that fails twice is retried and the upload still completes", { timeout: 120_000 }, async () => {
    const bytes = randomBytes(65 * MIB)
    const file = fileWith(bytes)
    server.failures.set(2, 2)
    await putFile(server.url("flaky"), file, await digestOf(file))
    expect(server.objects.get("flaky")?.equals(bytes)).toBe(true)
    expect(server.requests.filter((r) => r.startsWith("PUT part")).length).toBe(3 + 2)
  })

  it("a part that keeps failing aborts the upload: no object is stored and the parts are discarded", { timeout: 120_000 }, async () => {
    const file = fileWith(randomBytes(65 * MIB))
    server.failures.set(2, 100)
    await expect(putFile(server.url("doomed"), file, await digestOf(file))).rejects.toThrow("part 2")
    expect(server.objects.has("doomed")).toBe(false)
    expect(server.aborts).toBe(1)
    expect(server.uploads.size).toBe(0)
  })
})

describe("download", () => {
  it("a download of 64 MiB or less is streamed, and verified against its digest", { timeout: 60_000 }, async () => {
    const bytes = randomBytes(2 * MIB)
    server.objects.set("small", bytes)
    const dest = join(dir, "small.bin")
    await downloadVerified(server.url("small"), dest, sha256(bytes))
    expect(readFileSync(dest).equals(bytes)).toBe(true)
  })

  it("bytes that are not the digest are a DigestMismatch, and nothing is left behind", { timeout: 60_000 }, async () => {
    server.objects.set("other", randomBytes(MIB))
    const dest = join(dir, "other.bin")
    await expect(downloadVerified(server.url("other"), dest, "0".repeat(64))).rejects.toBeInstanceOf(DigestMismatch)
    expect(existsSync(dest)).toBe(false)
  })

  it("a download of more than 64 MiB is fetched in parallel ranges, and verified", { timeout: 120_000 }, async () => {
    const bytes = randomBytes(65 * MIB)
    server.objects.set("big", bytes)
    const dest = join(dir, "big.bin")
    await downloadVerified(server.url("big"), dest, sha256(bytes))
    expect(readFileSync(dest).equals(bytes)).toBe(true)
    expect(server.ranges).toBe(3)
  })

  it("a short download is truncated: an error, and no file", { timeout: 60_000 }, async () => {
    server.objects.set("short", randomBytes(2 * MIB))
    server.truncated.add("short")
    const dest = join(dir, "short.bin")
    await expect(downloadVerified(server.url("short"), dest, "f".repeat(64))).rejects.toThrow()
    expect(existsSync(dest)).toBe(false)
  })

  it("a ranged download that is short is an error, and no file", { timeout: 120_000 }, async () => {
    server.objects.set("shortbig", randomBytes(65 * MIB))
    server.truncated.add("shortbig")
    const dest = join(dir, "shortbig.bin")
    await expect(downloadVerified(server.url("shortbig"), dest, "f".repeat(64))).rejects.toThrow()
    expect(existsSync(dest)).toBe(false)
  })
})

