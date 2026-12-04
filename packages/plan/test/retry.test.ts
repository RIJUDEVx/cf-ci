import { describe, expect, it } from "vitest"
import { retryElement } from "../src/index.ts"

// A flaky retry narrows one shard to the files that held a failing test. Each test names the silent defect:
// - a file outside the shard in the retry (another shard's tests run twice, this shard's machine does foreign work);
// - a lost failed list narrowing to nothing (the retry runs no test and passes vacuously);
// - the narrowing applied to an ordinary matrix element (any `files` field, not just a shard, goes missing).

const shard = (index: number, files: ReadonlyArray<string>): { readonly index: number; readonly files: ReadonlyArray<string> } => ({ index, files })

describe("retryElement", () => {
  it("keeps only the shard files that failed, in shard order, and the rest of the element", () => {
    expect(retryElement(shard(1, ["b.test.ts", "a.test.ts", "c.test.ts"]), ["c.test.ts", "a.test.ts"])).toEqual(
      shard(1, ["a.test.ts", "c.test.ts"]),
    )
  })

  it("never runs a file outside this shard: one foreign failed file reruns the whole shard", () => {
    expect(retryElement(shard(0, ["a.test.ts"]), ["other.test.ts"])).toEqual(shard(0, ["a.test.ts"]))
    expect(retryElement(shard(0, ["a.test.ts"]), ["a.test.ts", "other.test.ts"])).toEqual(shard(0, ["a.test.ts"]))
  })

  it("runs the whole shard when the failed list is lost or empty, never zero files", () => {
    for (const failed of [undefined, []]) {
      expect(retryElement(shard(2, ["a.test.ts", "b.test.ts"]), failed)).toEqual(shard(2, ["a.test.ts", "b.test.ts"]))
    }
    expect(retryElement(shard(2, []), ["a.test.ts"])).toEqual(shard(2, []))
  })

  it("leaves an element that is not a shard, or unknown, unchanged", () => {
    for (const element of [undefined, null, "x", 3, ["a"], { index: 0 }, { index: 0, files: [1, 2] }]) {
      expect(retryElement(element, ["a.test.ts"])).toEqual(element)
    }
  })
})
