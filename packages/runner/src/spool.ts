import { open, type FileHandle } from "node:fs/promises"

/** Events not yet written to disk may use at most this much memory; appends wait above it. */
export const SPOOL_MEMORY_BYTES = 8 * 1024 * 1024

export interface Batch {
  /** Number of whole events in `data`. */
  readonly count: number
  /** End offset of each event within `data` (each includes its newline). */
  readonly ends: ReadonlyArray<number>
  /** The raw bytes of the events, each line ending in "\n". */
  readonly data: Buffer
}

/**
 * Append-only event log on disk. The line index is the event's `seq`, so a resend from an acknowledged
 * cursor is byte-identical and the server deduplicates by seq. Memory holds only the unwritten tail.
 */
export class Spool {
  readonly #file: FileHandle
  readonly #onFailure: (error: Error) => void
  #pending: Buffer[] = []
  #pendingBytes = 0
  #pendingLines = 0
  #writing = false
  #writeFailure: Error | undefined
  #roomWaiters: Array<() => void> = []
  #flushWaiters: Array<() => void> = []
  #appended = 0
  #flushedBytes = 0
  #flushedEvents = 0
  #peakPendingBytes = 0

  private constructor(file: FileHandle, onFailure: (error: Error) => void) {
    this.#file = file
    this.#onFailure = onFailure
  }

  static async open(path: string, onFailure: (error: Error) => void): Promise<Spool> {
    return new Spool(await open(path, "w+"), onFailure)
  }

  /** Events accepted so far; the next event gets this index. */
  get appended(): number {
    return this.#appended
  }
  /** Events whose bytes are on disk and may be read back. */
  get flushedEvents(): number {
    return this.#flushedEvents
  }
  get flushedBytes(): number {
    return this.#flushedBytes
  }
  get peakPendingBytes(): number {
    return this.#peakPendingBytes
  }

  async append(event: unknown): Promise<void> {
    while (this.#pendingBytes >= SPOOL_MEMORY_BYTES && !this.#writeFailure) {
      await new Promise<void>((resolve) => this.#roomWaiters.push(resolve))
    }
    if (this.#writeFailure) throw this.#writeFailure
    const line = Buffer.from(`${JSON.stringify(event)}\n`)
    this.#pending.push(line)
    this.#pendingBytes += line.length
    this.#pendingLines += 1
    this.#appended += 1
    this.#peakPendingBytes = Math.max(this.#peakPendingBytes, this.#pendingBytes)
    if (!this.#writing) void this.#writeLoop()
  }

  /**
   * Resolves once `flushedEvents` reaches `target` (default: every event appended so far). A JobEnded
   * append waits for this before it wakes the Syncer, so the wake finds the verdict on disk.
   */
  async waitFlushed(target?: number): Promise<void> {
    const want = target ?? this.#appended
    while (this.#flushedEvents < want) {
      if (this.#writeFailure !== undefined) throw this.#writeFailure
      await new Promise<void>((resolve) => this.#flushWaiters.push(resolve))
    }
  }

  /**
   * Reads whole events starting at byte `position`, at most about `maxBytes` (one event may exceed it).
   * Only flushed bytes are read.
   */
  async readBatch(position: number, maxBytes: number): Promise<Batch> {
    const available = this.#flushedBytes - position
    if (available <= 0) return { count: 0, ends: [], data: Buffer.alloc(0) }
    let want = Math.min(available, maxBytes)
    let buffer = await this.#read(position, want)
    while (buffer.indexOf(10) === -1 && want < available) {
      want = Math.min(available, want * 2)
      buffer = await this.#read(position, want)
    }
    const ends: number[] = []
    let start = 0
    while (start < buffer.length) {
      const newline = buffer.indexOf(10, start)
      if (newline === -1) break
      const end = newline + 1
      if (end > maxBytes && ends.length > 0) break
      ends.push(end)
      start = end
    }
    const used = ends[ends.length - 1] ?? 0
    return { count: ends.length, ends, data: buffer.subarray(0, used) }
  }

  async close(): Promise<void> {
    await this.#file.close()
  }

  async #read(position: number, length: number): Promise<Buffer> {
    const buffer = Buffer.alloc(length)
    let filled = 0
    while (filled < length) {
      const { bytesRead } = await this.#file.read(buffer, filled, length - filled, position + filled)
      if (bytesRead === 0) break
      filled += bytesRead
    }
    return filled === length ? buffer : buffer.subarray(0, filled)
  }

  async #writeLoop(): Promise<void> {
    this.#writing = true
    try {
      while (this.#pending.length > 0) {
        let rest = this.#pending
        const lines = this.#pendingLines
        this.#pending = []
        this.#pendingBytes = 0
        this.#pendingLines = 0
        this.#wake(this.#roomWaiters)
        let position = this.#flushedBytes
        while (rest.length > 0) {
          const { bytesWritten } = await this.#file.writev(rest, position)
          position += bytesWritten
          rest = dropWritten(rest, bytesWritten)
        }
        this.#flushedBytes = position
        this.#flushedEvents += lines
        this.#wake(this.#flushWaiters)
      }
    } catch (error) {
      this.#writeFailure = error instanceof Error ? error : new Error(String(error))
      this.#wake(this.#roomWaiters)
      this.#wake(this.#flushWaiters)
      this.#onFailure(this.#writeFailure)
    } finally {
      this.#writing = false
    }
  }

  #wake(waiters: Array<() => void>): void {
    const pending = waiters.splice(0)
    for (const resolve of pending) resolve()
  }
}

/** Removes the first `written` bytes from a list of buffers. */
function dropWritten(buffers: Buffer[], written: number): Buffer[] {
  let remaining = written
  let index = 0
  while (index < buffers.length) {
    const buffer = buffers[index]
    if (buffer === undefined || remaining < buffer.length) break
    remaining -= buffer.length
    index += 1
  }
  const rest = buffers.slice(index)
  const head = rest[0]
  if (head !== undefined && remaining > 0) rest[0] = head.subarray(remaining)
  return rest
}
