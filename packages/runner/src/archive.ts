import { createHash } from "node:crypto"
import { accessSync, constants, createReadStream, createWriteStream } from "node:fs"
import { open, rm } from "node:fs/promises"
import { delimiter, join } from "node:path"
import * as http from "node:http"
import * as https from "node:https"
import { Readable, Transform, Writable, type TransformCallback } from "node:stream"
import { pipeline } from "node:stream/promises"
import { createZstdCompress, createZstdDecompress, constants as zlibConstants } from "node:zlib"
import type { ChildProcess } from "node:child_process"
import { spawnGroup, stdinOf, stdoutOf, terminateGroup } from "./process.ts"
import { sleep } from "./wire.ts"

/** Compression level for cache and artifact archives. */
const LEVEL = 3
/** One try and three retries for every upload request: a transient failure is retried, a refusal is not. */
const ATTEMPTS = 4
/** Objects up to this size are one PUT; larger ones are multipart. Downloads above it are fetched in parallel ranges. */
export const MULTIPART_THRESHOLD_BYTES = 64 * 1024 * 1024
/** The size of every multipart part and every ranged download. */
export const PART_BYTES = 32 * 1024 * 1024
/** Parts in flight at once, for uploads and for ranged downloads. */
const PARALLEL = 4

/** Whether an executable `name` is on PATH. The zstd binary is optional: the zlib codec is the fallback. */
export function onPath(name: string): boolean {
  for (const dir of (process.env["PATH"] ?? "").split(delimiter)) {
    if (dir === "") continue
    try {
      accessSync(join(dir, name), constants.X_OK)
      return true
    } catch {
      // Not in this directory.
    }
  }
  return false
}

const zstdBinary = onPath("zstd")

export interface Digest {
  readonly sha256: string
  readonly bytes: number
}

class HashCount extends Transform {
  readonly #hash = createHash("sha256")
  #bytes = 0

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    this.#hash.update(chunk)
    this.#bytes += chunk.length
    callback(null, chunk)
  }

  digest(): Digest {
    return { sha256: this.#hash.digest("hex"), bytes: this.#bytes }
  }
}

/** Fails if the process exits non-zero. Attach before the process can exit. */
function exited(child: ChildProcess, what: string): Promise<void> {
  return new Promise((resolve, reject) => {
    child.once("error", reject)
    child.once("close", (code, signal) => {
      if (code === 0) resolve()
      else reject(new Error(`${what} failed: ${code === null ? `signal ${signal}` : `exit ${code}`}`))
    })
  })
}

/** `tar` of `paths` (relative to `cwd`), compressed with zstd -3, written to `out`. Returns the archive digest. */
export async function createArchive(options: { readonly cwd: string; readonly paths: ReadonlyArray<string>; readonly out: string }): Promise<Digest> {
  // COPYFILE_DISABLE stops bsdtar (macOS) from writing `._` metadata entries beside the files: they are not the cache's.
  const env = { ...process.env, COPYFILE_DISABLE: "1" }
  const tar = spawnGroup("tar", ["-c", "-f", "-", "-C", options.cwd, ...options.paths], { stdio: ["ignore", "pipe", "pipe"], env })
  const counter = new HashCount()
  const sink = createWriteStream(options.out)
  const tarDone = exited(tar, "tar")
  if (zstdBinary) {
    const zstd = spawnGroup("zstd", ["-T0", `-${LEVEL}`, "-q", "-c"], { stdio: ["pipe", "pipe", "pipe"] })
    const zstdDone = exited(zstd, "zstd")
    await Promise.all([pipeline(stdoutOf(tar), stdinOf(zstd)), pipeline(stdoutOf(zstd), counter, sink), tarDone, zstdDone])
  } else {
    const codec = createZstdCompress({ params: { [zlibConstants.ZSTD_c_compressionLevel]: LEVEL } })
    await Promise.all([pipeline(stdoutOf(tar), codec, counter, sink), tarDone])
  }
  return counter.digest()
}

/**
 * The decompressed bytes of a `.tar.zst` file, streamed. `done` settles when the decompressor has finished and fails if it
 * did not finish cleanly. `close` stops it early; a caller that stops reading must call it.
 */
export function decompressed(file: string): { readonly bytes: AsyncIterable<Uint8Array>; readonly done: Promise<void>; readonly close: () => void } {
  if (zstdBinary) {
    const zstd = spawnGroup("zstd", ["-d", "-q", "-c", file], { stdio: ["ignore", "pipe", "pipe"] })
    const done = exited(zstd, "zstd")
    done.catch(() => undefined)
    return { bytes: stdoutOf(zstd), done, close: () => terminateGroup(zstd) }
  }
  const decoder = createZstdDecompress()
  const done = pipeline(createReadStream(file), decoder)
  done.catch((error: unknown) => decoder.destroy(error instanceof Error ? error : new Error(String(error))))
  return { bytes: decoder, done, close: () => decoder.destroy() }
}

/** The downloaded bytes are not the ones their digest names. Distinct from a network failure: it is never retried. */
export class DigestMismatch extends Error {
  constructor() {
    super("download does not match its sha256")
    this.name = "DigestMismatch"
  }
}

const declaredLength = (response: Response): number | undefined => {
  const raw = response.headers.get("content-length")
  if (raw === null) return undefined
  const length = Number(raw)
  return Number.isSafeInteger(length) && length >= 0 ? length : undefined
}

/**
 * Streams a URL to `dest` and fails (deleting `dest`) unless its SHA-256 is `expected`. A download whose body is shorter than its
 * declared length is truncated and fails too. Above MULTIPART_THRESHOLD_BYTES it is fetched in PART_BYTES ranges, PARALLEL at a
 * time, then verified as a whole.
 */
export async function downloadVerified(url: string, dest: string, expected: string, headers: Readonly<Record<string, string>> = {}): Promise<void> {
  try {
    const response = await fetch(url, { headers })
    if (!response.ok || response.body === null) throw new Error(`download failed: HTTP ${response.status}`)
    const length = declaredLength(response)
    if (length !== undefined && length > MULTIPART_THRESHOLD_BYTES) {
      await response.body.cancel()
      await downloadRanges(url, dest, length, headers)
      if ((await digestFile(dest)).sha256 !== expected) throw new DigestMismatch()
      return
    }
    const counter = new HashCount()
    await pipeline(Readable.from(readChunks(response.body)), counter, createWriteStream(dest))
    const digest = counter.digest()
    if (length !== undefined && digest.bytes !== length) throw new Error(`download is truncated: ${digest.bytes} of ${length} bytes`)
    if (digest.sha256 !== expected) throw new DigestMismatch()
  } catch (error) {
    await rm(dest, { force: true })
    throw error
  }
}

/** Writes `length` bytes of `url` into `dest`, one PART_BYTES range at a time, PARALLEL in flight. Every range must be whole. */
async function downloadRanges(url: string, dest: string, length: number, headers: Readonly<Record<string, string>>): Promise<void> {
  const handle = await open(dest, "w")
  try {
    await pool(Math.ceil(length / PART_BYTES), PARALLEL, async (index) => {
      const start = index * PART_BYTES
      const end = Math.min(start + PART_BYTES, length) - 1
      const response = await fetch(url, { headers: { ...headers, range: `bytes=${start}-${end}` } })
      if (response.status !== 206 || response.body === null) throw new Error(`range ${start}-${end} answered HTTP ${response.status}`)
      if (response.headers.get("content-range") !== `bytes ${start}-${end}/${length}`) throw new Error(`range ${start}-${end} answered another span`)
      let position = start
      for await (const chunk of readChunks(response.body)) {
        await handle.write(chunk, 0, chunk.length, position)
        position += chunk.length
      }
      if (position !== end + 1) throw new Error(`range ${start}-${end} is truncated`)
    })
  } finally {
    await handle.close()
  }
}

/**
 * Runs `task` for each index in `0..count-1`, `limit` at a time. Waits for every task that started before it returns; the
 * first failure is the one thrown, and no task starts after it.
 */
async function pool(count: number, limit: number, task: (index: number) => Promise<void>): Promise<void> {
  let next = 0
  let failed = false
  const worker = async (): Promise<void> => {
    while (!failed && next < count) {
      const index = next++
      try {
        await task(index)
      } catch (error) {
        failed = true
        throw error
      }
    }
  }
  const results = await Promise.allSettled(Array.from({ length: Math.min(limit, count) }, worker))
  for (const result of results) if (result.status === "rejected") throw result.reason
}

/** One HTTP exchange. A body is a string, or a byte range of a file streamed without buffering it. */
type Body = string | { readonly file: string; readonly start: number; readonly length: number }

function exchange(method: string, url: string, headers: Readonly<Record<string, string>>, body?: Body): Promise<{ readonly status: number; readonly text: string }> {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const transport = target.protocol === "https:" ? https : http
    const length = body === undefined ? 0 : typeof body === "string" ? Buffer.byteLength(body) : body.length
    const request = transport.request(target, { method, headers: { ...headers, "content-length": String(length) } }, (response) => {
      const chunks: Buffer[] = []
      response.on("data", (chunk: Buffer) => chunks.push(chunk))
      response.once("error", reject)
      response.once("end", () => resolve({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }))
    })
    request.once("error", reject)
    if (body === undefined || typeof body === "string") request.end(body)
    else if (body.length === 0) request.end()
    else pipeline(createReadStream(body.file, { start: body.start, end: body.start + body.length - 1 }), request).catch(reject)
  })
}

/** Runs `attempt` until it succeeds, or is refused (a 4xx), or has been tried ATTEMPTS times. Returns the successful reply. */
async function attempted(what: string, attempt: () => Promise<{ readonly status: number; readonly text: string }>): Promise<{ readonly status: number; readonly text: string }> {
  for (let tries = 1; ; tries++) {
    let reply: { readonly status: number; readonly text: string } | undefined
    try {
      reply = await attempt()
    } catch (error) {
      if (tries >= ATTEMPTS) throw error
      await sleep(500 * tries)
      continue
    }
    if (reply.status >= 200 && reply.status < 300) return reply
    if (reply.status < 500 || tries >= ATTEMPTS) throw new Error(`${what} refused: HTTP ${reply.status}`)
    await sleep(500 * tries)
  }
}

/** The URL with one query parameter set. The upload URL's own `token` is kept as it is. */
function withQuery(url: string, name: string, value: string): string {
  const target = new URL(url)
  target.searchParams.set(name, value)
  return target.toString()
}

/**
 * Uploads a file to a presigned `…/blob?token=…` URL. At most 64 MiB is one PUT; larger files are multipart: create, parts of
 * PART_BYTES (4 at a time, each retried), then complete. A failed multipart upload is aborted, so nothing is left behind.
 * Every request carries the sha256 the server verifies: `x-content-sha256` on a PUT and on create.
 */
export async function putFile(url: string, file: string, digest: Digest): Promise<void> {
  const sha = { "x-content-sha256": digest.sha256, "content-type": "application/octet-stream" }
  if (digest.bytes <= MULTIPART_THRESHOLD_BYTES) {
    await attempted("upload", () => exchange("PUT", url, sha, { file, start: 0, length: digest.bytes }))
    return
  }
  const created = await attempted("multipart create", () => exchange("POST", withQuery(url, "create", ""), sha))
  const upload = parseField(created.text, "upload")
  const partUrl = (number: number): string => withQuery(withQuery(url, "part", String(number)), "upload", upload)
  const etags: string[] = []
  try {
    await pool(Math.ceil(digest.bytes / PART_BYTES), PARALLEL, async (index) => {
      const start = index * PART_BYTES
      const length = Math.min(PART_BYTES, digest.bytes - start)
      const reply = await attempted(`part ${index + 1}`, () => exchange("PUT", partUrl(index + 1), {}, { file, start, length }))
      etags[index] = parseField(reply.text, "etag")
    })
    const completed = await attempted("multipart complete", () =>
      exchange("POST", withQuery(withQuery(url, "complete", ""), "upload", upload), { "content-type": "application/json" }, JSON.stringify({ etags })),
    )
    const stored = JSON.parse(completed.text) as { readonly bytes?: unknown }
    if (stored.bytes !== digest.bytes) throw new Error(`multipart upload stored ${String(stored.bytes)} bytes, not ${digest.bytes}`)
  } catch (error) {
    await exchange("POST", withQuery(withQuery(url, "abort", ""), "upload", upload), {}).catch(() => undefined)
    throw error
  }
}

/** A string field of a JSON reply the server must have set. */
function parseField(text: string, name: string): string {
  const value = (JSON.parse(text) as Record<string, unknown>)[name]
  if (typeof value !== "string" || value === "") throw new Error(`upload reply has no ${name}`)
  return value
}

async function* readChunks(body: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return
    yield value
  }
}

/** Digest of a whole file, read in streaming chunks. */
export async function digestFile(file: string): Promise<Digest> {
  const counter = new HashCount()
  // The counter's output needs a consumer, or the pipeline never finishes.
  await pipeline(createReadStream(file), counter, new Writable({ write: (_chunk, _encoding, callback) => callback() }))
  return counter.digest()
}
