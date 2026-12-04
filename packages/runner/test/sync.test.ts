import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { Spool } from "../src/spool.ts"
import { Syncer } from "../src/sync.ts"

// Failures this file is written to catch, in order of harm:
// 1. A wake that lands while a `/sync` request is in flight is lost: the JobEnded report waits for the
//    next tick instead of being sent right after the reply, delaying the run's final publish.
// 2. A wake during backoff triggers a request at once: the runner hot-loops against a failing server.

interface Seen {
  readonly seq: number
  readonly events: number
}

const ended = { _tag: "JobEnded", report: { status: "success", reason: "" } }
const ok = (acked: number): Response =>
  new Response(JSON.stringify({ acked, leaseMillis: 60_000, uploads: {}, cancel: false }), { status: 200 })

function stubFetch(handler: (body: { seq: number; events: unknown[] }) => Response | Promise<Response>, seen: Seen[]): () => void {
  const before = globalThis.fetch
  globalThis.fetch = (async (_url: unknown, init: unknown): Promise<Response> => {
    const raw = (init as { body: Uint8Array }).body
    const parsed = JSON.parse(Buffer.from(raw).toString("utf8")) as { seq: number; events: unknown[] }
    seen.push({ seq: parsed.seq, events: parsed.events.length })
    return handler(parsed)
  }) as typeof fetch
  return () => {
    globalThis.fetch = before
  }
}

async function waitUntil(predicate: () => boolean, timeoutMillis = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMillis
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitUntil: timed out")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe("syncer wake", () => {
  let restore: (() => void) | undefined
  let spool: Spool | undefined
  let syncer: Syncer | undefined

  afterEach(async () => {
    if (syncer !== undefined) await syncer.stop()
    syncer = undefined
    if (spool !== undefined) await spool.close()
    spool = undefined
    restore?.()
    restore = undefined
  })

  it("a wake during a request sends again right after the reply, and drain resolves on the ack", { timeout: 30_000 }, async () => {
    spool = await Spool.open(join(mkdtempSync(join(tmpdir(), "cf-ci-sync-")), "events.jsonl"), () => undefined)
    await spool.append(ended)
    await spool.waitFlushed()
    const seen: Seen[] = []
    let release!: (value: Response) => void
    const gate = new Promise<Response>((resolve) => {
      release = resolve
    })
    let gated = true
    restore = stubFetch((parsed) => (gated ? gate : Promise.resolve(ok(parsed.seq + parsed.events.length))), seen)
    syncer = new Syncer({
      url: "http://127.0.0.1/sync-test",
      spool,
      lease: "lease",
      leaseMillis: 3_600_000,
      restartable: false,
      onCancel: () => undefined,
      onLeaseLost: () => undefined,
    })
    syncer.start()
    await waitUntil(() => seen.length >= 1)
    const drained = syncer.drain()
    syncer.wake()
    gated = false
    const repliedAt = Date.now()
    release(ok(1))
    await drained
    await waitUntil(() => seen.length >= 2)
    // The second send follows the reply at once: without the wake flag it would wait out the tick.
    expect(Date.now() - repliedAt).toBeLessThan(250)
    expect(seen[1]).toMatchObject({ seq: 1, events: 0 })
  })

  it("wakes during backoff cause no hot loop, and the report is still sent after recovery", { timeout: 60_000 }, async () => {
    spool = await Spool.open(join(mkdtempSync(join(tmpdir(), "cf-ci-sync-")), "events.jsonl"), () => undefined)
    await spool.append(ended)
    await spool.waitFlushed()
    const seen: Seen[] = []
    let failing = true
    restore = stubFetch((parsed) =>
      Promise.resolve(failing ? new Response("down", { status: 500 }) : ok(parsed.seq + parsed.events.length)),
    seen)
    syncer = new Syncer({
      url: "http://127.0.0.1/sync-test",
      spool,
      lease: "lease",
      leaseMillis: 3_600_000,
      restartable: false,
      onCancel: () => undefined,
      onLeaseLost: () => undefined,
    })
    syncer.start()
    await waitUntil(() => seen.length >= 1)
    const start = Date.now()
    while (Date.now() - start < 1_000) {
      syncer.wake()
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    // Backoff spaces the retries (500 ms, then 1 s): forty wakes buy no extra requests.
    expect(seen.length).toBeLessThanOrEqual(4)
    expect(seen.length).toBeGreaterThanOrEqual(2)
    failing = false
    await syncer.drain()
    expect(seen.some((s) => s.seq === 0 && s.events === 1)).toBe(true)
  })

  it("an upload that takes a while does not make the runner send without a pause", { timeout: 30_000 }, async () => {
    spool = await Spool.open(join(mkdtempSync(join(tmpdir(), "cf-ci-sync-")), "events.jsonl"), () => undefined)
    const seen: Seen[] = []
    restore = stubFetch((body) => {
      const reply = { acked: body.seq + body.events.length, leaseMillis: 60_000, uploads: { "cache/x": "http://put.invalid" }, cancel: false }
      return new Response(JSON.stringify(reply), { status: 200 })
    }, seen)
    syncer = new Syncer({ url: "http://cf-ci.invalid", spool, lease: "l", leaseMillis: 60_000, restartable: true, onCancel: () => undefined, onLeaseLost: () => undefined })
    syncer.start()
    await syncer.upload("cache", "x", "0".repeat(64), 1, () => new Promise((resolve) => setTimeout(resolve, 1_500)))
    expect(seen.length).toBeLessThanOrEqual(8)
  })

  it("upload wakes immediately and forwards delta metadata in presign", { timeout: 10_000 }, async () => {
    spool = await Spool.open(join(mkdtempSync(join(tmpdir(), "cf-ci-sync-")), "events.jsonl"), () => undefined)
    const seen: Seen[] = []
    let capturedPresign: unknown[] = []
    const before = globalThis.fetch
    globalThis.fetch = (async (_url: unknown, init: unknown): Promise<Response> => {
      const raw = (init as { body: Uint8Array }).body
      const parsed = JSON.parse(Buffer.from(raw).toString("utf8")) as { seq: number; events: unknown[]; presign: unknown[] }
      seen.push({ seq: parsed.seq, events: parsed.events.length })
      if (parsed.presign.length > 0) capturedPresign = parsed.presign
      return new Response(
        JSON.stringify({ acked: parsed.seq + parsed.events.length, leaseMillis: 60_000, uploads: { "cache/c": "http://put.invalid" }, cancel: false }),
        { status: 200 },
      )
    }) as typeof fetch
    restore = () => {
      globalThis.fetch = before
    }
    syncer = new Syncer({ url: "http://cf-ci.invalid", spool, lease: "l", leaseMillis: 60_000, restartable: false, onCancel: () => undefined, onLeaseLost: () => undefined })
    syncer.start()
    const startedAt = Date.now()
    await syncer.upload("cache", "c", "a".repeat(64), 42, async () => undefined, {
      baseSha256: "b".repeat(64),
      chainDepth: 2,
      deleted: ["w/node_modules/.cache/old.txt"],
    })
    expect(Date.now() - startedAt).toBeLessThan(200)
    expect(capturedPresign).toEqual([
      {
        kind: "cache",
        name: "c",
        sha256: "a".repeat(64),
        bytes: 42,
        baseSha256: "b".repeat(64),
        chainDepth: 2,
        deleted: ["w/node_modules/.cache/old.txt"],
      },
    ])
  })

  it("SyncReply.release wakes waitForRelease and onRelease immediately", { timeout: 10_000 }, async () => {
    spool = await Spool.open(join(mkdtempSync(join(tmpdir(), "cf-ci-sync-")), "events.jsonl"), () => undefined)
    const seen: Seen[] = []
    let releaseReply = false
    const before = globalThis.fetch
    globalThis.fetch = (async (_url: unknown, init: unknown): Promise<Response> => {
      const raw = (init as { body: Uint8Array }).body
      const parsed = JSON.parse(Buffer.from(raw).toString("utf8")) as { seq: number; events: unknown[] }
      seen.push({ seq: parsed.seq, events: parsed.events.length })
      return new Response(
        JSON.stringify({ acked: parsed.seq + parsed.events.length, leaseMillis: 60_000, uploads: {}, cancel: false, ...(releaseReply ? { release: true } : {}) }),
        { status: 200 },
      )
    }) as typeof fetch
    restore = () => {
      globalThis.fetch = before
    }
    syncer = new Syncer({ url: "http://cf-ci.invalid", spool, lease: "l", leaseMillis: 60_000, restartable: false, onCancel: () => undefined, onLeaseLost: () => undefined })
    syncer.start()
    let callbackFired = false
    syncer.onRelease(() => {
      callbackFired = true
    })
    expect(syncer.isReleased()).toBe(false)
    releaseReply = true
    syncer.wake()
    expect(await syncer.waitForRelease(2_000)).toBe(true)
    expect(syncer.isReleased()).toBe(true)
    expect(callbackFired).toBe(true)
  })
})
