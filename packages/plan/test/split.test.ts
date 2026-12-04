import { describe, expect, it } from "vitest"
import { splitFiles } from "../src/index.ts"

// splitFiles is the sharding behind `Split`: a wrong shard means one machine
// runs the slow tail while the rest idle, or a file never runs at all.

describe("splitFiles", () => {
  it("is deterministic for the same inputs, whatever their order", () => {
    const files = ["t/z.test.ts", "t/a.test.ts", "t/m.test.ts", "t/b.test.ts"]
    const timings = { "t/a.test.ts": 3000, "t/z.test.ts": 100 }
    const first = splitFiles(files, 2, timings)
    expect(splitFiles(files, 2, timings)).toEqual(first)
    expect(splitFiles([...files].reverse(), 2, timings)).toEqual(first)
  })

  it("never makes more shards than files, and renumbers from zero", () => {
    expect(splitFiles(["a", "b"], 5, {})).toEqual([
      { index: 0, files: ["a"] },
      { index: 1, files: ["b"] },
    ])
    expect(splitFiles(["only"], 3, { only: 42 })).toEqual([{ index: 0, files: ["only"] }])
    expect(splitFiles([], 2, {})).toEqual([])
  })

  it("balances one slow file against many fast ones", () => {
    const fast = ["f1", "f2", "f3", "f4", "f5", "f6"]
    const timings: Record<string, number> = { slow: 60_000 }
    for (const f of fast) timings[f] = 10_000
    expect(splitFiles(["slow", ...fast], 2, timings)).toEqual([
      { index: 0, files: ["slow"] },
      { index: 1, files: [...fast] },
    ])
  })

  it("weighs a file with no timing at the median of the known ones", () => {
    // Median of 10 and 30 is 20: "new" lands between "slow" and "fast".
    expect(splitFiles(["fast", "slow", "new"], 2, { fast: 10, slow: 30 })).toEqual([
      { index: 0, files: ["slow"] },
      { index: 1, files: ["fast", "new"] },
    ])
  })

  it("weighs every file at 1000 ms when no timings are known, ties to the lowest shard", () => {
    expect(splitFiles(["b", "a", "c"], 2, {})).toEqual([
      { index: 0, files: ["a", "c"] },
      { index: 1, files: ["b"] },
    ])
  })

  it("runs every file exactly once", () => {
    const files = Array.from({ length: 20 }, (_, i) => `f${String(i).padStart(2, "0")}`)
    const timings = { f00: 5000, f05: 100, f10: 2500 }
    const shards = splitFiles(files, 4, timings)
    expect(shards.map((s) => s.index)).toEqual(shards.map((_, i) => i))
    expect(shards.flatMap((s) => s.files).sort()).toEqual(files)
  })
})
