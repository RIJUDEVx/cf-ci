// Defect: a batch cut that closes early drops the files after it, and a dynamic split then passes without running them.
import { describe, expect, it } from "vitest"
import { batchFiles } from "../src/evaluate.ts"
describe("batchFiles", () => {
  it("assigns every file exactly once for many random shapes", () => {
    let seed = 7
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31)
    for (let n = 0; n < 500; n++) {
      const count = 1 + Math.floor(rnd() * 60)
      const files = Array.from({ length: count }, (_, i) => `f${i}`)
      const timings: Record<string, number> = {}
      if (rnd() > 0.3) for (const f of files) if (rnd() > 0.2) timings[f] = Math.floor(rnd() * 40_000)
      const shards = 1 + Math.floor(rnd() * 10)
      const flat = batchFiles(files, shards, timings).flat()
      expect([...flat].sort()).toEqual([...files].sort())
    }
  })
})
