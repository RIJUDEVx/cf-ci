import { describe, expect, it } from "vitest"
import { laneOf, next, type LaneInput, type PendingRow } from "../src/lanes.ts"

// Silent failures this guards: a push and its pull request running together
// and racing on the same branch; a fork's branch name serializing against an
// unrelated same-named base branch (or two same-branch deliveries running
// together and racing); a retry-waiting delivery wedging its whole lane while
// ready deliveries behind it starve, or a later row overtaking an earlier one;
// more than four deliveries running at once.

const row = (id: string, lane: string): PendingRow => ({ id, lane })
const empty = new Set<string>()

describe("laneOf", () => {
  it("puts a push and its same-repo pull request in one lane", () => {
    const push: LaneInput = { kind: "push", ref: "refs/heads/feat", fork: false, headSha: "abc", deliveryId: "p1" }
    const pr: LaneInput = {
      kind: "pull_request", ref: "refs/pull/7/head", fork: false, headSha: "abc", deliveryId: "p2",
      pullRequest: { number: 7, headRef: "refs/heads/feat", headRepo: { id: 7, fullName: "o/r" } },
    }
    expect(laneOf(pr)).toBe(laneOf(push))
    expect(next([row("a", laneOf(push)), row("b", laneOf(pr))], empty, 4)).toEqual([row("a", laneOf(push))])
  })

  it("orders a fork by number, never by its branch name", () => {
    const fork: LaneInput = {
      kind: "pull_request", ref: "refs/pull/7/head", fork: true, headSha: "abc", deliveryId: "p3",
      pullRequest: { number: 7, headRef: "refs/heads/feat", headRepo: { id: 8, fullName: "fork/r" } },
    }
    expect(laneOf(fork)).toBe("pull/7")
    expect(laneOf(fork)).not.toBe("refs/heads/feat")
    const gone: LaneInput = {
      kind: "pull_request", ref: "refs/pull/9/head", fork: false, headSha: "abc", deliveryId: "p4",
      pullRequest: { number: 9, headRef: "refs/heads/feat", headRepo: null },
    }
    expect(laneOf(gone)).toBe("pull/9")
  })

  it("lanes anything else by head sha, or its delivery id when it has none", () => {
    const check: LaneInput = { kind: "check_run", ref: undefined, fork: false, headSha: "abc", deliveryId: "c1" }
    const deploy: LaneInput = { kind: "deployment", ref: "refs/heads/main", fork: false, headSha: "abc", deliveryId: "d1" }
    expect(laneOf(deploy)).toBe(laneOf(check))
    const noSha: LaneInput = { kind: "check_suite", ref: undefined, fork: false, headSha: undefined, deliveryId: "c2" }
    expect(laneOf(noSha)).toBe("delivery:c2")
    const manual: LaneInput = { kind: "manual", dispatch: "d9" }
    const manual2: LaneInput = { kind: "manual", dispatch: "d10" }
    expect(laneOf(manual)).not.toBe(laneOf(manual2))
  })
})

describe("next", () => {
  it("runs two branches together", () => {
    expect(next([row("a", "refs/heads/a"), row("b", "refs/heads/b")], empty, 4)).toEqual([
      row("a", "refs/heads/a"),
      row("b", "refs/heads/b"),
    ])
  })

  it("never starts a later row before an earlier pending row of its lane", () => {
    expect(next([row("a", "refs/heads/a"), row("b", "refs/heads/a"), row("c", "refs/heads/b")], empty, 4)).toEqual([
      row("a", "refs/heads/a"),
      row("c", "refs/heads/b"),
    ])
  })

  it("lets a later row go when the earlier one waits for its retry time", () => {
    // The hub filters retry-waiting rows before calling next: the waiting head
    // is absent, so it blocks nothing, and the ready row is still ordered
    // behind nothing of its lane.
    expect(next([row("b", "refs/heads/a")], empty, 4)).toEqual([row("b", "refs/heads/a")])
    // While the head runs, the lane stays single.
    expect(next([row("b", "refs/heads/a")], new Set(["refs/heads/a"]), 4)).toEqual([])
  })

  it("holds the limit against in-flight lanes", () => {
    const six = ["a", "b", "c", "d", "e", "f"].map((l) => row(l, `refs/heads/${l}`))
    expect(next(six, empty, 4).map((r) => r.id)).toEqual(["a", "b", "c", "d"])
    expect(next(six, new Set(["refs/heads/a", "refs/heads/b"]), 4).map((r) => r.id)).toEqual(["c", "d"])
    expect(next(six, new Set(["a", "b", "c", "d"]), 4)).toEqual([])
  })
})
