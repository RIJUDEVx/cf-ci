/** Merge queue outcome tracking and bisection in @cf-ci/server.
 *
 *  Each test names a silent, destructive defect it guards:
 *  - a late run result overwriting a `destroyed` merge queue entry;
 *  - a failing batch not isolating a single culprit when earlier entries passed;
 *  - a failing multi-entry batch not splitting into left/right halves for bisection;
 *  - destroyed or cancelled entries poisoning bisection candidates.
 */

import { describe, expect, it, vi } from "vitest"

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }))

import { bisectMergeQueueBatch, recordMergeGroupOutcome, type MergeQueueEntry } from "../src/hub.ts"

const entry = (runId: string, status: MergeQueueEntry["status"] = "running"): MergeQueueEntry => ({
  headSha: `sha-${runId}`,
  baseRef: "refs/heads/main",
  baseSha: "base-0",
  queueRef: `refs/heads/gh-readonly-queue/main/${runId}`,
  runId,
  status,
  createdAt: 1_000,
})

describe("recordMergeGroupOutcome", () => {
  it("updates matching entry status and never overwrites destroyed entries", () => {
    const initial = [entry("r1", "running"), entry("r2", "destroyed")]
    const afterPass = recordMergeGroupOutcome(initial, "r1", "success")
    expect(afterPass.find((e) => e.runId === "r1")?.status).toBe("passed")

    const afterLateResult = recordMergeGroupOutcome(afterPass, "r2", "failure")
    expect(afterLateResult.find((e) => e.runId === "r2")?.status).toBe("destroyed")
  })
})

describe("bisectMergeQueueBatch", () => {
  it("reports empty, clean, and pending states accurately", () => {
    expect(bisectMergeQueueBatch([]).status).toBe("empty")
    expect(bisectMergeQueueBatch([entry("r1", "destroyed")]).status).toBe("empty")
    expect(bisectMergeQueueBatch([entry("r1", "passed"), entry("r2", "passed")]).status).toBe("clean")
    expect(bisectMergeQueueBatch([entry("r1", "passed"), entry("r2", "running")]).status).toBe("pending")
  })

  it("isolates a single failing culprit after passing entries", () => {
    const result = bisectMergeQueueBatch([
      entry("r1", "passed"),
      entry("r2", "failed"),
      entry("r3", "running"),
    ])
    expect(result.status).toBe("isolated")
    expect(result.culprit?.runId).toBe("r2")
    expect(result.candidates.map((c) => c.runId)).toEqual(["r2"])
  })

  it("splits multi-entry failing batches into left and right halves", () => {
    const result = bisectMergeQueueBatch([
      entry("r1", "passed"),
      entry("r2", "running"),
      entry("r3", "running"),
      entry("r4", "failed"),
    ])
    expect(result.status).toBe("bisecting")
    expect(result.candidates.map((c) => c.runId)).toEqual(["r2", "r3", "r4"])
    expect(result.left.map((c) => c.runId)).toEqual(["r2", "r3"])
    expect(result.right.map((c) => c.runId)).toEqual(["r4"])
  })
})
