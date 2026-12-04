/** The launch-time narrowing of a flaky retry in @cf-ci/server.
 *
 *  Each test names the silent, destructive defect it guards:
 *  - an ordinary retry, or one after a flaky retry, reading a stale failed list: the retry runs a subset that
 *    misses the test that actually broke, and goes green with work undone;
 *  - a lost failed list narrowing to nothing: the shard runs zero tests and passes vacuously;
 *  - a failed file outside this shard pulling the retry outside it.
 */

import { describe, expect, it, vi } from "vitest"

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }))

import type { InstanceMeta } from "@cf-ci/run"
import { launchElement } from "../src/run.ts"

const shard = (index: number, files: ReadonlyArray<string>): InstanceMeta["element"] => ({ index, files })

const meta = (over: Partial<InstanceMeta>): InstanceMeta => ({
  nextAttempt: 2,
  failuresUsed: 0,
  infraUsed: 0,
  flakyUsed: 1,
  lookupDone: false,
  lockHeld: false,
  destroyed: {},
  ...over,
})

describe("launchElement", () => {
  it("narrows a flaky retry of a split job to the shard files that failed", () => {
    const element = shard(1, ["a.test.ts", "b.test.ts", "c.test.ts"])
    expect(launchElement(meta({ element, flakyFrom: "run1.t..1" }), { files: ["b.test.ts"] }, true)).toEqual(shard(1, ["b.test.ts"]))
  })

  it("keeps the whole shard for every retry that is not a flaky one", () => {
    const element = shard(1, ["a.test.ts", "b.test.ts"])
    const tests = { files: ["b.test.ts"] }
    expect(launchElement(meta({ element }), tests, true)).toEqual(element)
    expect(launchElement(undefined, tests, true)).toBeUndefined()
  })

  it("does not narrow a job that is not split, whatever its element looks like", () => {
    const element = shard(1, ["a.test.ts", "b.test.ts"])
    expect(launchElement(meta({ element, flakyFrom: "run1.t..1" }), { files: ["b.test.ts"] }, false)).toEqual(element)
  })

  it("keeps the whole shard when the failed list was lost or names a file outside it", () => {
    const element = shard(1, ["a.test.ts", "b.test.ts"])
    expect(launchElement(meta({ element, flakyFrom: "run1.t..1" }), undefined, true)).toEqual(element)
    expect(launchElement(meta({ element, flakyFrom: "run1.t..1" }), {}, true)).toEqual(element)
    expect(launchElement(meta({ element, flakyFrom: "run1.t..1" }), { files: [] }, true)).toEqual(element)
    expect(launchElement(meta({ element, flakyFrom: "run1.t..1" }), { files: ["other.test.ts"] }, true)).toEqual(element)
  })
})
