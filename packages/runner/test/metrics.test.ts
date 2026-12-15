import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { cpus } from "node:os"
import { afterEach, expect, it } from "vitest"
import { diffResourceSnapshot, readAvailableCores, readResourceSnapshot, type ResourceSnapshot } from "../src/metrics.ts"

// Failures this file is written to catch, in order of harm:
// 1. A cgroup number is misparsed (wrong unit, NaN, negative) and flows into a CPU/memory metric that silently lies.
// 2. A missing or malformed cgroup file throws instead of degrading to a lower-precision source; `readResourceSnapshot` must never throw.
// 3. cgroup v2 vs v1 misdetection: a v1 machine is read as v2 (or vice versa) and memory/CPU are reported from the wrong files.
// 4. `diffResourceSnapshot` reports negative deltas or loses peak memory, so per-step usage is garbage.
// 5. `readAvailableCores` reads a CPU quota wrong (e.g. `max`, `-1`, malformed) and over/under-schedules work instead of falling back to `os.cpus().length`.

const scratches: Array<string> = []
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "cf-ci-metrics-"))
  scratches.push(dir)
  return dir
}
afterEach(() => {
  while (scratches.length > 0) {
    const dir = scratches.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function write(root: string, name: string, contents: string): void {
  const path = join(root, name)
  mkdirSync(join(path, ".."), { recursive: true })
  writeFileSync(path, contents)
}

const PROC_CPU_STAT = `usage_usec 123456
user_usec 100000
system_usec 23456
nice_usec 0
`

it("reads cgroup v2 cpu.stat and memory.peak", async () => {
  const root = scratch()
  write(root, "cpu.stat", PROC_CPU_STAT)
  write(root, "memory.peak", "9999\n")
  write(root, "memory.current", "1111\n")

  const snap = await readResourceSnapshot({ cgroupRoot: root })
  expect(snap.source).toBe("cgroup2")
  expect(snap.cpuUsec).toBe(123456)
  expect(snap.userUsec).toBe(100000)
  expect(snap.systemUsec).toBe(23456)
  // memory.peak wins over memory.current
  expect(snap.memoryPeakBytes).toBe(9999)
})

it("falls back to memory.current when cgroup v2 memory.peak is absent", async () => {
  const root = scratch()
  write(root, "cpu.stat", PROC_CPU_STAT)
  write(root, "memory.current", "4242\n")

  const snap = await readResourceSnapshot({ cgroupRoot: root })
  expect(snap.source).toBe("cgroup2")
  expect(snap.memoryPeakBytes).toBe(4242)
})

it("reads cgroup v1 cpuacct and memory.max_usage_in_bytes", async () => {
  const root = scratch()
  // v2 absent
  write(root, "cpuacct/cpuacct.usage", "1000000\n") // nanoseconds -> /1000
  write(root, "cpuacct/cpuacct.stat", "user 1000\nsystem 500\n")
  write(root, "memory/memory.max_usage_in_bytes", "8192\n")

  const snap = await readResourceSnapshot({ cgroupRoot: root })
  expect(snap.source).toBe("cgroup1")
  expect(snap.cpuUsec).toBe(1000)
  expect(snap.userUsec).toBe(1000)
  expect(snap.systemUsec).toBe(500)
  expect(snap.memoryPeakBytes).toBe(8192)
})

it("falls back to the process source when cgroups are absent and never throws", async () => {
  const root = scratch()
  const snap = await readResourceSnapshot({ cgroupRoot: root })
  expect(snap.source).toBe("process")
  expect(snap.cpuUsec).toBeGreaterThanOrEqual(0)
  expect(snap.memoryPeakBytes).toBeGreaterThanOrEqual(0)

  // A root that does not exist at all must not throw.
  const missing = await readResourceSnapshot({ cgroupRoot: join(root, "nope") })
  expect(missing.source).toBe("process")

  // No options: on a non-Linux machine the source is process; on Linux it
  // reads the host cgroups when they exist. Either way it must not throw.
  const bare = await readResourceSnapshot()
  if (process.platform === "linux") expect(["process", "cgroup2"]).toContain(bare.source)
  else expect(bare.source).toBe("process")
})

it("clamps malformed or negative cgroup numbers to >= 0 without dropping the source", async () => {
  const root = scratch()
  write(root, "cpu.stat", "usage_usec not-a-number\nuser_usec -999\nsystem_usec garbage\n")
  write(root, "memory.peak", "junk\n")

  const snap = await readResourceSnapshot({ cgroupRoot: root })
  expect(snap.source).toBe("cgroup2")
  expect(Number.isFinite(snap.cpuUsec)).toBe(true)
  expect(Number.isFinite(snap.userUsec)).toBe(true)
  expect(Number.isFinite(snap.systemUsec)).toBe(true)
  expect(Number.isFinite(snap.memoryPeakBytes)).toBe(true)
  expect(snap.cpuUsec).toBeGreaterThanOrEqual(0)
  expect(snap.userUsec).toBeGreaterThanOrEqual(0)
  expect(snap.systemUsec).toBeGreaterThanOrEqual(0)
  expect(snap.memoryPeakBytes).toBeGreaterThanOrEqual(0)
})

it("clamps malformed or negative cgroup v1 numbers to >= 0", async () => {
  const root = scratch()
  write(root, "cpuacct/cpuacct.usage", "-5\n")
  write(root, "cpuacct/cpuacct.stat", "user junk\nsystem -1\n")
  write(root, "memory/memory.max_usage_in_bytes", "not-a-number\n")

  const snap = await readResourceSnapshot({ cgroupRoot: root })
  expect(snap.source).toBe("cgroup1")
  expect(Number.isFinite(snap.cpuUsec)).toBe(true)
  expect(snap.cpuUsec).toBeGreaterThanOrEqual(0)
  expect(snap.userUsec).toBeGreaterThanOrEqual(0)
  expect(snap.systemUsec).toBeGreaterThanOrEqual(0)
  expect(snap.memoryPeakBytes).toBeGreaterThanOrEqual(0)
})

const base: ResourceSnapshot = { cpuUsec: 1000, userUsec: 600, systemUsec: 400, memoryPeakBytes: 1024, source: "process" }

it("diffResourceSnapshot computes non-negative rounded milliseconds and keeps peak memory", () => {
  const after: ResourceSnapshot = { cpuUsec: 4500, userUsec: 2600, systemUsec: 1900, memoryPeakBytes: 2048, source: "process" }
  const delta = diffResourceSnapshot(base, after)
  expect(delta.cpuMs).toBe(3.5)
  expect(delta.userMs).toBe(2)
  expect(delta.systemMs).toBe(1.5)
  expect(delta.peakMemoryBytes).toBe(2048)
})

it("diffResourceSnapshot clamps negative deltas to 0 and keeps the earlier peak", () => {
  // after ran less CPU and saw a lower peak than before (e.g. counters reset); nothing may go negative.
  const after: ResourceSnapshot = { cpuUsec: 1, userUsec: 1, systemUsec: 1, memoryPeakBytes: 1, source: "process" }
  const delta = diffResourceSnapshot(base, after)
  expect(delta.cpuMs).toBe(0)
  expect(delta.userMs).toBe(0)
  expect(delta.systemMs).toBe(0)
  expect(delta.peakMemoryBytes).toBe(1024)
})

it("diffResourceSnapshot rounds sub-microsecond noise", () => {
  const before: ResourceSnapshot = { ...base, cpuUsec: 0, userUsec: 0, systemUsec: 0 }
  const after: ResourceSnapshot = { ...base, cpuUsec: 3, userUsec: 3, systemUsec: 0, memoryPeakBytes: 0 }
  const delta = diffResourceSnapshot(before, after)
  expect(delta.cpuMs).toBe(0)
  expect(delta.userMs).toBe(0)
  expect(Object.values(delta).every((n) => Number.isFinite(n) && n >= 0)).toBe(true)
})

it("readAvailableCores reads cgroup v2 cpu.max quota/period", async () => {
  const root = scratch()
  write(root, "cpu.max", "400000 100000\n")
  expect(await readAvailableCores({ cgroupRoot: root })).toBe(4)
})

it("readAvailableCores falls back when cgroup v2 cpu.max is unlimited or malformed", async () => {
  const root = scratch()
  write(root, "cpu.max", "max 100000\n")
  expect(await readAvailableCores({ cgroupRoot: root })).toBe(cpus().length)
})

it("readAvailableCores reads cgroup v1 cpu.cfs_quota_us / cpu.cfs_period_us", async () => {
  const root = scratch()
  write(root, "cpu/cpu.cfs_quota_us", "200000\n")
  write(root, "cpu/cpu.cfs_period_us", "100000\n")
  expect(await readAvailableCores({ cgroupRoot: root })).toBe(2)
})

it("readAvailableCores falls back to os.cpus().length for no-limit, malformed, or missing quota", async () => {
  const root = scratch()
  // cgroup v1 no-limit sentinel is -1
  write(root, "cpu/cpu.cfs_quota_us", "-1\n")
  write(root, "cpu/cpu.cfs_period_us", "100000\n")
  expect(await readAvailableCores({ cgroupRoot: root })).toBe(cpus().length)

  const malformed = scratch()
  write(malformed, "cpu.max", "not-a-quota also-not\n")
  expect(await readAvailableCores({ cgroupRoot: malformed })).toBe(cpus().length)

  // nothing present at all
  expect(await readAvailableCores({ cgroupRoot: scratch() })).toBe(cpus().length)
  expect(await readAvailableCores()).toBe(cpus().length)
})
