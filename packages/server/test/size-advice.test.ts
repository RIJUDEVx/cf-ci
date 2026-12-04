/** Visibility metrics: machine size advice, wait stats, and cost estimation in @cf-ci/server.
 *
 *  Each test names a silent, destructive defect it guards:
 *  - premature resize advice from fewer than 3 samples;
 *  - failing to advise upsize when p95 CPU or memory exceeds 85% (silent OOM / throttling);
 *  - advising downsize when the smaller machine would be > 65% saturated;
 *  - cost estimation returning NaN or negative numbers on zero/invalid durations;
 *  - wait stats miscomputing p50/p95/max or reason counts.
 */

import { describe, expect, it, vi } from "vitest"

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }))

import { recommendMachineSize, summarizeWaitStats } from "../src/hub.ts"
import { estimateCostUsd } from "../src/run.ts"

const MiB = 1024 * 1024

describe("recommendMachineSize", () => {
  it("returns undefined with fewer than 3 samples", () => {
    const two = [
      { cpuMs: 100, wallMs: 10_000, peakMemoryBytes: 512 * MiB },
      { cpuMs: 100, wallMs: 10_000, peakMemoryBytes: 512 * MiB },
    ]
    expect(recommendMachineSize(two, "standard-2")).toBeUndefined()
  })

  it("advises upsize when p95 CPU or memory exceeds 85%", () => {
    const hotCpu = [
      { cpuMs: 9_200, wallMs: 10_000, peakMemoryBytes: 2_000 * MiB },
      { cpuMs: 9_000, wallMs: 10_000, peakMemoryBytes: 2_000 * MiB },
      { cpuMs: 8_800, wallMs: 10_000, peakMemoryBytes: 2_000 * MiB },
    ]
    expect(recommendMachineSize(hotCpu, "standard-2")?.recommended).toBe("standard-3")

    const hotMem = [
      { cpuMs: 2_000, wallMs: 10_000, peakMemoryBytes: 5_600 * MiB },
      { cpuMs: 2_000, wallMs: 10_000, peakMemoryBytes: 5_500 * MiB },
      { cpuMs: 2_000, wallMs: 10_000, peakMemoryBytes: 5_400 * MiB },
    ]
    expect(recommendMachineSize(hotMem, "standard-2")?.recommended).toBe("standard-3")
    expect(recommendMachineSize(hotMem, "standard-4")).toBeUndefined()
  })

  it("advises downsize only when p95 fits comfortably on the smaller machine", () => {
    const light = [
      { cpuMs: 1_000, wallMs: 10_000, peakMemoryBytes: 1_000 * MiB },
      { cpuMs: 1_200, wallMs: 10_000, peakMemoryBytes: 1_100 * MiB },
      { cpuMs: 1_100, wallMs: 10_000, peakMemoryBytes: 1_200 * MiB },
    ]
    expect(recommendMachineSize(light, "standard-2")?.recommended).toBe("standard-1")
    expect(recommendMachineSize(light, "standard-1")).toBeUndefined()

    // Fits current standard-2 well (50% CPU), but would exceed 65% of standard-1 (0.5 vCPU): stay put.
    const rightSized = [
      { cpuMs: 5_000, wallMs: 10_000, peakMemoryBytes: 2_000 * MiB },
      { cpuMs: 5_100, wallMs: 10_000, peakMemoryBytes: 2_000 * MiB },
      { cpuMs: 4_900, wallMs: 10_000, peakMemoryBytes: 2_000 * MiB },
    ]
    expect(recommendMachineSize(rightSized, "standard-2")).toBeUndefined()
  })
})

describe("summarizeWaitStats", () => {
  it("computes p50, p95, max, and countsByReason", () => {
    expect(summarizeWaitStats([])).toEqual({
      count: 0, p50Ms: 0, p95Ms: 0, maxMs: 0,
      countsByReason: { cap: 0, capacity: 0, rest: 0, lock: 0, approval: 0, dependency: 0 },
    })

    const summary = summarizeWaitStats([
      { reason: "capacity", waitMs: 100, at: 1 },
      { reason: "capacity", waitMs: 200, at: 2 },
      { reason: "lock", waitMs: 300, at: 3 },
      { reason: "rest", waitMs: 1_000, at: 4 },
    ])
    expect(summary.count).toBe(4)
    expect(summary.p50Ms).toBe(200)
    expect(summary.p95Ms).toBe(1_000)
    expect(summary.maxMs).toBe(1_000)
    expect(summary.countsByReason.capacity).toBe(2)
    expect(summary.countsByReason.lock).toBe(1)
    expect(summary.countsByReason.rest).toBe(1)
  })
})

describe("estimateCostUsd", () => {
  it("returns 0 for non-positive or non-finite durations and scales linearly otherwise", () => {
    const machine = { cpu: 1, memoryMiB: 6144, diskMiB: 12000 }
    expect(estimateCostUsd(machine, 0)).toBe(0)
    expect(estimateCostUsd(machine, -100)).toBe(0)
    expect(estimateCostUsd(machine, Number.NaN)).toBe(0)
    const oneMin = estimateCostUsd(machine, 60_000)
    const twoMin = estimateCostUsd(machine, 120_000)
    expect(oneMin).toBeGreaterThan(0)
    expect(twoMin).toBeCloseTo(oneMin * 2, 5)
  })
})
