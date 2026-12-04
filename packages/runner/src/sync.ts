import * as Schema from "effect/Schema"
import { SyncReply, type BatchReply } from "@cf-ci/plan"
import { endpoint } from "./wire.ts"
import type { Batch, Spool } from "./spool.ts"

/** Most event bytes in one `/sync` request. */
export const BATCH_BYTES = 256 * 1024
/** Wait between sends when the backlog is smaller than a batch. */
export const TICK_MILLIS = 250
/** A stalled `/sync` call is abandoned after this long; the next call resends the same events. */
const REQUEST_TIMEOUT_MILLIS = 30_000
/** How long an upload may wait for the control plane to answer its presign request. */
const URL_WAIT_MILLIS = 10 * 60_000
const MAX_BACKOFF_MILLIS = 2_000

export type PresignKind = "cache" | "artifact" | "workspace" | "disk"
export interface PresignDelta {
  readonly baseSha256?: string | undefined
  readonly chainDepth?: number | undefined
  readonly deleted?: ReadonlyArray<string> | undefined
}

export interface PresignEntry {
  readonly kind: PresignKind
  readonly name: string
  readonly sha256: string
  readonly bytes: number
  readonly baseSha256?: string | undefined
  readonly chainDepth?: number | undefined
  readonly deleted?: ReadonlyArray<string> | undefined
}

export interface SyncerOptions {
  readonly url: string
  readonly spool: Spool
  readonly lease: string
  readonly leaseMillis: number
  readonly restartable: boolean
  readonly onCancel: () => void
  readonly onLeaseLost: () => void
}

/** Key of an upload in `SyncReply.uploads`: `${kind}/${name}`. */
export const presignKey = (kind: PresignKind, name: string): string => `${kind}/${name}`

/**
 * Ships the spool to `/sync`. Every request starts at the last acknowledged event, so a lost reply
 * resends the same bytes and the server deduplicates by seq. Heartbeats renew the lease.
 */
export class Syncer {
  readonly #options: SyncerOptions
  #leaseMillis: number
  #cursorSeq = 0
  #cursorPosition = 0
  #lastOk = Date.now()
  #nextTry = 0
  #backoff = TICK_MILLIS
  #stopped = false
  #loop: Promise<void> = Promise.resolve()
  #woke = false
  #sleepers: Array<() => void> = []
  #drainWaiters: Array<() => void> = []
  #peakRss = 0
  readonly #presign = new Map<string, PresignEntry>()
  readonly #urls = new Map<string, string>()
  readonly #urlWaiters = new Map<string, Array<(url: string) => void>>()
  #batchAsk: string | undefined
  #batchWaiters: Array<(reply: BatchReply) => void> = []
  readonly #baseWaiters: Array<(saved: boolean) => void> = []
  #baseSaved: boolean | undefined
  readonly #workspaceWaiters: Array<(saved: boolean) => void> = []
  #workspaceSaved: boolean | undefined
  #released = false
  readonly #releaseWaiters: Array<() => void> = []
  readonly #releaseListeners = new Set<() => void>()

  constructor(options: SyncerOptions) {
    this.#options = options
    this.#leaseMillis = options.leaseMillis
  }

  get peakRssBytes(): number {
    return this.#peakRss
  }

  /** The lease token, for the checkout's git header only. It is never placed in a step environment. */
  get leaseToken(): string {
    return this.#options.lease
  }

  start(): void {
    this.#loop = this.#run()
  }

  async stop(): Promise<void> {
    this.#stopped = true
    this.wake()
    await this.#loop
  }

  /**
   * Ends the tick sleep at once. A wake that lands while a request is in flight sets a flag, so the
   * next loop turn sends again right after the reply; it never resolves into a request of its own
   * before the backoff deadline, so a failing server sees no hot loop.
   */
  wake(): void {
    this.#woke = true
    for (const wake of this.#sleepers.splice(0)) wake()
  }

  /** Resolves when every appended event is acknowledged and no upload is outstanding. */
  async drain(): Promise<void> {
    for (;;) {
      if (this.#isDrained()) return
      await new Promise<void>((resolve) => this.#drainWaiters.push(resolve))
    }
  }

  /**
   * Uploads a file under a presigned URL. The URL arrives in a `/sync` reply after the presign entry is sent,
   * so this waits for that reply. The entry stays outstanding (and is resent) until the PUT succeeds.
   */
  async upload(
    kind: PresignKind,
    name: string,
    sha256: string,
    bytes: number,
    put: (url: string) => Promise<void>,
    delta?: PresignDelta,
  ): Promise<void> {
    const key = presignKey(kind, name)
    this.#presign.set(key, {
      kind,
      name,
      sha256,
      bytes,
      ...(delta?.baseSha256 !== undefined ? { baseSha256: delta.baseSha256 } : {}),
      ...(delta?.chainDepth !== undefined ? { chainDepth: delta.chainDepth } : {}),
      ...(delta?.deleted !== undefined ? { deleted: delta.deleted } : {}),
    })
    this.wake()
    // Whatever the outcome, the entry leaves the outstanding set: otherwise drain() would wait forever.
    try {
      await put(await this.#waitForUrl(key))
    } finally {
      this.#presign.delete(key)
      this.#urls.delete(key)
      this.#checkDrain()
    }
  }

  /**
   * Asks for the next batch of a dynamic split, over `/sync`: the ask is resent with the same request id until it is
   * answered, and the reply for that id is always the same batch, so nothing is taken twice by a lost reply.
   */
  nextBatch(request: string, signal: AbortSignal): Promise<BatchReply> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(new Error("batch ask aborted"))
      const stop = (): void => {
        this.#batchAsk = undefined
        const index = this.#batchWaiters.indexOf(settle)
        if (index >= 0) this.#batchWaiters.splice(index, 1)
        reject(new Error("batch ask aborted"))
      }
      const settle = (reply: BatchReply): void => {
        signal.removeEventListener("abort", stop)
        resolve(reply)
      }
      this.#batchAsk = request
      signal.addEventListener("abort", stop, { once: true })
      this.#batchWaiters.push(settle)
      this.wake()
    })
  }

  /** Resolves with the base-saved verdict, or false if none arrives in time. */
  waitBaseSaved(timeoutMillis: number): Promise<boolean> {
    if (this.#baseSaved !== undefined) return Promise.resolve(this.#baseSaved)
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMillis)
      this.#baseWaiters.push((saved) => {
        clearTimeout(timer)
        resolve(saved)
      })
    })
  }

  /** Resolves with the workspace-saved verdict, or false if none arrives in time. */
  waitWorkspaceSaved(timeoutMillis: number): Promise<boolean> {
    if (this.#workspaceSaved !== undefined) return Promise.resolve(this.#workspaceSaved)
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMillis)
      this.#workspaceWaiters.push((saved) => {
        clearTimeout(timer)
        resolve(saved)
      })
    })
  }

  /** Whether the control plane has released a held failed job. */
  isReleased(): boolean {
    return this.#released
  }

  /** Registers a callback that runs when `SyncReply.release` arrives (or immediately if already released). Returns an unsubscribe function. */
  onRelease(cb: () => void): () => void {
    if (this.#released) {
      cb()
      return () => undefined
    }
    this.#releaseListeners.add(cb)
    return () => {
      this.#releaseListeners.delete(cb)
    }
  }

  /** Resolves true when `SyncReply.release` arrives, or false if `timeoutMillis` elapses first. */
  waitForRelease(timeoutMillis?: number): Promise<boolean> {
    if (this.#released) return Promise.resolve(true)
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const done = (): void => {
        if (timer !== undefined) clearTimeout(timer)
        resolve(true)
      }
      if (timeoutMillis !== undefined) {
        timer = setTimeout(() => {
          const index = this.#releaseWaiters.indexOf(done)
          if (index >= 0) this.#releaseWaiters.splice(index, 1)
          resolve(false)
        }, timeoutMillis)
      }
      this.#releaseWaiters.push(done)
    })
  }

  #waitForUrl(key: string): Promise<string> {
    const known = this.#urls.get(key)
    if (known !== undefined) return Promise.resolve(known)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no upload URL for ${key} after ${URL_WAIT_MILLIS} ms`)), URL_WAIT_MILLIS)
      const waiters = this.#urlWaiters.get(key) ?? []
      waiters.push((url) => {
        clearTimeout(timer)
        resolve(url)
      })
      this.#urlWaiters.set(key, waiters)
    })
  }

  async #run(): Promise<void> {
    while (!this.#stopped) {
      const now = Date.now()
      const spool = this.#options.spool
      const pending = spool.flushedEvents > this.#cursorSeq || this.#presign.size > 0 || this.#batchAsk !== undefined
      const heartbeatDue = now - this.#lastOk >= this.#leaseMillis / 3
      const woke = this.#woke
      this.#woke = false
      if (now >= this.#nextTry && (pending || heartbeatDue || woke)) {
        await this.#once()
        this.#checkDrain()
        // Only a wake skips the tick. An upload keeps `pending` true for as long as it lasts.
        if (this.#woke) continue
      }
      const backlog = spool.flushedBytes - this.#cursorPosition
      const wait = this.#nextTry - Date.now()
      await this.#sleep(wait > 0 ? wait : backlog >= BATCH_BYTES ? 0 : TICK_MILLIS)
    }
  }

  #sleep(millis: number): Promise<void> {
    if (millis <= 0) return Promise.resolve()
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        const index = this.#sleepers.indexOf(done)
        if (index >= 0) this.#sleepers.splice(index, 1)
        resolve()
      }, millis)
      const done = (): void => {
        clearTimeout(timer)
        resolve()
      }
      this.#sleepers.push(done)
    })
  }

  #isDrained(): boolean {
    return this.#cursorSeq >= this.#options.spool.appended && this.#presign.size === 0
  }

  #checkDrain(): void {
    if (!this.#isDrained()) return
    for (const wake of this.#drainWaiters.splice(0)) wake()
  }

  async #once(): Promise<void> {
    const { spool } = this.#options
    const batch = await spool.readBatch(this.#cursorPosition, BATCH_BYTES)
    const asked = this.#batchAsk
    const body = encodeSync(this.#cursorSeq, batch, [...this.#presign.values()], asked)
    this.#peakRss = Math.max(this.#peakRss, process.memoryUsage.rss())
    let response: Response
    try {
      response = await fetch(endpoint(this.#options.url, "sync"), {
        method: "POST",
        headers: { authorization: `Bearer ${this.#options.lease}`, "content-type": "application/json" },
        body: new Uint8Array(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MILLIS),
      })
    } catch {
      this.#fail()
      return
    }
    if (response.status === 410) {
      if (this.#options.restartable) this.#options.onLeaseLost()
      this.#fail()
      return
    }
    if (!response.ok) {
      this.#fail()
      return
    }
    let reply: typeof SyncReply.Type
    try {
      reply = Schema.decodeUnknownSync(SyncReply)(await response.json())
    } catch {
      this.#fail()
      return
    }
    this.#apply(reply, batch)
    this.#lastOk = Date.now()
    this.#backoff = TICK_MILLIS
    this.#nextTry = 0
  }

  #apply(reply: typeof SyncReply.Type, batch: Batch): void {
    if (reply.leaseMillis > 0) this.#leaseMillis = reply.leaseMillis
    const acknowledged = Math.min(Math.max(0, reply.acked - this.#cursorSeq), batch.count)
    if (acknowledged > 0) {
      this.#cursorPosition += batch.ends[acknowledged - 1] ?? 0
      this.#cursorSeq += acknowledged
    }
    for (const [key, url] of Object.entries(reply.uploads)) {
      if (!this.#presign.has(key) || this.#urls.has(key)) continue
      this.#urls.set(key, url)
      const waiters = this.#urlWaiters.get(key) ?? []
      this.#urlWaiters.delete(key)
      for (const wake of waiters) wake(url)
    }
    if (reply.cancel) this.#options.onCancel()
    if (reply.batch !== undefined) {
      this.#batchAsk = undefined
      for (const wake of this.#batchWaiters.splice(0)) wake(reply.batch)
    }
    if (reply.baseSaved !== undefined) {
      this.#baseSaved = reply.baseSaved
      for (const wake of this.#baseWaiters.splice(0)) wake(reply.baseSaved)
    }
    if (reply.workspaceSaved !== undefined) {
      this.#workspaceSaved = reply.workspaceSaved
      for (const wake of this.#workspaceWaiters.splice(0)) wake(reply.workspaceSaved)
    }
    if (reply.release === true && !this.#released) {
      this.#released = true
      for (const wake of this.#releaseWaiters.splice(0)) wake()
      for (const listener of [...this.#releaseListeners]) listener()
      this.#releaseListeners.clear()
    }
  }

  #fail(): void {
    this.#backoff = Math.min(this.#backoff * 2, MAX_BACKOFF_MILLIS)
    this.#nextTry = Date.now() + this.#backoff
  }
}

const COMMA = Buffer.from(",")

/** `{"seq":…,"events":[…],"presign":[…],"batch":{…}}`, built from the spooled lines without re-encoding them. */
function encodeSync(seq: number, batch: Batch, presign: ReadonlyArray<PresignEntry>, request: string | undefined): Buffer {
  const parts: Buffer[] = [Buffer.from(`{"seq":${seq},"events":[`)]
  let start = 0
  for (let index = 0; index < batch.count; index++) {
    const end = batch.ends[index] ?? start
    if (index > 0) parts.push(COMMA)
    parts.push(batch.data.subarray(start, end - 1))
    start = end
  }
  parts.push(Buffer.from(`],"presign":${JSON.stringify(presign)}${request === undefined ? "" : `,"batch":${JSON.stringify({ request })}`}}`))
  return Buffer.concat(parts)
}
