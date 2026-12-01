import { afterEach, describe, expect, it } from "vitest"
import { Plane } from "./support/plane.ts"
import { CLAIM_TOKEN, claim, job, shell, startRunner, streamText, waitUntil, sandboxDir } from "./support/harness.ts"

const planes: Plane[] = []

async function planeWith(steps: ReadonlyArray<Record<string, unknown>>): Promise<Plane> {
  const plane = new Plane(CLAIM_TOKEN, claim({ job: job(steps) }))
  planes.push(plane)
  await plane.listen()
  return plane
}

afterEach(async () => {
  for (const plane of planes.splice(0)) await plane.close()
})

describe("runner protocol", () => {
  it("a lost reply resends from the acknowledged cursor: every line once, in order", { timeout: 60_000 }, async () => {
    const plane = await planeWith([shell("lines", 'for i in $(seq 1 400); do echo "line $i"; done')])
    plane.dropReplies = 3

    const run = startRunner(plane, { CF_CI_WORKDIR: sandboxDir(), CF_CI_SPOOL: sandboxDir() })
    const result = await run.exit

    expect(result.code).toBe(0)
    expect(plane.dropReplies).toBe(0)
    const expected = Array.from({ length: 400 }, (_, i) => `line ${i + 1}\n`).join("")
    expect(streamText(plane.events, "lines", "stdout")).toBe(expected)
  })

  it("a server that is down for 5 s mid-job loses nothing", { timeout: 60_000 }, async () => {
    const plane = await planeWith([shell("ticks", 'for i in $(seq 1 6); do echo "tick $i"; sleep 1; done')])

    const run = startRunner(plane, { CF_CI_WORKDIR: sandboxDir(), CF_CI_SPOOL: sandboxDir() })
    await waitUntil(() => plane.syncRequests > 0)
    await plane.outage(5_000)
    const result = await run.exit

    expect(result.code).toBe(0)
    const expected = Array.from({ length: 6 }, (_, i) => `tick ${i + 1}\n`).join("")
    expect(streamText(plane.events, "ticks", "stdout")).toBe(expected)
  })

  it("a lost lease ends a restartable job with exit 10, and a Once job keeps going", { timeout: 60_000 }, async () => {
    const restartable = await planeWith([shell("hold", "sleep 30")])
    restartable.leaseLost = true
    const lost = startRunner(restartable, { CF_CI_WORKDIR: sandboxDir(), CF_CI_SPOOL: sandboxDir() })
    expect((await lost.exit).code).toBe(10)

    const once = new Plane(CLAIM_TOKEN, claim({ job: job([shell("finish", "echo finished")], { effect: { _tag: "Once", lock: { _tag: "Literal", value: "lock" }, requires: [] } }) }))
    planes.push(once)
    await once.listen()
    once.leaseLost = true
    const run = startRunner(once, { CF_CI_WORKDIR: sandboxDir(), CF_CI_SPOOL: sandboxDir() })
    await waitUntil(() => once.syncRequests >= 2)
    once.leaseLost = false
    expect((await run.exit).code).toBe(0)
    expect(streamText(once.events, "finish", "stdout")).toBe("finished\n")
  })

  it("a second claimer of the same attempt exits 9", { timeout: 60_000 }, async () => {
    const plane = await planeWith([shell("hold", "sleep 3")])

    const first = startRunner(plane, { CF_CI_WORKDIR: sandboxDir(), CF_CI_SPOOL: sandboxDir() })
    await waitUntil(() => plane.claimed)
    const second = startRunner(plane, { CF_CI_WORKDIR: sandboxDir(), CF_CI_SPOOL: sandboxDir() })

    expect((await second.exit).code).toBe(9)
    expect((await first.exit).code).toBe(0)
  })
})
