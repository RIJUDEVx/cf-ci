import * as Schema from "effect/Schema"
import { SyncReply } from "@cf-ci/plan"
import { endpoint, sleep } from "./wire.ts"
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

export type PresignKind = "cache" | "artifact" | "workspace"
export interface PresignEntry {
  readonly kind: PresignKind
  readonly name: string
  readonly sha256: string
  readonly bytes: number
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
  #peakRss = 0
  readonly #presign = new Map<string, PresignEntry>()
  readonly #urls = new Map<string, string>()
  readonly #urlWaiters = new Map<string, Array<(url: string) => void>>()
  readonly #baseWaiters: Array<(saved: boolean) => void> = []
  #baseSaved: boolean | undefined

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
    await this.#loop
  }

  /** Resolves when every appended event is acknowledged and no upload is outstanding. */
  async drain(): Promise<void> {
    for (;;) {
      const spool = this.#options.spool
      if (this.#cursorSeq >= spool.appended && this.#presign.size === 0) return
      await sleep(50)
    }
  }

  /**
   * Uploads a file under a presigned URL. The URL arrives in a `/sync` reply after the presign entry is sent,
   * so this waits for that reply. The entry stays outstanding (and is resent) until the PUT succeeds.
   */
  async upload(kind: PresignKind, name: string, sha256: string, bytes: number, put: (url: string) => Promise<void>): Promise<void> {
    const key = presignKey(kind, name)
    this.#presign.set(key, { kind, name, sha256, bytes })
    // Whatever the outcome, the entry leaves the outstanding set: otherwise drain() would wait forever.
    try {
      await put(await this.#waitForUrl(key))
    } finally {
      this.#presign.delete(key)
      this.#urls.delete(key)
    }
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
      const pending = spool.flushedEvents > this.#cursorSeq || this.#presign.size > 0
      const heartbeatDue = now - this.#lastOk >= this.#leaseMillis / 3
      if (now >= this.#nextTry && (pending || heartbeatDue)) await this.#once()
      const backlog = spool.flushedBytes - this.#cursorPosition
      await sleep(backlog >= BATCH_BYTES ? 0 : TICK_MILLIS)
    }
  }

  async #once(): Promise<void> {
    const { spool } = this.#options
    const batch = await spool.readBatch(this.#cursorPosition, BATCH_BYTES)
    const body = encodeSync(this.#cursorSeq, batch, [...this.#presign.values()])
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
    if (reply.baseSaved !== undefined) {
      this.#baseSaved = reply.baseSaved
      for (const wake of this.#baseWaiters.splice(0)) wake(reply.baseSaved)
    }
  }

  #fail(): void {
    this.#backoff = Math.min(this.#backoff * 2, MAX_BACKOFF_MILLIS)
    this.#nextTry = Date.now() + this.#backoff
  }
}

const COMMA = Buffer.from(",")

/** `{"seq":…,"events":[…],"presign":[…]}`, built from the spooled lines without re-encoding them. */
function encodeSync(seq: number, batch: Batch, presign: ReadonlyArray<PresignEntry>): Buffer {
  const parts: Buffer[] = [Buffer.from(`{"seq":${seq},"events":[`)]
  let start = 0
  for (let index = 0; index < batch.count; index++) {
    const end = batch.ends[index] ?? start
    if (index > 0) parts.push(COMMA)
    parts.push(batch.data.subarray(start, end - 1))
    start = end
  }
  parts.push(Buffer.from(`],"presign":${JSON.stringify(presign)}}`))
  return Buffer.concat(parts)
}
