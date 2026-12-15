import { createHash, type Hash } from "node:crypto"
import { setMaxListeners } from "node:events"
import { Worker } from "node:worker_threads"
import { accessSync, constants, createReadStream, createWriteStream, readFileSync, type Stats, type WriteStream } from "node:fs"
import { lstat, mkdir, open, rm, symlink, unlink, type FileHandle } from "node:fs/promises"
import { freemem } from "node:os"
import { delimiter, dirname, join, relative, sep } from "node:path"
import * as http from "node:http"
import * as https from "node:https"
import { Readable, Transform, Writable, type TransformCallback } from "node:stream"
import { pipeline } from "node:stream/promises"
import { createZstdCompress, createZstdDecompress, constants as zlibConstants } from "node:zlib"
import type { ChildProcess } from "node:child_process"
import { spawnGroup, stdinOf, stdoutOf, terminateGroup } from "./process.ts"
import { sleep } from "./wire.ts"
import { forEachTarEntry, type TarBody, type TarEntry } from "./tar.ts"

/** Compression level for cache and artifact archives. Level 1: 1 GiB of incompressible data packs in 2.0 s against 4.9 s at level 3, and node_modules is 20% larger (measured on a job machine). */
const LEVEL = 1
/** One try and three retries for every upload request and every download part: a transient failure is retried, a refusal is not. */
const ATTEMPTS = 4
/** Objects up to this size are one PUT; larger ones are multipart. */
export const MULTIPART_THRESHOLD_BYTES = 64 * 1024 * 1024
/** The size of every multipart upload part. */
export const PART_BYTES = 32 * 1024 * 1024
/** The size of every ranged download part: 32 in flight fit the retry budget without stalling the file. */
export const DOWNLOAD_PART_BYTES = 16 * 1024 * 1024
/** Parts in flight at once, for ranged downloads: 32 measured 1.8 s per GiB against 2.6-2.8 s at 16. */
const RANGE_PARALLEL = 32
/** Parts in flight at once, for multipart uploads: 16 measured ~4.0s vs ~6.4s at 32 against R2. */
const UPLOAD_PARALLEL = 16
/** Part 0 size for streaming downloads: 4 MiB so decompression starts immediately. */
const ORDERED_FIRST_PART_BYTES = 4 * 1024 * 1024
/** Remaining part size for streaming downloads: 16 MiB reduces per-request overhead. */
const ORDERED_PART_BYTES = 16 * 1024 * 1024
/** Parts of such a download in flight at once. */
const ORDERED_PARALLEL = 32
/** A part with no bytes for this long is aborted and fetched again. */
const STALL_MILLIS = 10_000
/** Shorter stall cutoff for small ordered cache-restore parts so a hung socket retries in 3 s instead of waiting 10 s. */
const ORDERED_STALL_MILLIS = 3_000
/** Watchdog check cadence for per-attempt inactivity detection. */
const WATCHDOG_MILLIS = 500
/** High-water mark for streaming file reads and pipes. */
const STREAM_HIGH_WATER_MARK = 1024 * 1024
/** Keep-alive socket pool limit per agent. */
const AGENT_MAX_SOCKETS = 64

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

export class HashCount extends Transform {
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

/**
 * Pipes `source` into a child's stdin, deliberately not via `pipeline()`:
 * when the child exits while input is still in flight, pipeline() can wait
 * forever on a `finish` that already passed (observed hanging a cache
 * restore's decompressor on CI while the zstd process was long gone).
 * Completion here is the child's own exit — read through `exited()` by the
 * caller — which is stronger anyway: exit 0 proves the child consumed the
 * stream through EOF, and a source error destroys the child's stdin so a
 * truncated stream makes the child fail instead of passing silently.
 * Errors on the child's stdin (EPIPE after an early exit) are swallowed for
 * the same reason: the exit status carries the real failure.
 */
export function pipeInto(child: ChildProcess, source: Readable): void {
  const stdin = stdinOf(child)
  stdin.on("error", () => undefined)
  source.on("error", (error: Error) => stdin.destroy(error))
  source.pipe(stdin)
}

/**
 * Fails if the process exits non-zero. Attach before the process can exit.
 * Settles on `exit`, not `close`: `close` also waits for every stdio stream
 * to close, and a caller that stops reading stdout early (a tar reader
 * stopping at the zero block, leaving the trailer unread) leaves the pipe
 * neither drained nor ended, so `close` may never fire even though the
 * process is long gone. The exit code is known at `exit`; buffered stdout
 * remains readable afterwards for whoever is still consuming it.
 */
function exited(child: ChildProcess, what: string): Promise<void> {
  return new Promise((resolve, reject) => {
    child.once("error", reject)
    child.once("exit", (code, signal) => {
      if (code === 0) resolve()
      else reject(new Error(`${what} failed: ${code === null ? `signal ${signal}` : `exit ${code}`}`))
    })
  })
}

export type UploadSource =
  | { readonly kind: "file"; readonly path: string }
  | { readonly kind: "memory"; readonly chunks: ReadonlyArray<Buffer> }

export interface ArchiveResult extends Digest {
  readonly source: UploadSource
}

function writeToStream(stream: Writable, chunk: Buffer): Promise<void> {
  if (stream.write(chunk)) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const onDrain = (): void => {
      cleanup()
      resolve()
    }
    const onError = (error: Error): void => {
      cleanup()
      reject(error)
    }
    const cleanup = (): void => {
      stream.removeListener("drain", onDrain)
      stream.removeListener("error", onError)
    }
    stream.once("drain", onDrain)
    stream.once("error", onError)
  })
}

class MemoryOrFileSink extends Writable {
  readonly #budget: number
  readonly #out: string
  #buffered: Buffer[] = []
  #bufferedBytes = 0
  #spilled: WriteStream | undefined

  constructor(budget: number, out: string) {
    super()
    this.#budget = budget
    this.#out = out
  }

  source(): UploadSource {
    return this.#spilled !== undefined ? { kind: "file", path: this.#out } : { kind: "memory", chunks: this.#buffered }
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    if (this.#spilled === undefined && this.#bufferedBytes + chunk.length <= this.#budget) {
      this.#buffered.push(chunk)
      this.#bufferedBytes += chunk.length
      callback()
      return
    }
    void this.#spillAndWrite(chunk).then(
      () => callback(),
      (error: unknown) => callback(error instanceof Error ? error : new Error(String(error))),
    )
  }

  async #spillAndWrite(chunk: Buffer): Promise<void> {
    if (this.#spilled === undefined) {
      const stream = createWriteStream(this.#out)
      this.#spilled = stream
      const pending = this.#buffered
      this.#buffered = []
      this.#bufferedBytes = 0
      for (const piece of pending) await writeToStream(stream, piece)
    }
    await writeToStream(this.#spilled, chunk)
  }

  override _final(callback: (error?: Error | null) => void): void {
    const stream = this.#spilled
    if (stream === undefined) {
      callback()
      return
    }
    stream.once("error", (error) => callback(error))
    stream.end(() => callback())
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    if (this.#spilled !== undefined) this.#spilled.destroy(error ?? undefined)
    callback(error)
  }
}

/**
 * Packs `paths` (relative to `cwd`) into compressed tar+zstd, buffering in RAM up to `memoryBudgetBytes`
 * and transparently spilling to `out` only if the compressed stream exceeds the budget.
 */
export async function createArchiveToMemoryOrFile(options: {
  readonly cwd: string
  readonly paths: ReadonlyArray<string>
  readonly out: string
  readonly memoryBudgetBytes?: number
  readonly noRecursion?: boolean
}): Promise<ArchiveResult> {
  // COPYFILE_DISABLE stops bsdtar (macOS) from writing `._` metadata entries beside the files: they are not the cache's.
  const env = { ...process.env, COPYFILE_DISABLE: "1" }
  // `-C` must come before `-T -`: GNU tar treats the `-T` names as file
  // arguments, after which a `-C` is positional and has no effect (BSD tar
  // accepts either order). The manifest is then read inside `cwd`.
  const tarArgs = options.noRecursion === true
    ? ["-c", "-f", "-", "--no-recursion", "-C", options.cwd, "--null", "-T", "-"]
    : ["-c", "-f", "-", "-C", options.cwd, ...options.paths]
  const tar = spawnGroup("tar", tarArgs, { stdio: [options.noRecursion === true ? "pipe" : "ignore", "pipe", "pipe"], env })
  if (options.noRecursion === true) {
    const manifest = options.paths.length === 0 ? "" : `${options.paths.join("\0")}\0`
    stdinOf(tar).end(manifest)
  }
  const counter = new HashCount()
  const sink = new MemoryOrFileSink(options.memoryBudgetBytes ?? 0, options.out)
  const tarDone = exited(tar, "tar")
  if (zstdBinary) {
    const zstd = spawnGroup("zstd", ["-T0", `-${LEVEL}`, "-q", "-c"], { stdio: ["pipe", "pipe", "pipe"] })
    const zstdDone = exited(zstd, "zstd")
    pipeInto(zstd, stdoutOf(tar))
    await Promise.all([pipeline(stdoutOf(zstd), counter, sink), tarDone, zstdDone])
  } else {
    const codec = createZstdCompress({ params: { [zlibConstants.ZSTD_c_compressionLevel]: LEVEL } })
    await Promise.all([pipeline(stdoutOf(tar), codec, counter, sink), tarDone])
  }
  const digest = counter.digest()
  return { source: sink.source(), sha256: digest.sha256, bytes: digest.bytes }
}

/** `tar` of `paths` (relative to `cwd`), compressed with zstd -1, written to `out`. Returns the archive digest. */
export async function createArchive(options: { readonly cwd: string; readonly paths: ReadonlyArray<string>; readonly out: string }): Promise<Digest> {
  const result = await createArchiveToMemoryOrFile({ ...options, memoryBudgetBytes: 0 })
  return { sha256: result.sha256, bytes: result.bytes }
}

/**
 * The decompressed bytes of a `.tar.zst` stream, piped through zstd. `done` settles when the decompressor has finished
 * and fails if it did not finish cleanly. `close` stops it early; a caller that stops reading must call it.
 */
export function decompressStream(input: Readable): { readonly bytes: AsyncIterable<Uint8Array>; readonly done: Promise<void>; readonly close: () => void } {
  if (zstdBinary) {
    const zstd = spawnGroup("zstd", ["-d", "-q", "-c"], { stdio: ["pipe", "pipe", "pipe"] })
    pipeInto(zstd, input)
    const done = exited(zstd, "zstd")
    done.catch(() => undefined)
    return {
      bytes: stdoutOf(zstd),
      done,
      close: () => {
        input.destroy()
        terminateGroup(zstd)
      },
    }
  }
  const decoder = createZstdDecompress()
  const done = pipeline(input, decoder)
  done.catch((error: unknown) => decoder.destroy(error instanceof Error ? error : new Error(String(error))))
  return {
    bytes: decoder,
    done,
    close: () => {
      input.destroy()
      decoder.destroy()
    },
  }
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
  const done = pipeline(createReadStream(file, { highWaterMark: STREAM_HIGH_WATER_MARK }), decoder)
  done.catch((error: unknown) => decoder.destroy(error instanceof Error ? error : new Error(String(error))))
  return { bytes: decoder, done, close: () => decoder.destroy() }
}

/** The downloaded bytes are not the ones their digest names. Distinct from a network failure: retried once, as a whole. */
export class DigestMismatch extends Error {
  constructor() {
    super("download does not match its sha256")
    this.name = "DigestMismatch"
  }
}

const declaredLength = (response: http.IncomingMessage): number | undefined => {
  const raw = response.headers["content-length"]
  if (raw === undefined) return undefined
  const length = Number(raw)
  return Number.isSafeInteger(length) && length >= 0 ? length : undefined
}

/** The server refused the request (a 4xx other than 408/429): trying again cannot fix it. */
class Refused extends Error {
  constructor(what: string, status: number) {
    super(`${what} refused: HTTP ${status}`)
    this.name = "Refused"
  }
}

/**
 * Streams a URL to `dest` and fails (deleting `dest`) unless its SHA-256 is `expected`. The first request asks for the
 * first DOWNLOAD_PART_BYTES straight away: a 200, or a 206 holding the whole object, is the complete small case,
 * streamed and verified in one pass. Otherwise the remaining ranges are fetched RANGE_PARALLEL at a time while a hash
 * worker verifies each part from the file as it lands, off the download's thread. The file is complete and verified
 * before this returns: unverified bytes are never unpacked.
 */
export async function downloadVerified(url: string, dest: string, expected: string, headers: Readonly<Record<string, string>> = {}): Promise<void> {
  // A mismatch was seen live on an object other jobs fetched intact, so it came from the transfer: one more try, and a
  // second mismatch is final (a stored object that is wrong stays refused).
  try {
    await downloadOnce(url, dest, expected, headers)
  } catch (error) {
    if (!(error instanceof DigestMismatch)) throw error
    await downloadOnce(url, dest, expected, headers)
  }
}

async function downloadOnce(url: string, dest: string, expected: string, headers: Readonly<Record<string, string>>): Promise<void> {
  const abort = new AbortController()
  setMaxListeners(0, abort.signal) // every part in flight listens
  try {
    const handle = await open(dest, "w+")
    try {
      await downloadInto(url, headers, handle, dest, expected, abort.signal, () => abort.abort())
    } finally {
      await handle.close()
    }
  } catch (error) {
    abort.abort()
    await rm(dest, { force: true })
    throw error
  }
}

/** One keep-alive pool for ranged downloads: up to 64 sockets shared across downloads in this process. */
const httpDownloadAgent = new http.Agent({ keepAlive: true, maxSockets: AGENT_MAX_SOCKETS })
const httpsDownloadAgent = new https.Agent({ keepAlive: true, maxSockets: AGENT_MAX_SOCKETS })
/** The pool for uploads and their control requests: persistent keep-alive connections across parts. */
const httpUploadAgent = new http.Agent({ keepAlive: true, maxSockets: AGENT_MAX_SOCKETS })
const httpsUploadAgent = new https.Agent({ keepAlive: true, maxSockets: AGENT_MAX_SOCKETS })

/**
 * A GET whose headers arrive within STALL_MILLIS. Its body is timed by `readSoon`. Redirects are never followed:
 * the blob server answers 200/206/404/416 directly, so a 3xx is refused like any other unexpected status.
 */
function requestSoon(url: string, headers: Readonly<Record<string, string>>, signal: AbortSignal, stallMillis: number = STALL_MILLIS): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason)
      return
    }
    const target = new URL(url)
    const transport = target.protocol === "https:" ? https : http
    const request = transport.request(target, {
      method: "GET",
      headers,
      agent: target.protocol === "https:" ? httpsDownloadAgent : httpDownloadAgent,
    })
    let live = true
    const timer = setTimeout(() => {
      if (!live) return
      live = false
      signal.removeEventListener("abort", onAbort)
      const err = new Error(`no answer for ${stallMillis} ms`)
      request.destroy(err)
      reject(err)
    }, stallMillis)
    const onAbort = (): void => {
      if (!live) return
      live = false
      clearTimeout(timer)
      signal.removeEventListener("abort", onAbort)
      request.destroy()
      reject(signal.reason)
    }
    signal.addEventListener("abort", onAbort)
    request.once("response", (response: http.IncomingMessage) => {
      if (!live) {
        response.destroy()
        return
      }
      live = false
      clearTimeout(timer)
      signal.removeEventListener("abort", onAbort)
      resolve(response)
    })
    request.once("error", (error: unknown) => {
      if (!live) return
      live = false
      clearTimeout(timer)
      signal.removeEventListener("abort", onAbort)
      reject(error)
    })
    request.end()
  })
}

/** The first range request, which also learns the object's size. Transient failures wait and return undefined: fetch again. */
async function fetchFirst(
  url: string,
  headers: Readonly<Record<string, string>>,
  end: number,
  signal: AbortSignal,
  attempt: number,
  stallMillis: number = STALL_MILLIS,
): Promise<http.IncomingMessage | undefined> {
  let response: http.IncomingMessage
  try {
    response = await requestSoon(url, { ...headers, range: `bytes=0-${end}` }, signal, stallMillis)
  } catch (error) {
    if (signal.aborted || attempt >= ATTEMPTS) throw error
    await sleep(200 * attempt)
    return undefined
  }
  const status = response.statusCode ?? 0
  if (status === 200 || status === 206 || status === 416) return response
  cancelBody(response)
  if (status === 408 || status === 429 || status >= 500) {
    if (attempt >= ATTEMPTS) throw new Error(`download failed: HTTP ${status}`)
    await sleep(200 * attempt)
    return undefined
  }
  throw new Refused("download", status)
}

/** The `{ last, total }` of a first-range reply, or undefined when it is not exactly bytes 0-…: fetched again. */
function firstSpan(response: http.IncomingMessage, end: number): { readonly last: number; readonly total: number } | undefined {
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers["content-range"] ?? "")
  if (match === null || match[1] !== "0") return undefined
  const last = Number(match[2])
  const total = Number(match[3])
  if (!Number.isSafeInteger(last) || !Number.isSafeInteger(total) || last + 1 > total) return undefined
  if (last + 1 !== total && last !== end) return undefined
  return { last, total }
}

/** Drops a reply the download gives up on, freeing its socket instead of returning it to the pool. */
function cancelBody(response: http.IncomingMessage): void {
  response.destroy()
}

async function downloadInto(
  url: string,
  headers: Readonly<Record<string, string>>,
  handle: FileHandle,
  path: string,
  expected: string,
  signal: AbortSignal,
  abort: () => void,
): Promise<void> {
  const end = DOWNLOAD_PART_BYTES - 1
  for (let attempt = 1; ; attempt++) {
    const response = await fetchFirst(url, headers, end, signal, attempt)
    if (response === undefined) continue
    if (response.statusCode === 416) {
      // A range over an empty object is unsatisfiable: one plain GET fetches the whole thing.
      cancelBody(response)
      await streamSingle(url, headers, handle, expected, signal)
      return
    }
    const hash = createHash("sha256")
    if (response.statusCode === 200) {
      // The server ignored the range: this body is the whole object.
      const length = declaredLength(response)
      try {
        await streamSpan(response, handle, 0, length === undefined ? undefined : length - 1, hash, signal)
      } catch (error) {
        if (signal.aborted || attempt >= ATTEMPTS) throw error
        await sleep(200 * attempt)
        continue
      }
      if (hash.digest("hex") !== expected) throw new DigestMismatch()
      return
    }
    const span = firstSpan(response, end)
    if (span === undefined) {
      cancelBody(response)
      if (signal.aborted || attempt >= ATTEMPTS) throw new Error("first range answered another span")
      await sleep(200 * attempt)
      continue
    }
    if (span.last + 1 < span.total) {
      // The other parts start now, beside this one's body.
      const body = response
      const first = async (): Promise<void> => {
        try {
          await streamSpan(body, handle, 0, span.last, undefined, signal)
        } catch (error) {
          if (signal.aborted) throw error
          await fetchSpanRetried(url, headers, 0, span.last, span.total, handle, signal)
        }
      }
      await downloadParts(url, headers, handle, path, span.total, first, expected, signal, abort)
      return
    }
    try {
      await streamSpan(response, handle, 0, span.last, hash, signal)
    } catch (error) {
      if (signal.aborted || attempt >= ATTEMPTS) throw error
      await sleep(200 * attempt)
      continue
    }
    if (hash.digest("hex") !== expected) throw new DigestMismatch()
    return
  }
}

/** One plain GET for the 416 fallback (an empty object): streamed and verified, never resumed. */
async function streamSingle(
  url: string,
  headers: Readonly<Record<string, string>>,
  handle: FileHandle,
  expected: string,
  signal: AbortSignal,
): Promise<void> {
  const response = await requestSoon(url, headers, signal)
  const status = response.statusCode ?? 0
  if (status < 200 || status >= 300) {
    cancelBody(response)
    throw new Error(`download failed: HTTP ${status}`)
  }
  const length = declaredLength(response)
  const hash = createHash("sha256")
  await streamSpan(response, handle, 0, length === undefined ? undefined : length - 1, hash, signal)
  if (hash.digest("hex") !== expected) throw new DigestMismatch()
}

/**
 * Streams one body to `dest` at `start`, feeding `hash` when one is given. Every byte lands at its offset; a body that
 * ends early, stalls, or breaks is an error, never a partial span.
 */
async function streamSpan(
  body: http.IncomingMessage,
  handle: FileHandle,
  start: number,
  last: number | undefined,
  hash: Hash | undefined,
  signal: AbortSignal,
): Promise<void> {
  let position = start
  await pumpSpan(body, start, last, signal, async (chunk) => {
    hash?.update(chunk)
    await writeAt(handle, chunk, position)
    position += chunk.length
  })
}

/**
 * Hands one body's bytes, in order, to `sink`. A body that ends early, stalls, or breaks is an error, never a partial
 * span: nothing that reads these bytes may treat a short one as whole. Uses a single per-attempt inactivity watchdog
 * and abort listener rather than allocating a Promise/timer per chunk.
 */
async function pumpSpan(
  body: http.IncomingMessage,
  start: number,
  last: number | undefined,
  signal: AbortSignal,
  sink: (chunk: Buffer) => Promise<void>,
  stallMillis: number = STALL_MILLIS,
): Promise<void> {
  if (signal.aborted) throw signal.reason
  let position = start
  let finished = false
  let lastActivity = Date.now()
  let stalledError: Error | undefined
  const watchdog = setInterval(() => {
    if (Date.now() - lastActivity >= stallMillis) {
      stalledError = new Error(last === undefined ? `download stalled: no bytes for ${stallMillis} ms` : `range ${start}-${last} stalled: no bytes for ${stallMillis} ms`)
      body.destroy(stalledError)
    }
  }, WATCHDOG_MILLIS)
  const onAbort = (): void => {
    body.destroy(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason)))
  }
  signal.addEventListener("abort", onAbort, { once: true })
  try {
    for await (const chunk of body as AsyncIterable<Buffer>) {
      lastActivity = Date.now()
      await sink(chunk)
      lastActivity = Date.now()
      position += chunk.length
    }
    finished = true
  } catch (error) {
    if (signal.aborted) throw signal.reason
    if (stalledError !== undefined) throw stalledError
    throw error
  } finally {
    clearInterval(watchdog)
    signal.removeEventListener("abort", onAbort)
    if (!finished) body.destroy()
  }
  if (signal.aborted) throw signal.reason
  if (stalledError !== undefined) throw stalledError
  if (last !== undefined && position !== last + 1) throw new Error(`download is truncated: ${position - start} of ${last - start + 1} bytes`)
}

/** One body's bytes, whole, read through the stall guard: for a part that waits in memory for its turn. */
async function bufferSpan(body: http.IncomingMessage, start: number, last: number, signal: AbortSignal, stallMillis: number = STALL_MILLIS): Promise<Buffer> {
  const pieces: Buffer[] = []
  await pumpSpan(body, start, last, signal, async (chunk) => {
    pieces.push(chunk)
  }, stallMillis)
  return Buffer.concat(pieces)
}

/** Writes `chunk` whole at `position`: a short write is continued, never left partial. */
async function writeAt(handle: FileHandle, chunk: Uint8Array, position: number): Promise<void> {
  let offset = 0
  while (offset < chunk.length) {
    const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset, position + offset)
    if (bytesWritten === 0) throw new Error(`download stalled writing at byte ${position + offset}`)
    offset += bytesWritten
  }
}

/** One attempt at `bytes=start-last` of a `total`-byte object: the span lands whole at its offset, or an error. */
async function fetchSpan(
  url: string,
  headers: Readonly<Record<string, string>>,
  start: number,
  last: number,
  total: number,
  handle: FileHandle,
  signal: AbortSignal,
): Promise<void> {
  const response = await openSpan(url, headers, start, last, total, signal)
  await streamSpan(response, handle, start, last, undefined, signal)
}

/** Opens `bytes=start-last` of a `total`-byte object and checks the reply before a byte of it is read. */
async function openSpan(
  url: string,
  headers: Readonly<Record<string, string>>,
  start: number,
  last: number,
  total: number,
  signal: AbortSignal,
  stallMillis: number = STALL_MILLIS,
): Promise<http.IncomingMessage> {
  let response: http.IncomingMessage
  try {
    response = await requestSoon(url, { ...headers, range: `bytes=${start}-${last}` }, signal, stallMillis)
  } catch (error) {
    if (signal.aborted) throw error
    throw new Error(`range ${start}-${last} failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  const status = response.statusCode ?? 0
  if (status === 408 || status === 429 || status >= 500) {
    cancelBody(response)
    throw new Error(`range ${start}-${last} failed: HTTP ${status}`)
  }
  if (status !== 206) {
    cancelBody(response)
    throw new Refused(`range ${start}-${last}`, status)
  }
  if (response.headers["content-range"] !== `bytes ${start}-${last}/${total}`) {
    cancelBody(response)
    throw new Error(`range ${start}-${last} answered another span`)
  }
  return response
}

/** Fetches one span again from its start, never resumed: 4 tries with short growing waits, then the download fails. */
async function fetchSpanRetried(
  url: string,
  headers: Readonly<Record<string, string>>,
  start: number,
  last: number,
  total: number,
  handle: FileHandle,
  signal: AbortSignal,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await fetchSpan(url, headers, start, last, total, handle, signal)
      return
    } catch (error) {
      if (signal.aborted || error instanceof Refused || attempt >= ATTEMPTS) throw error
      await sleep(200 * attempt)
    }
  }
}

/**
 * Fetches a `total`-byte object RANGE_PARALLEL spans at a time (`first` is span 0, whose reply is already here) while
 * a hash worker verifies each part from the file as it lands. One part's final failure aborts the others through `abort`.
 */
async function downloadParts(
  url: string,
  headers: Readonly<Record<string, string>>,
  handle: FileHandle,
  path: string,
  total: number,
  first: () => Promise<void>,
  expected: string,
  signal: AbortSignal,
  abort: () => void,
): Promise<void> {
  const count = Math.ceil(total / DOWNLOAD_PART_BYTES)
  const gates = Array.from({ length: count }, () => {
    let done!: () => void
    const gate = new Promise<void>((resolve) => {
      done = resolve
    })
    return { gate, done }
  })
  const parts = pool(
    count,
    RANGE_PARALLEL,
    async (index) => {
      const start = index * DOWNLOAD_PART_BYTES
      const last = Math.min(start + DOWNLOAD_PART_BYTES, total) - 1
      await (index === 0 ? first() : fetchSpanRetried(url, headers, start, last, total, handle, signal))
      gates[index]?.done()
    },
    abort,
  )
  const hashing = hashInWorker(path, gates, total, signal)
  const [partsResult, hashResult] = await Promise.allSettled([parts, hashing])
  if (partsResult.status === "rejected") throw partsResult.reason
  if (hashResult.status === "rejected") throw hashResult.reason
  if (hashResult.value !== expected) throw new DigestMismatch()
}

/**
 * The `eval`'d hash worker: plain JavaScript, no imports of its own, so it runs from the single-file runner bundle.
 * It opens the destination read-only and hashes one `[start, last]` span per message, in the order the main thread
 * posts them; `{ done: true }` answers with the hex digest. Any failure answers `{ error }`, never a digest.
 */
const HASH_WORKER_CODE = [
  'const { parentPort } = require("node:worker_threads");',
  'const { openSync, readSync, closeSync } = require("node:fs");',
  'const { createHash } = require("node:crypto");',
  "const buffer = Buffer.alloc(262144);",
  "let fd = -1;",
  'let hash = createHash("sha256");',
  'parentPort.on("message", (msg) => {',
  "  try {",
  "    if (msg.file !== undefined) { fd = openSync(msg.file, \"r\"); }",
  "    else if (msg.span !== undefined) {",
  "      let position = msg.span[0];",
  "      const last = msg.span[1];",
  "      while (position <= last) {",
  "        const read = readSync(fd, buffer, 0, Math.min(buffer.length, last - position + 1), position);",
  '        if (read === 0) throw new Error("download vanished at byte " + position);',
  "        hash.update(buffer.subarray(0, read));",
  "        position += read;",
  "      }",
  "    } else {",
  '      const digest = hash.digest("hex");',
  "      if (fd !== -1) closeSync(fd);",
  "      fd = -1;",
  "      parentPort.postMessage({ digest });",
  "    }",
  "  } catch (error) {",
  "    parentPort.postMessage({ error: error instanceof Error ? error.message : String(error) });",
  "  }",
  "});",
].join("\n")

/**
 * Feeds the spans into a hash worker in order as each download completes, reading each from the file once it has
 * landed. The main thread only posts which spans are complete; the reads and the sha256 run on another thread, so
 * they no longer share one thread with TLS and the writes. A worker failure rejects, never skips the check; the
 * worker is always terminated, so it never keeps the process alive.
 */
function hashInWorker(
  path: string,
  gates: ReadonlyArray<{ readonly gate: Promise<void>; readonly done: () => void }>,
  total: number,
  signal: AbortSignal,
): Promise<string> {
  let worker: Worker
  try {
    worker = new Worker(HASH_WORKER_CODE, { eval: true })
  } catch (error) {
    return Promise.reject(error)
  }
  return new Promise<string>((resolve, reject) => {
    let done = false
    const fail = (error: unknown): void => {
      if (done) return
      done = true
      worker.terminate().catch(() => undefined)
      reject(error)
    }
    const giveUp = (): void => {
      // A part failed: its error carries the download, so the digest is a dummy the caller ignores.
      if (done) return
      done = true
      worker.terminate().catch(() => undefined)
      resolve("")
    }
    worker.once("error", fail)
    worker.once("exit", (code) => fail(new Error(`hash worker exited with code ${code}`)))
    worker.on("message", (message: { readonly digest?: string; readonly error?: string }) => {
      if (message.error !== undefined) fail(new Error(`hash worker failed: ${message.error}`))
      else if (message.digest !== undefined && !done) {
        done = true
        worker.terminate().catch(() => undefined)
        resolve(message.digest)
      }
    })
    worker.postMessage({ file: path })
    void feed()
    async function feed(): Promise<void> {
      const abandoned = new Promise<void>((abandon) => {
        if (signal.aborted) abandon()
        else signal.addEventListener("abort", () => abandon(), { once: true })
      })
      try {
        for (const [number, entry] of gates.entries()) {
          await Promise.race([entry.gate, abandoned])
          if (done || signal.aborted) return giveUp()
          const start = number * DOWNLOAD_PART_BYTES
          worker.postMessage({ span: [start, Math.min(start + DOWNLOAD_PART_BYTES, total) - 1] })
        }
        if (!done) worker.postMessage({ done: true })
      } catch (error) {
        fail(error)
      }
    }
  })
}

/**
 * Parts of a streaming download that may wait in memory at once: enough to keep sockets busy, never more than a
 * quarter of the free memory. A machine with almost nothing free buffers one part and runs slower, never fails.
 */
export function orderedWindow(freeBytes: number, partBytes: number = ORDERED_PART_BYTES): number {
  const share = Math.floor(freeBytes / (4 * partBytes))
  return Math.max(1, Math.min(ORDERED_PARALLEL, share))
}

/**
 * Bytes the machine can hand out without swapping. `/proc/meminfo`'s `MemAvailable` on Linux: its `MemFree` excludes
 * the page cache, which would size every window to one part on a machine that has plenty. Elsewhere, the OS figure.
 */
function freeMemory(): number {
  try {
    const available = /^MemAvailable:\s+(\d+) kB$/m.exec(readFileSync("/proc/meminfo", "utf8"))
    if (available?.[1] !== undefined) return Number(available[1]) * 1024
  } catch {
    // Not Linux: there is no MemAvailable to read.
  }
  return freemem()
}

export function availableMemoryBytes(): number {
  return freeMemory()
}

/**
 * Fetches `url` and hands its bytes to `write` in order, while later parts still arrive: a decompressor reads them as
 * they come instead of waiting for a whole file on disk. Every byte is hashed inline (hardware SHA-NI) as it is handed
 * over without copying buffers to another thread, so the digest is a check at the end rather than a second pass; a
 * mismatch throws after the consumer has seen the bytes, so the caller must build beside its target and never put what
 * it built in place until this resolves. A part that fails is asked for again from its start; one part's final failure
 * stops the rest through `abort`.
 */
export async function downloadOrdered(options: {
  readonly url: string
  readonly expected: string
  readonly write: (chunk: Buffer) => Promise<void>
  readonly headers?: Readonly<Record<string, string>>
  readonly partBytes?: number
  readonly stallMillis?: number
  readonly signal?: AbortSignal
  /** Called once the last byte has been handed over, before the digest is checked: the download's part of a log line. */
  readonly reachedEnd?: () => void
}): Promise<Digest> {
  if (options.signal?.aborted) throw options.signal.reason
  const abort = new AbortController()
  setMaxListeners(0, abort.signal) // every part in flight listens
  const onOuterAbort = (): void => abort.abort(options.signal?.reason)
  options.signal?.addEventListener("abort", onOuterAbort, { once: true })
  const firstPartBytes = options.partBytes ?? ORDERED_FIRST_PART_BYTES
  const restPartBytes = options.partBytes ?? ORDERED_PART_BYTES
  const stallMillis = options.stallMillis ?? ORDERED_STALL_MILLIS
  const hash = createHash("sha256")
  let bytes = 0
  const write = async (chunk: Buffer): Promise<void> => {
    bytes += chunk.length
    const writing = options.write(chunk)
    hash.update(chunk)
    await writing
  }
  try {
    await orderedInto(
      options.url,
      options.headers ?? {},
      firstPartBytes,
      restPartBytes,
      stallMillis,
      write,
      abort.signal,
      () => abort.abort(),
    )
    options.reachedEnd?.()
    const digest = { sha256: hash.digest("hex"), bytes }
    if (digest.sha256 !== options.expected) throw new DigestMismatch()
    return digest
  } catch (error) {
    abort.abort()
    throw error
  } finally {
    options.signal?.removeEventListener("abort", onOuterAbort)
  }
}

/** The first request, then either a whole body streamed once or the parts, handed over in order. */
async function orderedInto(
  url: string,
  headers: Readonly<Record<string, string>>,
  firstPartBytes: number,
  restPartBytes: number,
  stallMillis: number,
  write: (chunk: Buffer) => Promise<void>,
  signal: AbortSignal,
  abort: () => void,
): Promise<void> {
  const end = firstPartBytes - 1
  for (let attempt = 1; ; attempt++) {
    const response = await fetchFirst(url, headers, end, signal, attempt, stallMillis)
    if (response === undefined) continue
    if (response.statusCode === 416) {
      // A range over an empty object is unsatisfiable: one plain GET fetches the whole thing.
      cancelBody(response)
      await orderedSingle(url, headers, write, signal, stallMillis)
      return
    }
    if (response.statusCode === 200) {
      // The server ignores ranges: this body is the whole object, and no part of it can be asked for again.
      const length = declaredLength(response)
      await pumpSpan(response, 0, length === undefined ? undefined : length - 1, signal, write, stallMillis)
      return
    }
    const span = firstSpan(response, end)
    if (span === undefined) {
      cancelBody(response)
      if (signal.aborted || attempt >= ATTEMPTS) throw new Error("first range answered another span")
      await sleep(200 * attempt)
      continue
    }
    // The first part is already open. It is buffered whole before anything is written, so a body that breaks is asked
    // for again rather than restarted after the consumer has seen its first half.
    const first = (): Promise<Buffer> => bufferSpan(response, 0, span.last, signal, stallMillis)
    if (span.last + 1 === span.total) {
      // A small object: the one part is the whole of it.
      await write(await firstPart(url, headers, first, 0, span.last, span.total, signal, stallMillis))
      return
    }
    await orderedParts({ url, headers, total: span.total, firstPartBytes, restPartBytes, stallMillis, first, write, signal, abort })
    return
  }
}

/**
 * Hands the parts of a `total`-byte object to `write` in order, `orderedWindow` of them in flight. A part waits in
 * memory only until every earlier part has been written, so a slow early part holds back the order without holding
 * back memory: at most a window of parts is buffered, whatever the download's size.
 */
async function orderedParts(source: {
  readonly url: string
  readonly headers: Readonly<Record<string, string>>
  readonly total: number
  readonly firstPartBytes: number
  readonly restPartBytes: number
  readonly stallMillis: number
  /** Part 0's body, already open: buffered whole, and fetched as a range if it breaks. */
  readonly first: () => Promise<Buffer>
  readonly write: (chunk: Buffer) => Promise<void>
  readonly signal: AbortSignal
  readonly abort: () => void
}): Promise<void> {
  const remaining = source.total - source.firstPartBytes
  const count = 1 + (remaining > 0 ? Math.ceil(remaining / source.restPartBytes) : 0)
  const window = orderedWindow(freeMemory(), source.restPartBytes)
  const ready = new Map<number, Buffer>()
  const waiting: Array<() => void> = []
  const wake = (): void => {
    for (const waiter of waiting.splice(0)) waiter()
  }
  let taken = 0
  let written = 0
  let failure: unknown
  const part = async (index: number): Promise<Buffer> => {
    if (index === 0) {
      const last = Math.min(source.firstPartBytes, source.total) - 1
      return await firstPart(source.url, source.headers, source.first, 0, last, source.total, source.signal, source.stallMillis)
    }
    const start = source.firstPartBytes + (index - 1) * source.restPartBytes
    const last = Math.min(start + source.restPartBytes, source.total) - 1
    return await bufferedPart(source.url, source.headers, start, last, source.total, source.signal, source.stallMillis)
  }
  const worker = async (): Promise<void> => {
    for (;;) {
      if (failure !== undefined) return
      // A part starts only when the parts already taken fit the window: the wait is for the writer, not the network.
      // The index is taken after the wait: taken before it, every waiter would hold the same index while the writer
      // stalls, and one part would be fetched many times (measured: one part 31 times).
      while (taken - written >= window) {
        if (failure !== undefined) return
        await new Promise<void>((resolve) => waiting.push(resolve))
      }
      if (failure !== undefined) return
      const index = taken
      if (index >= count) return
      taken = index + 1
      try {
        ready.set(index, await part(index))
      } catch (error) {
        failure ??= error
        source.abort()
        wake()
        return
      }
      wake()
    }
  }
  const workers = Array.from({ length: Math.min(window, count) }, worker)
  try {
    for (let index = 0; index < count; index++) {
      let bytes = ready.get(index)
      while (bytes === undefined) {
        if (failure !== undefined) throw failure
        await new Promise<void>((resolve) => waiting.push(resolve))
        bytes = ready.get(index)
      }
      ready.delete(index)
      // Counted as written before the sink has it: the parts behind it may download while this one is being written.
      written = index + 1
      wake()
      await source.write(bytes)
    }
  } catch (error) {
    failure ??= error
    source.abort()
    wake()
    await Promise.allSettled(workers)
    throw failure
  }
  await Promise.all(workers)
  if (failure !== undefined) throw failure
}

/** Part 0's bytes: the body the first request already opened, and the same span as a range if that body breaks. */
async function firstPart(
  url: string,
  headers: Readonly<Record<string, string>>,
  first: () => Promise<Buffer>,
  start: number,
  last: number,
  total: number,
  signal: AbortSignal,
  stallMillis: number,
): Promise<Buffer> {
  try {
    return await first()
  } catch (error) {
    if (signal.aborted) throw error
  }
  return await bufferedPart(url, headers, start, last, total, signal, stallMillis)
}

/** One part's bytes, whole, from `bytes=start-last`: retried from its start, never resumed. */
async function bufferedPart(
  url: string,
  headers: Readonly<Record<string, string>>,
  start: number,
  last: number,
  total: number,
  signal: AbortSignal,
  stallMillis: number,
): Promise<Buffer> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await bufferSpan(await openSpan(url, headers, start, last, total, signal, stallMillis), start, last, signal, stallMillis)
    } catch (error) {
      if (signal.aborted || error instanceof Refused || attempt >= ATTEMPTS) throw error
      await sleep(200 * attempt)
    }
  }
}

/** One plain GET for the 416 fallback (an empty object): streamed once, never resumed. */
async function orderedSingle(
  url: string,
  headers: Readonly<Record<string, string>>,
  write: (chunk: Buffer) => Promise<void>,
  signal: AbortSignal,
  stallMillis: number,
): Promise<void> {
  const response = await requestSoon(url, headers, signal, stallMillis)
  const status = response.statusCode ?? 0
  if (status < 200 || status >= 300) {
    cancelBody(response)
    throw new Error(`download failed: HTTP ${status}`)
  }
  const length = declaredLength(response)
  await pumpSpan(response, 0, length === undefined ? undefined : length - 1, signal, write, stallMillis)
}

/**
 * Runs `task` for each index in `0..count-1`, `limit` at a time. Waits for every task that started before it returns;
 * the first failure is the one thrown, no task starts after it, and `onFailure` runs once so the caller can stop the rest.
 */
async function pool(count: number, limit: number, task: (index: number) => Promise<void>, onFailure?: () => void): Promise<void> {
  let next = 0
  let failed = false
  let first: unknown
  const worker = async (): Promise<void> => {
    while (!failed && next < count) {
      const index = next++
      try {
        await task(index)
      } catch (error) {
        if (!failed) {
          failed = true
          first = error
          onFailure?.()
        }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, count) }, worker))
  if (failed) throw first
}

/** One HTTP exchange. A body is a string, a byte range of a file, or a slice of in-memory buffer chunks. */
type Body =
  | string
  | { readonly file: string; readonly start: number; readonly length: number }
  | { readonly chunks: ReadonlyArray<Buffer>; readonly length: number }

function sliceChunks(chunks: ReadonlyArray<Buffer>, start: number, length: number): ReadonlyArray<Buffer> {
  if (length <= 0) return []
  const end = start + length
  const out: Buffer[] = []
  let offset = 0
  for (const chunk of chunks) {
    const chunkEnd = offset + chunk.length
    if (chunkEnd > start && offset < end) {
      const from = Math.max(0, start - offset)
      const to = Math.min(chunk.length, end - offset)
      if (to > from) out.push(chunk.subarray(from, to))
    }
    offset = chunkEnd
    if (offset >= end) break
  }
  return out
}

function exchange(method: string, url: string, headers: Readonly<Record<string, string>>, body?: Body): Promise<{ readonly status: number; readonly text: string }> {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const transport = target.protocol === "https:" ? https : http
    const length = body === undefined ? 0 : typeof body === "string" ? Buffer.byteLength(body) : body.length
    // A kept-alive socket: parts share one pool instead of a handshake each.
    const agent = target.protocol === "https:" ? httpsUploadAgent : httpUploadAgent
    const request = transport.request(target, { method, headers: { ...headers, "content-length": String(length) }, agent }, (response) => {
      const chunks: Buffer[] = []
      response.on("data", (chunk: Buffer) => chunks.push(chunk))
      response.once("error", reject)
      response.once("end", () => resolve({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }))
    })
    request.once("error", reject)
    if (body === undefined || typeof body === "string") request.end(body)
    else if (body.length === 0) request.end()
    else if ("file" in body) {
      pipeline(createReadStream(body.file, { start: body.start, end: body.start + body.length - 1, highWaterMark: STREAM_HIGH_WATER_MARK }), request).catch(reject)
    } else {
      const payload = body.chunks.length === 1 ? body.chunks[0]! : Buffer.concat(body.chunks, body.length)
      request.end(payload)
    }
  })
}

/** Runs `attempt` until it succeeds, is refused (a 4xx other than 408/429), or has been tried ATTEMPTS times. Returns the successful reply. */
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
    const retriable = reply.status >= 500 || reply.status === 408 || reply.status === 429
    if (!retriable || tries >= ATTEMPTS) throw new Error(`${what} refused: HTTP ${reply.status}`)
    await sleep(500 * tries)
  }
}

/** The URL with one query parameter set. The upload URL's own `token` is kept as it is. */
function withQuery(url: string, name: string, value: string): string {
  const target = new URL(url)
  target.searchParams.set(name, value)
  return target.toString()
}

function sourceBody(source: UploadSource, start: number, length: number): Body {
  return source.kind === "file" ? { file: source.path, start, length } : { chunks: sliceChunks(source.chunks, start, length), length }
}

/**
 * Uploads a file or in-memory buffer chunks to a presigned `…/blob?token=…` URL. At most 64 MiB is one PUT;
 * larger sources are multipart: create, parts of PART_BYTES (16 at a time, each retried), then complete.
 */
export async function putSource(url: string, source: UploadSource, digest: Digest): Promise<void> {
  const sha = { "x-content-sha256": digest.sha256, "content-type": "application/octet-stream" }
  if (digest.bytes <= MULTIPART_THRESHOLD_BYTES) {
    await attempted("upload", () => exchange("PUT", url, sha, sourceBody(source, 0, digest.bytes)))
    return
  }
  const created = await attempted("multipart create", () => exchange("POST", withQuery(url, "create", ""), sha))
  const upload = parseField(created.text, "upload")
  const partUrl = (number: number): string => withQuery(withQuery(url, "part", String(number)), "upload", upload)
  const etags: string[] = []
  try {
    await pool(Math.ceil(digest.bytes / PART_BYTES), UPLOAD_PARALLEL, async (index) => {
      const start = index * PART_BYTES
      const length = Math.min(PART_BYTES, digest.bytes - start)
      const reply = await attempted(`part ${index + 1}`, () => exchange("PUT", partUrl(index + 1), {}, sourceBody(source, start, length)))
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

export async function putFile(url: string, file: string, digest: Digest): Promise<void> {
  await putSource(url, { kind: "file", path: file }, digest)
}

export async function putBufferChunks(url: string, chunks: ReadonlyArray<Buffer>, digest: Digest): Promise<void> {
  await putSource(url, { kind: "memory", chunks }, digest)
}

export const putBuffers = putBufferChunks

/** A string field of a JSON reply the server must have set. */
function parseField(text: string, name: string): string {
  const value = (JSON.parse(text) as Record<string, unknown>)[name]
  if (typeof value !== "string" || value === "") throw new Error(`upload reply has no ${name}`)
  return value
}

/** Digest of a whole file, read in streaming chunks. */
export async function digestFile(file: string): Promise<Digest> {
  const counter = new HashCount()
  // The counter's output needs a consumer, or the pipeline never finishes.
  await pipeline(createReadStream(file, { highWaterMark: STREAM_HIGH_WATER_MARK }), counter, new Writable({ write: (_chunk, _encoding, callback) => callback() }))
  return counter.digest()
}

/**
 * Extracts an artifact archive (made by `createArchive`) into `dest`, which must already exist and be
 * inside the workspace. Every entry is checked before anything is written:
 *  - its name is relative, with no empty, `.` or `..` segment and no NUL;
 *  - it lands inside `dest`: no absolute names, no `..` escape;
 *  - no existing component between `dest` and the entry is a symbolic link: nothing is written through a
 *    link, whether the link came from the checkout or from this archive. A link is replaced, not followed;
 *  - a symbolic link's target stays inside `dest`, and is relative;
 *  - only regular files, directories and symbolic links are restored: a hard link or a device is refused.
 * Existing files are overwritten (unlinked first, never followed); other files already in `dest` are kept.
 * The first refused entry ends the extraction with an error; entries before it stay written, all inside `dest`.
 */
export async function extractArtifact(options: { readonly file: string; readonly dest: string }): Promise<void> {
  const stream = decompressed(options.file)
  try {
    await forEachTarEntry(stream.bytes, (entry, body) => restoreArtifactEntry(entry, body, options.dest))
    // The archive's trailer is padding; draining it lets the decompressor finish, so its exit status can be read.
    for await (const chunk of stream.bytes) void chunk
    await stream.done
  } catch (error) {
    stream.close()
    throw error
  }
}

function refuseArtifact(reason: string): never {
  throw new Error(`artifact archive refused: ${reason}`)
}

const ARTIFACT_CHUNK = 1024 * 1024

async function restoreArtifactEntry(entry: TarEntry, body: TarBody, dest: string): Promise<void> {
  if (entry.type === "other") refuseArtifact(`entry ${JSON.stringify(entry.name)} has type ${JSON.stringify(entry.typeflag)}, which an artifact may not carry`)
  const name = entry.name.endsWith("/") ? entry.name.slice(0, -1) : entry.name
  if (name.includes("\0")) refuseArtifact("an entry name contains NUL")
  if (name.startsWith("/")) refuseArtifact(`entry ${JSON.stringify(entry.name)} is absolute`)
  const segments = name.split("/")
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    refuseArtifact(`entry ${JSON.stringify(entry.name)} has an empty, . or .. segment`)
  }
  const target = join(dest, ...segments)

  if (entry.type === "directory") {
    await ensureArtifactDirectory(dest, target)
    return
  }
  if (entry.type === "symlink") {
    if (entry.linkname === "" || entry.linkname.includes("\0") || entry.linkname.startsWith("/")) {
      refuseArtifact(`symbolic link ${JSON.stringify(entry.name)} has an absolute or empty target`)
    }
    const resolved = join(dirname(target), entry.linkname)
    if (resolved !== dest && !resolved.startsWith(dest + sep)) refuseArtifact(`symbolic link ${JSON.stringify(entry.name)} points outside its destination`)
    await ensureArtifactDirectory(dest, dirname(target))
    await replaceArtifactEntry(target, entry.name)
    await symlink(entry.linkname, target)
    return
  }
  // A regular file.
  await ensureArtifactDirectory(dest, dirname(target))
  await replaceArtifactEntry(target, entry.name)
  const handle = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, (entry.mode & 0o777) | 0o600)
  try {
    while (body.remaining > 0) {
      const chunk = await body.take(ARTIFACT_CHUNK)
      let offset = 0
      while (offset < chunk.length) {
        const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset)
        offset += bytesWritten
      }
    }
  } finally {
    await handle.close()
  }
}

/** Removes what is at `dest` so a new entry can take its place. A directory is refused; a file or a link is unlinked, never followed. */
async function replaceArtifactEntry(dest: string, name: string): Promise<void> {
  const existing = await lstatOrUndefined(dest)
  if (existing === undefined) return
  if (existing.isDirectory()) refuseArtifact(`entry ${JSON.stringify(name)} would replace a directory`)
  await unlink(dest)
}

/** Creates `dir` and its missing parents below `base`. Every component that exists must be a real directory. */
async function ensureArtifactDirectory(base: string, dir: string): Promise<void> {
  await mkdir(base, { recursive: true })
  let current = base
  for (const part of relative(base, dir).split(sep).filter((segment) => segment !== "")) {
    current = join(current, part)
    const info = await lstatOrUndefined(current)
    if (info === undefined) {
      await mkdir(current)
    } else if (info.isSymbolicLink()) {
      refuseArtifact(`${relative(base, current)} is a symbolic link; nothing is written through it`)
    } else if (!info.isDirectory()) {
      refuseArtifact(`${relative(base, current)} is not a directory`)
    }
  }
}

async function lstatOrUndefined(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }
}
