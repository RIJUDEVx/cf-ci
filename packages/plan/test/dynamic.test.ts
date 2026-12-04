import { describe, expect, it } from "vitest"
import type * as Schema from "effect/Schema"
import { BATCH_MILLIS, batchFiles, evaluate, retryElement, type EvaluateEnv, type ExprNode } from "../src/index.ts"

// A dynamic split hands its files out in batches instead of slicing them once. These tests name the silent,
// destructive defects of that:
// - a file that lands in no batch, or in two: work that never runs, or runs twice while a machine idles;
// - a batch far longer than the imbalance it is meant to absorb: one machine still owns the slow tail;
// - fewer batches than machines, so machines sit idle while one runs the whole suite;
// - a flaky retry narrowing a dynamic shard to nothing, or to another shard's files: the retry passes vacuously or
//   runs foreign work.

const env = (element: unknown, list: ReadonlyArray<string>, timings: Readonly<Record<string, number>> = {}): EvaluateEnv => ({
  event: {},
  inputs: {},
  outputs: () => undefined,
  statuses: () => undefined,
  files: { hash: () => "", changed: () => false, list: () => [...list] },
  timings: () => timings,
  element: element as never,
})

const valueOf = (node: ExprNode, e: EvaluateEnv): Schema.Json => {
  const evaluated = evaluate(node, e)
  if (evaluated._tag !== "Value") throw new Error(`expected a value, got Absent: ${evaluated.because}`)
  return evaluated.value
}

const split = (files: ExprNode, shards: number, dynamic: boolean): ExprNode => ({
  _tag: "Split",
  files,
  shards,
  suite: "ci/unit",
  ...(dynamic ? { dynamic: true } : {}),
})

describe("Split, dynamic", () => {
  it("gives every machine an index and no files: the batch decides what it runs", () => {
    const files = ["a.test.ts", "b.test.ts", "c.test.ts"]
    expect(valueOf(split({ _tag: "FilesList", globs: ["**/*.test.ts"] }, 2, true), env(undefined, files))).toEqual([
      { index: 0 },
      { index: 1 },
    ])
  })

  it("never makes more machines than files, and none for an empty list", () => {
    expect(valueOf(split({ _tag: "FilesList", globs: [] }, 5, true), env(undefined, ["only"]))).toEqual([{ index: 0 }])
    expect(valueOf(split({ _tag: "FilesList", globs: [] }, 5, true), env(undefined, []))).toEqual([])
  })

  it("leaves a static split exactly as it was", () => {
    const files = ["t/a.test.ts", "t/b.test.ts"]
    expect(valueOf(split({ _tag: "FilesList", globs: [] }, 2, false), env(undefined, files))).toEqual([
      { index: 0, files: ["t/a.test.ts"] },
      { index: 1, files: ["t/b.test.ts"] },
    ])
  })
})

describe("batchFiles", () => {
  it("puts every file in exactly one batch, longest first, and is deterministic", () => {
    const files = Array.from({ length: 40 }, (_, i) => `t/${String(i).padStart(2, "0")}.test.ts`)
    const timings = Object.fromEntries(files.map((f, i) => [f, (i * 137) % 9000]))
    const batches = batchFiles(files, 3, timings)
    expect(batches.flat().sort()).toEqual([...files].sort())
    expect(new Set(batches.flat()).size).toBe(files.length)
    expect(batchFiles([...files].reverse(), 3, timings)).toEqual(batches)
    // The heaviest file comes first, so the machine that starts first takes the tail.
    const heaviest = [...files].sort((a, b) => timings[b]! - timings[a]!)[0]
    expect(batches[0]?.[0]).toBe(heaviest)
  })

  it("opens one batch per machine, and one per 15 s of tests", () => {
    const fast = ["a", "b", "c"].map((f) => `${f}.test.ts`)
    const oneSecond = Object.fromEntries(fast.map((f) => [f, 1_000]))
    // Three files, four machines: three batches, no idle machine needed for work that is not there.
    expect(batchFiles(fast, 4, oneSecond)).toHaveLength(3)
    // 78 s of tests on three machines: at least three batches, none of them the whole suite.
    const suite = Array.from({ length: 13 }, (_, i) => `f${i}.test.ts`)
    const slow = Object.fromEntries(suite.map((f) => [f, 6_000]))
    const batches = batchFiles(suite, 3, slow)
    expect(batches.length).toBeGreaterThanOrEqual(3)
    expect(batches.every((b) => b.length < suite.length)).toBe(true)
  })

  it("is a short tail: no batch but the last runs far past the target", () => {
    const files = Array.from({ length: 30 }, (_, i) => `f${i}.test.ts`)
    const timings = Object.fromEntries(files.map((f) => [f, 4_000]))
    const batches = batchFiles(files, 2, timings)
    for (const batch of batches.slice(0, -1)) {
      const held = batch.reduce((sum, f) => sum + (timings[f] ?? 0), 0)
      expect(held).toBeLessThan(BATCH_MILLIS + 4_000)
    }
    const last = batches.at(-1) ?? []
    expect(last.length).toBeGreaterThan(0)
  })

  it("without timings, puts about fifteen files in a batch", () => {
    const files = Array.from({ length: 60 }, (_, i) => `f${String(i).padStart(2, "0")}.test.ts`)
    const batches = batchFiles(files, 2, {})
    expect(batches.length).toBeGreaterThanOrEqual(4)
    expect(batches.every((b) => b.length <= 15)).toBe(true)
    expect(batches.flat().sort()).toEqual(files)
  })

  it("an empty file list is no batches at all, never a batch of nothing", () => {
    expect(batchFiles([], 3, {})).toEqual([])
  })
})

describe("retryElement, dynamic", () => {
  it("narrows a dynamic shard to the files that failed", () => {
    expect(retryElement({ index: 2 }, ["b.test.ts", "a.test.ts"], true)).toEqual({ index: 2, files: ["a.test.ts", "b.test.ts"] })
  })

  it("keeps a dynamic shard pulling the queue when no failed file is known", () => {
    expect(retryElement({ index: 2 }, undefined, true)).toEqual({ index: 2 })
    expect(retryElement({ index: 2 }, [], true)).toEqual({ index: 2 })
  })

  it("does not turn a static shard into a dynamic one", () => {
    expect(retryElement({ index: 2 }, ["a.test.ts"], false)).toEqual({ index: 2 })
  })
})
