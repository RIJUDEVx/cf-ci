/** Which objects a cache sweep deletes, in @cf-ci/server.
 *
 *  Each test names a silent, destructive defect it guards:
 *  - evicting the newest instead of the oldest-touched (hot caches churn:
 *    every job re-uploads gigabytes it just had);
 *  - ignoring last use (an entry read every day is evicted for a newer
 *    write-once one, which is then never read again);
 *  - evicting an object a running job just wrote or read (a 404 mid-download);
 *  - deleting past the limit, or nothing while still over it (R2 grows
 *    without bound while the sweep claims to run).
 */

import { describe, expect, it, vi } from "vitest"

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }))

import { chooseEvictions } from "../src/hub.ts"

const HOUR = 3_600_000
const NOW = 1_800_000_000_000
const entry = (key: string, bytes: number, uploaded: number, used?: number): { key: string; bytes: number; uploaded: number; used?: number } =>
  ({ key, bytes, uploaded, ...(used === undefined ? {} : { used }) })

describe("chooseEvictions", () => {
  it("deletes nothing when the total is at or under the limit", () => {
    const objects = [entry("cache/o/r/a/1", 100, NOW - 10 * HOUR), entry("cache/o/r/a/2", 100, NOW - 9 * HOUR)]
    expect(chooseEvictions(objects, 200, NOW)).toEqual([])
    expect(chooseEvictions(objects, 300, NOW)).toEqual([])
    expect(chooseEvictions([], 0, NOW)).toEqual([])
  })

  it("deletes oldest-touched first and stops as soon as the total is at the limit", () => {
    const objects = [
      entry("cache/o/r/a/new", 100, NOW - 2 * HOUR),
      entry("cache/o/r/a/old", 100, NOW - 10 * HOUR),
      entry("cache/o/r/a/mid", 100, NOW - 5 * HOUR),
    ]
    // 300 bytes over a 200 limit: one oldest eviction is exactly enough.
    expect(chooseEvictions(objects, 200, NOW)).toEqual(["cache/o/r/a/old"])
    // Over a 100 limit: oldest two go, the newest stays.
    expect(chooseEvictions(objects, 100, NOW)).toEqual(["cache/o/r/a/old", "cache/o/r/a/mid"])
  })

  it("keeps a long-ago upload used recently over a never-used newer one", () => {
    const objects = [
      entry("cache/o/r/a/newer", 100, NOW - 3 * HOUR),
      entry("cache/o/r/a/older", 100, NOW - 10 * HOUR, NOW - 2 * HOUR),
    ]
    expect(chooseEvictions(objects, 100, NOW)).toEqual(["cache/o/r/a/newer"])
  })

  it("never chooses anything touched within the hour, even when still over the limit", () => {
    const objects = [
      entry("cache/o/r/a/just-written", 100, NOW - 10 * HOUR, NOW - 30 * 60_000),
      entry("turbo/o/r/trusted/fresh", 100, NOW - 5 * 60_000),
    ]
    expect(chooseEvictions(objects, 50, NOW)).toEqual([])
  })

  it("skips the just-touched and evicts the older rest", () => {
    const objects = [
      entry("cache/o/r/a/old", 100, NOW - 10 * HOUR),
      entry("cache/o/r/a/just-read", 100, NOW - 10 * HOUR, NOW - 10 * 60_000),
      entry("cache/o/r/a/older", 100, NOW - 20 * HOUR),
    ]
    expect(chooseEvictions(objects, 150, NOW)).toEqual(["cache/o/r/a/older", "cache/o/r/a/old"])
  })

  it("breaks last-touch ties by key, deterministically", () => {
    const objects = [entry("cache/o/r/a/b", 100, NOW - 5 * HOUR), entry("cache/o/r/a/a", 100, NOW - 5 * HOUR)]
    expect(chooseEvictions(objects, 100, NOW)).toEqual(["cache/o/r/a/a"])
  })

  it("protects referenced base and delta layer objects while a surviving manifest depends on them", () => {
    const baseKey = "cache/o/r/trusted/deps/base-key"
    const deltaKey = "cache-delta/o/r/trusted/deps/d1"
    const manifestKey = "cache/o/r/trusted/deps/new-key"
    const unrelatedKey = "cache/o/r/trusted/other/old"
    const objects = [
      entry(baseKey, 500, NOW - 20 * HOUR),
      entry(deltaKey, 200, NOW - 15 * HOUR),
      entry(unrelatedKey, 300, NOW - 10 * HOUR),
      entry(manifestKey, 50, NOW - 2 * HOUR),
    ]
    const deps = new Map<string, ReadonlyArray<string>>([[manifestKey, [baseKey, deltaKey]]])
    // Total is 1050, limit is 750: base and delta are oldest, but manifestKey survives so only unrelatedKey is evicted.
    expect(chooseEvictions(objects, 750, NOW, deps)).toEqual([unrelatedKey])
  })

  it("allows evicting base and delta layers once the manifest referencing them is evicted", () => {
    const baseKey = "cache/o/r/trusted/deps/base-key"
    const deltaKey = "cache-delta/o/r/trusted/deps/d1"
    const manifestKey = "cache/o/r/trusted/deps/old-manifest"
    const objects = [
      entry(baseKey, 500, NOW - 20 * HOUR),
      entry(deltaKey, 200, NOW - 15 * HOUR),
      entry(manifestKey, 50, NOW - 10 * HOUR),
    ]
    const deps = { [manifestKey]: [baseKey, deltaKey] }
    // Limit is 0: manifestKey is evicted first (since base/delta are protected while it survives),
    // then in the next pass baseKey and deltaKey are no longer protected and are evicted too.
    expect(chooseEvictions(objects, 0, NOW, deps)).toEqual([manifestKey, baseKey, deltaKey])
  })
})
