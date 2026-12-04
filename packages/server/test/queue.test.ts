/** The queue of a dynamic `Job.split` in @cf-ci/server.
 *
 *  Each test names the silent, destructive defect it guards:
 *  - a file handed to two machines, or to none: work runs twice, or never, and the run's report is wrong;
 *  - a repeated ask answered with a second batch: the first batch is held by a machine that has moved on, so its
 *    files never run;
 *  - a lost machine's batch not returned: its files are dropped and a green run hides it;
 *  - a batch it already ran returned to the queue: a machine repeats work that already reported;
 */

import { describe, expect, it, vi } from "vitest"

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }))

import { changedRows, lost, settled, takeBatch, type Batch, type Queue } from "../src/queue.ts"

const queue = (...files: ReadonlyArray<string>): Queue =>
  files.map((file, index) => ({ id: index + 1, files: [file], attempt: null, done: false }) as Batch)

/** One machine pulls until the queue says done, keeping what it ran. */
const drain = (start: Queue, attempt: string): { readonly ran: ReadonlyArray<string>; readonly left: Queue } => {
  let left = start
  const ran: string[] = []
  for (;;) {
    const taken = takeBatch(left, { attempt, saved: undefined })
    left = taken.queue
    if ("done" in taken.answer) return { ran, left }
    ran.push(...taken.answer.files)
  }
}

describe("takeBatch", () => {
  it("gives every file to exactly one machine when nothing fails", () => {
    const files = Array.from({ length: 7 }, (_, i) => `f${i}.test.ts`)
    let left = queue(...files)
    const ran: string[] = []
    for (const machine of ["a1", "a2", "a3"]) {
      const result = drain(left, machine)
      left = result.left
      ran.push(...result.ran)
    }
    expect([...ran].sort()).toEqual([...files].sort())
    expect(new Set(ran).size).toBe(files.length)
    expect(takeBatch(left, { attempt: "a4", saved: undefined }).answer).toEqual({ done: true })
  })

  it("answers a repeated request with the same batch, never a second one", () => {
    const first = takeBatch(queue("a.test.ts", "b.test.ts"), { attempt: "a1", saved: undefined })
    expect(first.answer).toEqual({ id: 1, files: ["a.test.ts"] })
    const second = takeBatch(queue("a.test.ts", "b.test.ts"), { attempt: "a1", saved: 1 })
    expect(second).toEqual({ queue: queue("a.test.ts", "b.test.ts"), answer: { id: 1, files: ["a.test.ts"] } })
    // The batch stays with its machine until that machine reports, so no other machine is given it meanwhile.
    expect(takeBatch(first.queue, { attempt: "a2", saved: undefined }).answer).toEqual({ id: 2, files: ["b.test.ts"] })
  })

  it("hands a lost machine's batch out again, to the next machine that asks", () => {
    const taken = takeBatch(queue("a.test.ts"), { attempt: "a1", saved: undefined })
    expect(takeBatch(taken.queue, { attempt: "a2", saved: undefined }).answer).toEqual({ done: true })
    const back = lost(taken.queue, "a1")
    expect(changedRows(taken.queue, back)).toHaveLength(1)
    expect(takeBatch(back, { attempt: "a2", saved: undefined }).answer).toEqual({ id: 1, files: ["a.test.ts"] })
  })

  it("frees the batch of a lost machine whose ask also claimed the next one", () => {
    const held = takeBatch(queue("a.test.ts"), { attempt: "a1", saved: undefined }).queue
    const both = lost(held, "a1")
    expect(takeBatch(both, { attempt: "a2", saved: undefined }).answer).toEqual({ id: 1, files: ["a.test.ts"] })
  })

  it("never hands out a batch the machine already settled, but does not return another's", () => {
    const taken = takeBatch(queue("a.test.ts"), { attempt: "a1", saved: undefined })
    const after = settled(taken.queue, "a1")
    expect(takeBatch(after, { attempt: "a2", saved: undefined }).answer).toEqual({ done: true })
    expect(changedRows(taken.queue, settled(taken.queue, "a2"))).toEqual([])
    expect(changedRows(after, lost(after, "a1"))).toEqual([])
  })

  it("a repeated request that was answered done stays done, even after a batch comes back", () => {
    const held = takeBatch(queue("a.test.ts"), { attempt: "a1", saved: undefined }).queue
    expect(takeBatch(held, { attempt: "a2", saved: undefined }).answer).toEqual({ done: true })
    const back = lost(held, "a1")
    // a2's request already answered done: it must not be given a1's batch under a second answer.
    expect(takeBatch(back, { attempt: "a2", saved: null }).answer).toEqual({ done: true })
    // A machine that never asked still gets it.
    expect(takeBatch(back, { attempt: "a3", saved: undefined }).answer).toEqual({ id: 1, files: ["a.test.ts"] })
  })

  it("a machine that asks again has finished its last batch: losing it returns only the one in flight", () => {
    const first = takeBatch(queue("a.test.ts", "b.test.ts"), { attempt: "a1", saved: undefined }).queue
    // The next ask settles what it ran, so the retry repeats no finished work.
    const second = takeBatch(settled(first, "a1"), { attempt: "a1", saved: undefined })
    expect(second.answer).toEqual({ id: 2, files: ["b.test.ts"] })
    const lostNow = lost(second.queue, "a1")
    expect(lostNow.find((row) => row.id === 1)?.done).toBe(true)
    expect(lostNow.filter((row) => !row.done).map((row) => row.files)).toEqual([["b.test.ts"]])
  })

  it("says done when every batch is held or already run", () => {
    const first = takeBatch(queue("a.test.ts", "b.test.ts"), { attempt: "a1", saved: undefined }).queue
    const second = takeBatch(first, { attempt: "a2", saved: undefined }).queue
    expect(takeBatch(second, { attempt: "a3", saved: undefined }).answer).toEqual({ done: true })
    expect(takeBatch([], { attempt: "a1", saved: undefined }).answer).toEqual({ done: true })
  })
})
