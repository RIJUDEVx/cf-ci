import { createHash, randomBytes } from "node:crypto"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AddressInfo } from "node:net"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { digestFile, downloadVerified, DigestMismatch, DOWNLOAD_PART_BYTES, putBufferChunks, putFile, type Digest } from "../src/archive.ts"

// Failures this file is written to catch, in order of harm:
// 1. A multipart upload completes with parts that are not the file (a wrong offset, a dropped part, a reordered part).
// 2. A failed part is not retried, so a transient 500 loses the upload; or a refused part is retried forever.
// 3. A failed multipart upload is not aborted, and the server keeps the parts.
// 4. A download is accepted when it is short, or when its bytes are not the digest the plan names.
// 5. A ranged download writes a range at the wrong offset, or accepts a range that answers another span.
// 6. A part that ends early, fails twice, or stalls is not fetched again, so a transient fault loses the download.
// 7. A small object costs more than the one request its first range already answers.
// 8. A failed download leaves the file behind, or requests open after a part finally fails.

const MIB = 1024 * 1024
/** Past the client's 10 s stall timeout: a part held this long must be aborted and fetched again. */
const STALL_TEST_MILLIS = 11_000
const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex")

/**
 * A blob server that does what the control plane's `handlePut` and object GET do, for the requests the runner makes: a single
 * PUT with `x-content-sha256`, `?create`, `?part=N&upload=ID`, `?complete&upload=ID` (JSON `{etags}`), `?abort&upload=ID`, and
 * GET with single ranges (with injectable 500s, truncation, wrong spans, stalls and delays). Objects are keyed by the `token`
 * query value, as the runner's upload URLs are.
 */
class BlobServer {
  readonly objects = new Map<string, Buffer>()
  readonly uploads = new Map<string, { readonly key: string; readonly sha: string; readonly parts: Map<number, { etag: string; data: Buffer }> }>()
  /** Part number → how many attempts fail with 500 before one succeeds. */
  readonly failures = new Map<number, number>()
  /** Object keys whose GET bodies end early: the connection closes before the length the headers promised. */
  readonly truncated = new Set<string>()
  readonly requests: string[] = []
  /** Range starts whose next reply ends early, once each: the part is fetched again. */
  readonly truncateStarts = new Set<number>()
  /** Range starts failing this many times with 500 before one succeeds. */
  readonly rangeFailures = new Map<number, number>()
  /** Range starts answered with a wrong content-range, every time: the download is refused. */
  readonly badSpanStarts = new Set<number>()
  /** Range starts whose first bytes arrive only after the client's stall timeout, once each: the part is fetched again. */
  readonly stallStarts = new Set<number>()
  /** Milliseconds each range reply waits before its body: overlaps the parallel parts. */
  rangeDelayMillis = 0
  /** Range replies currently open, and the most open at once. */
  inflightRanges = 0
  maxInflightRanges = 0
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
      const range = req.headers["range"]
      if (range !== undefined) {
        const match = /^bytes=(\d+)-(\d+)$/.exec(range)
        if (match === null) return reply(res, 416, { error: "range" })
        const start = Number(match[1])
        if (start >= object.length) return reply(res, 416, { error: "range" })
        const end = Math.min(Number(match[2]), object.length - 1)
        this.ranges++
        this.inflightRanges++
        this.maxInflightRanges = Math.max(this.maxInflightRanges, this.inflightRanges)
        res.on("close", () => {
          this.inflightRanges--
        })
        const left = this.rangeFailures.get(start) ?? 0
        if (left > 0) {
          this.rangeFailures.set(start, left - 1)
          return reply(res, 500, { error: "injected" })
        }
        if (this.stallStarts.delete(start)) await new Promise<void>((resolve) => setTimeout(resolve, STALL_TEST_MILLIS))
        if (res.destroyed) return
        if (this.rangeDelayMillis > 0) await new Promise<void>((resolve) => setTimeout(resolve, this.rangeDelayMillis))
        if (res.destroyed) return
        const slice = object.subarray(start, end + 1)
        const span = this.badSpanStarts.has(start) ? `bytes ${start}-${end}/${object.length + 1}` : `bytes ${start}-${end}/${object.length}`
        res.writeHead(206, { "content-range": span, "content-length": String(slice.length) })
        if (this.truncateStarts.delete(start) || this.truncated.has(key)) {
          res.write(slice.subarray(0, Math.floor(slice.length / 2)))
          res.destroy()
          return
        }
        res.end(slice)
        return
      }
      res.writeHead(200, { "content-length": String(object.length) })
      if (this.truncated.has(key)) {
        res.write(object.subarray(0, Math.floor(object.length / 2)))
        res.destroy()
        return
      }
      res.end(object)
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

  it("in-memory buffer chunks upload via single PUT and multipart identically to files", { timeout: 120_000 }, async () => {
    const small = randomBytes(512 * 1024)
    const smallChunks = [small.subarray(0, 200_000), small.subarray(200_000)]
    await putBufferChunks(server.url("mem-small"), smallChunks, { sha256: sha256(small), bytes: small.length })
    expect(server.objects.get("mem-small")?.equals(small)).toBe(true)

    const big = randomBytes(65 * MIB)
    const bigChunks = [big.subarray(0, 20 * MIB), big.subarray(20 * MIB, 45 * MIB), big.subarray(45 * MIB)]
    await putBufferChunks(server.url("mem-big"), bigChunks, { sha256: sha256(big), bytes: big.length })
    expect(server.objects.get("mem-big")?.equals(big)).toBe(true)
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

  it("a download of more than 64 MiB is fetched in parallel 16 MiB ranges, and verified", { timeout: 120_000 }, async () => {
    const bytes = randomBytes(65 * MIB)
    server.objects.set("big", bytes)
    const dest = join(dir, "big.bin")
    await downloadVerified(server.url("big"), dest, sha256(bytes))
    expect(readFileSync(dest).equals(bytes)).toBe(true)
    expect(server.ranges).toBe(5)
    expect(server.requests).toHaveLength(5)
  })

  it("a ranged download whose bytes are not the digest is a DigestMismatch, and nothing is left behind", { timeout: 120_000 }, async () => {
    server.objects.set("bigwrong", randomBytes(65 * MIB))
    const dest = join(dir, "bigwrong.bin")
    await expect(downloadVerified(server.url("bigwrong"), dest, "0".repeat(64))).rejects.toBeInstanceOf(DigestMismatch)
    expect(existsSync(dest)).toBe(false)
  })

  it("a small object takes exactly one request: the first range already holds it", { timeout: 60_000 }, async () => {
    const bytes = randomBytes(2 * MIB)
    server.objects.set("one", bytes)
    const dest = join(dir, "one.bin")
    await downloadVerified(server.url("one"), dest, sha256(bytes))
    expect(readFileSync(dest).equals(bytes)).toBe(true)
    expect(server.requests).toEqual(["GET object"])
  })

  it("an empty object answers 416 and downloads as zero bytes", { timeout: 60_000 }, async () => {
    const bytes = Buffer.alloc(0)
    server.objects.set("empty", bytes)
    const dest = join(dir, "empty.bin")
    await downloadVerified(server.url("empty"), dest, sha256(bytes))
    expect(readFileSync(dest).equals(bytes)).toBe(true)
  })

  it("a large object downloads with 32 parts in flight", { timeout: 180_000 }, async () => {
    const bytes = Buffer.alloc(321 * MIB)
    server.objects.set("wide", bytes)
    server.rangeDelayMillis = 500
    const dest = join(dir, "wide.bin")
    await downloadVerified(server.url("wide"), dest, sha256(bytes))
    expect((await digestOf(dest)).sha256).toBe(sha256(bytes))
    // 21 parts of 16 MiB: all of them at once, where the pool used to stop at 16.
    expect(server.maxInflightRanges).toBe(21)
    expect(server.ranges).toBe(21)
  })

  it("a part that ends early is fetched again and the file is right", { timeout: 120_000 }, async () => {
    const bytes = randomBytes(33 * MIB)
    server.objects.set("refetch", bytes)
    server.truncateStarts.add(DOWNLOAD_PART_BYTES)
    const dest = join(dir, "refetch.bin")
    await downloadVerified(server.url("refetch"), dest, sha256(bytes))
    expect(readFileSync(dest).equals(bytes)).toBe(true)
  })

  it("a part answering 500 twice is fetched again and the file is right", { timeout: 120_000 }, async () => {
    const bytes = randomBytes(33 * MIB)
    server.objects.set("flaky", bytes)
    server.rangeFailures.set(DOWNLOAD_PART_BYTES, 2)
    const dest = join(dir, "flaky.bin")
    await downloadVerified(server.url("flaky"), dest, sha256(bytes))
    expect(readFileSync(dest).equals(bytes)).toBe(true)
    expect(server.ranges).toBe(5)
  })

  it("a part that stalls is aborted and fetched again, and the file is right", { timeout: 120_000 }, async () => {
    const bytes = randomBytes(33 * MIB)
    server.objects.set("stall", bytes)
    server.stallStarts.add(DOWNLOAD_PART_BYTES)
    const dest = join(dir, "stall.bin")
    await downloadVerified(server.url("stall"), dest, sha256(bytes))
    expect(readFileSync(dest).equals(bytes)).toBe(true)
  })

  it("a part answering another span fails the download and deletes the file", { timeout: 120_000 }, async () => {
    const bytes = randomBytes(33 * MIB)
    server.objects.set("wrong", bytes)
    server.badSpanStarts.add(DOWNLOAD_PART_BYTES)
    const dest = join(dir, "wrong.bin")
    await expect(downloadVerified(server.url("wrong"), dest, sha256(bytes))).rejects.toThrow("another span")
    expect(existsSync(dest)).toBe(false)
  })

  it("a permanently failing part fails the download without leaving the file or open requests", { timeout: 120_000 }, async () => {
    server.objects.set("doomed", randomBytes(33 * MIB))
    server.rangeFailures.set(DOWNLOAD_PART_BYTES, 100)
    const dest = join(dir, "doomed.bin")
    await expect(downloadVerified(server.url("doomed"), dest, "f".repeat(64))).rejects.toThrow("HTTP 500")
    expect(existsSync(dest)).toBe(false)
    await vi.waitFor(() => expect(server.inflightRanges).toBe(0), { timeout: 10_000 })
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

