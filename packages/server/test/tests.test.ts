/** The pure timing/flaky decisions in @cf-ci/server.
 *
 *  Each test names a silent, destructive defect it guards:
 *  - a first sighting that does not keep the new value (every suite weighs
 *    the 1000 ms fallback forever, so one suite's shards never balance);
 *  - an average that forgets the 70/30 weights (one slow run trebles a
 *    shard's weight, or one fast run hides a slow test);
 *  - an unrounded average (fractional ms leak into shard weights, and the
 *    stored value drifts from what the splitter compared);
 *  - a failure alone, or a pass alone, counting as flaky (every failing job
 *    would earn a retry, or every passing test would read as flaky).
 */

import { describe, expect, it, vi } from "vitest"

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }))

import { blendTiming, isFlaky } from "../src/hub.ts"

describe("blendTiming", () => {
  it("keeps the new value when there is no row yet", () => {
    expect(blendTiming(undefined, 2500)).toBe(2500)
  })

  it("weighs the old average 70 against 30 new", () => {
    expect(blendTiming(1000, 2000)).toBe(1300)
  })

  it("rounds to whole milliseconds", () => {
    expect(blendTiming(100, 101)).toBe(100)
    expect(Number.isInteger(blendTiming(333, 444))).toBe(true)
  })
})

describe("isFlaky", () => {
  it("is flaky only with both a failure and a pass on one sha", () => {
    expect(isFlaky(1, 1)).toBe(true)
  })

  it("a failure alone is not flaky", () => {
    expect(isFlaky(2, 0)).toBe(false)
  })

  it("a pass alone is not flaky", () => {
    expect(isFlaky(0, 3)).toBe(false)
  })

  it("nothing seen is not flaky", () => {
    expect(isFlaky(0, 0)).toBe(false)
  })
})
