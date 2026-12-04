/** The Hub's machine queue in @cf-ci/server.
 *
 *  Each test names a silent, destructive defect it guards:
 *  - a newer job offered before an older one (the two-minute wait loses to the just-arrived job);
 *  - a large job that waited past the reserve time losing the next slot to a stream of small ones;
 *  - a repeated registration (a lost reply) resetting a job's place or making a second entry;
 *  - one run's registration replacing another's for the same job and matrix key;
 *  - a cancelled run's waiters staying in the queue, so a cancelled job is offered a machine.
 */

import { describe, expect, it, vi } from "vitest"

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }))

import type { InstanceKey } from "@cf-ci/plan"
import { decideWaitGone, decideWaitRegister, waitOffers, waitOrder, WAIT_LARGE_MILLIS, type WaitRequest, type WaitRow, type Waiting } from "../src/hub.ts"

const job = (id: string): InstanceKey["job"] => id as InstanceKey["job"]

/** The row id the hub computes: run plus the instance's JSON pair. */
const waitId = (run: string, key = ""): string => `${run}\n${JSON.stringify(["a", key])}`

const waiting = (over: Partial<Waiting> & { readonly id: string }): Waiting => ({ size: "standard-2", queued: 0, priority: 1, ...over })

const row = (over: Partial<WaitRow> & { readonly id: string }): WaitRow => ({
  run: "run1", instance: '["a",""]', attempt: "run1.a..1", size: "standard-2", queued: 0, seen: 0, offered: 0, priority: 1, ...over,
})

const request = (over: Partial<WaitRequest> = {}): WaitRequest => ({
  run: "run1", instance: { job: job("a"), key: "" }, attempt: "run1.a..1", size: "standard-2", priority: 1, ...over,
})

describe("waitOrder", () => {
  it("offers the longest wait first, then the smaller machine", () => {
    const older = waiting({ id: "older", queued: 1_000 })
    const newer = waiting({ id: "newer", queued: 2_000 })
    expect(waitOrder([newer, older], 3_000).map((w) => w.id)).toEqual(["older", "newer"])
    const small = waiting({ id: "small", queued: 1_000, size: "standard-1" })
    expect(waitOrder([older, small], 3_000).map((w) => w.id)).toEqual(["small", "older"])
  })

  it("offers a manual or urgent waiter before one that waited longer", () => {
    expect(waitOffers([waiting({ id: "old", queued: 1_000 }), waiting({ id: "urgent", queued: 9_000, priority: 0 })], 10_000, 1).map((w) => w.id)).toEqual(["urgent"])
  })

  it("does not let a smaller waiter pass a large one that waited past the reserve time", () => {
    const small = waiting({ id: "small", queued: 0, size: "standard-1" })
    const large = waiting({ id: "large", queued: 5_000, size: "standard-4" })
    // Before the threshold the older small job leads; past it the slot is kept for the large job.
    expect(waitOffers([small, large], WAIT_LARGE_MILLIS, 1).map((w) => w.id)).toEqual(["small"])
    expect(waitOffers([small, large], WAIT_LARGE_MILLIS + 5_000, 1).map((w) => w.id)).toEqual(["large"])
  })
})

describe("decideWaitRegister", () => {
  it("keeps one entry and its place when the same registration is repeated", () => {
    const first = decideWaitRegister([], request(), 1_000)
    expect(first).toMatchObject({ insert: true, position: 1, count: 1, row: { queued: 1_000, seen: 1_000 } })
    const again = decideWaitRegister([first.row], request({ attempt: "run1.a..2" }), 5_000)
    expect(again.insert).toBe(false)
    expect(again.count).toBe(1)
    expect(again.row).toMatchObject({ id: first.row.id, queued: 1_000, seen: 5_000, attempt: "run1.a..2" })
    // A genuinely earlier job stays ahead: the repeat did not move the first one forward either.
    expect(again.position).toBe(1)
  })

  it("keeps two runs' waiters for the same job and matrix key apart", () => {
    const one = decideWaitRegister([], request({ run: "run1" }), 1_000)
    const two = decideWaitRegister([one.row], request({ run: "run2" }), 2_000)
    expect(two.insert).toBe(true)
    expect(two.count).toBe(2)
    expect(two.row.id).not.toBe(one.row.id)
  })
})

describe("decideWaitGone", () => {
  it("removes every waiter of a cancelled run and none of another", () => {
    const rows = [row({ id: waitId("run1") }), row({ id: waitId("run1", "shard-2") }), row({ id: waitId("run2"), run: "run2" })]
    expect(decideWaitGone(rows, "run1")).toEqual([waitId("run1"), waitId("run1", "shard-2")])
  })

  it("removes one instance's waiter without touching the run's others", () => {
    const one = row({ id: waitId("run1") })
    const two = row({ id: waitId("run1", "shard-2"), instance: '["a","shard-2"]' })
    expect(decideWaitGone([one, two], "run1", { job: job("a"), key: "" })).toEqual([waitId("run1")])
  })
})
