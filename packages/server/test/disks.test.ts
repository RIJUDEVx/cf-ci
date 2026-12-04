/** The `diskSaved` compare-and-set decision in @cf-ci/server.
 *
 *  Each test names a silent, destructive defect it guards:
 *  - an old generation overwriting a newer one (a lost generation);
 *  - a dropped save's object left in R2 (a leak on every race);
 *  - deleting the object that is now `prev` or current (a job that just
 *    claimed that generation gets a 404 mid-download);
 *  - a first save refused, or a stale retry kept;
 *  - a repeated message (lost reply) deleting the generation it made.
 */

import { describe, expect, it, vi } from "vitest"

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }))

import { decideDiskSave, type DiskRow, type DiskSave } from "../src/hub.ts"

const save = (over: Partial<DiskSave> = {}): DiskSave => ({
  name: "docker", fromGen: 0, object: "disk/o/r/docker/new", sha256: "a".repeat(64), bytes: 10, run: "r".repeat(20), ...over,
})
const row = (over: Partial<DiskRow> = {}): DiskRow => ({
  name: "docker", gen: 1, object: "disk/o/r/docker/cur", sha256: "b".repeat(64), bytes: 8, at: 1, run: "s".repeat(20), prev: null, ...over,
})

describe("decideDiskSave", () => {
  it("keeps a first save built on gen 0 as gen 1", () => {
    const d = decideDiskSave(undefined, save({ fromGen: 0 }), 7)
    expect(d.kept).toBe(true)
    expect(d.gen).toBe(1)
    expect(d.row).toMatchObject({ gen: 1, object: "disk/o/r/docker/new", prev: null, at: 7 })
    expect(d.deleteObjects).toEqual([])
  })

  it("drops a second save from 0 after the first was kept", () => {
    const d = decideDiskSave(row({ gen: 1 }), save({ fromGen: 0, object: "disk/o/r/docker/stale" }), 8)
    expect(d.kept).toBe(false)
    expect(d.gen).toBe(1)
    expect(d.row).toBeNull()
    expect(d.deleteObjects).toEqual(["disk/o/r/docker/stale"])
  })

  it("never lets an old generation overwrite a newer one", () => {
    const d = decideDiskSave(row({ gen: 3, object: "disk/o/r/docker/gen3" }), save({ fromGen: 1, object: "disk/o/r/docker/gen2" }), 9)
    expect(d.kept).toBe(false)
    expect(d.gen).toBe(3)
    expect(d.row).toBeNull()
  })

  it("a kept save retires only the object that was prev, never prev or current", () => {
    const d = decideDiskSave(
      row({ gen: 2, object: "disk/o/r/docker/cur", prev: "disk/o/r/docker/old" }),
      save({ fromGen: 2, object: "disk/o/r/docker/new" }),
      10,
    )
    expect(d.kept).toBe(true)
    expect(d.gen).toBe(3)
    expect(d.row).toMatchObject({ gen: 3, object: "disk/o/r/docker/new", prev: "disk/o/r/docker/cur" })
    // `cur` stays: a job that just claimed gen 2 is still downloading it.
    expect(d.deleteObjects).toEqual(["disk/o/r/docker/old"])
  })

  it("a kept first save deletes nothing", () => {
    const d = decideDiskSave(undefined, save({ fromGen: 0 }), 11)
    expect(d.deleteObjects).toEqual([])
  })

  it("a save from a generation that never existed is dropped and its object deleted", () => {
    const d = decideDiskSave(undefined, save({ fromGen: 4, object: "disk/o/r/docker/orphan" }), 12)
    expect(d.kept).toBe(false)
    expect(d.gen).toBe(0)
    expect(d.row).toBeNull()
    expect(d.deleteObjects).toEqual(["disk/o/r/docker/orphan"])
  })
  it("a repeated save that was already applied deletes nothing, even after a newer one", () => {
    const applied = row({ gen: 4, object: "disk/o/r/docker/new", prev: "disk/o/r/docker/old" })
    expect(decideDiskSave(applied, save({ fromGen: 3 }), 9)).toEqual({ kept: true, gen: 4, row: null, deleteObjects: [] })
    const later = row({ gen: 5, object: "disk/o/r/docker/newer", prev: "disk/o/r/docker/new" })
    expect(decideDiskSave(later, save({ fromGen: 3 }), 9).deleteObjects).toEqual([])
  })
})
