import { readFile } from "node:fs/promises"
import { cpus } from "node:os"
import { join } from "node:path"

/**
 * CPU usage (microseconds) and peak memory (bytes) of this container/process, read from the least-wrong source.
 * cgroup v2 first, then cgroup v1, then `process.cpuUsage` + `process.resourceUsage().maxRSS`. Never throws.
 */
export interface ResourceSnapshot {
  readonly cpuUsec: number
  readonly userUsec: number
  readonly systemUsec: number
  readonly memoryPeakBytes: number
  readonly source: "cgroup2" | "cgroup1" | "process"
}

/** Usage between two snapshots; `peakMemoryBytes` is the peak seen in either. */
export interface ResourceDelta {
  readonly cpuMs: number
  readonly userMs: number
  readonly systemMs: number
  readonly peakMemoryBytes: number
}

/** Where cgroups are mounted on Linux. Overridable for tests. */
const CGROUP_ROOT = "/sys/fs/cgroup"

export async function readResourceSnapshot(options?: { readonly cgroupRoot?: string }): Promise<ResourceSnapshot> {
  try {
    const root = options?.cgroupRoot ?? CGROUP_ROOT
    // On Linux read real cgroups; a passed cgroupRoot forces the attempt on any platform (tests).
    if (process.platform === "linux" || options?.cgroupRoot !== undefined) {
      const cgroup2 = await readCgroup2(root)
      if (cgroup2 !== undefined) return cgroup2
      const cgroup1 = await readCgroup1(root)
      if (cgroup1 !== undefined) return cgroup1
    }
  } catch {
    // Cgroups unavailable or unreadable: fall through to process accounting.
  }
  return processSnapshot()
}

export function diffResourceSnapshot(before: ResourceSnapshot, after: ResourceSnapshot): ResourceDelta {
  return {
    cpuMs: msBetween(before.cpuUsec, after.cpuUsec),
    userMs: msBetween(before.userUsec, after.userUsec),
    systemMs: msBetween(before.systemUsec, after.systemUsec),
    peakMemoryBytes: Math.max(clampNonNegative(before.memoryPeakBytes), clampNonNegative(after.memoryPeakBytes)),
  }
}

/** CPU cores available: cgroup v2 `cpu.max`, cgroup v1 `cpu.cfs_quota_us`/`cpu.cfs_period_us`, else `os.cpus().length`. */
export async function readAvailableCores(options?: { readonly cgroupRoot?: string }): Promise<number> {
  try {
    const root = options?.cgroupRoot ?? CGROUP_ROOT
    if (process.platform === "linux" || options?.cgroupRoot !== undefined) {
      const cpuMax = await readText(join(root, "cpu.max"))
      if (cpuMax !== undefined) {
        const fromV2 = parseCpuMax(cpuMax)
        if (fromV2 !== undefined) return fromV2
      }
      const quota = await readFirstText([join(root, "cpu", "cpu.cfs_quota_us"), join(root, "cpu.cfs_quota_us")])
      const period = await readFirstText([join(root, "cpu", "cpu.cfs_period_us"), join(root, "cpu.cfs_period_us")])
      const fromV1 = quota === undefined || period === undefined ? undefined : quotaPeriod(quota, period)
      if (fromV1 !== undefined) return fromV1
    }
  } catch {
    // Fall through to os.cpus().
  }
  return Math.max(1, cpus().length)
}

// --- cgroup v2 ---

async function readCgroup2(root: string): Promise<ResourceSnapshot | undefined> {
  const stat = await readText(join(root, "cpu.stat"))
  if (stat === undefined) return undefined
  const fields = parseKeyedNumbers(stat)
  // A readable cpu.stat without usage_usec is not a cgroup v2 accounting file.
  if (!fields.has("usage_usec")) return undefined
  const cpuUsec = fields.get("usage_usec") ?? 0
  const userUsec = fields.get("user_usec") ?? 0
  const systemUsec = fields.get("system_usec") ?? 0
  const memoryPeakBytes = await readCgroup2Memory(root)
  return { cpuUsec, userUsec, systemUsec, memoryPeakBytes, source: "cgroup2" }
}

async function readCgroup2Memory(root: string): Promise<number> {
  const peak = await readText(join(root, "memory.peak"))
  if (peak !== undefined) return parseClampedNumber(peak)
  const current = await readText(join(root, "memory.current"))
  if (current !== undefined) return parseClampedNumber(current)
  return 0
}

// --- cgroup v1 ---

async function readCgroup1(root: string): Promise<ResourceSnapshot | undefined> {
  const usage = await readText(join(root, "cpuacct", "cpuacct.usage"))
  if (usage === undefined) return undefined
  // cpuacct.usage is nanoseconds; snapshots are microseconds.
  const cpuUsec = parseClampedNumber(usage) / 1000
  const stat = await readText(join(root, "cpuacct", "cpuacct.stat"))
  const fields = stat === undefined ? new Map<string, number>() : parseKeyedNumbers(stat)
  const userUsec = fields.get("user") ?? 0
  const systemUsec = fields.get("system") ?? 0
  const memory = await readText(join(root, "memory", "memory.max_usage_in_bytes"))
  const memoryPeakBytes = memory === undefined ? 0 : parseClampedNumber(memory)
  return { cpuUsec, userUsec, systemUsec, memoryPeakBytes, source: "cgroup1" }
}

// --- process fallback ---

function processSnapshot(): ResourceSnapshot {
  let userUsec = 0
  let systemUsec = 0
  try {
    const usage = process.cpuUsage()
    userUsec = clampNonNegative(usage.user)
    systemUsec = clampNonNegative(usage.system)
  } catch {
    // No process accounting; zeros.
  }
  let memoryPeakBytes = 0
  try {
    memoryPeakBytes = clampNonNegative(process.resourceUsage().maxRSS * 1024)
  } catch {
    try {
      memoryPeakBytes = clampNonNegative(process.memoryUsage.rss())
    } catch {
      memoryPeakBytes = 0
    }
  }
  return { cpuUsec: userUsec + systemUsec, userUsec, systemUsec, memoryPeakBytes, source: "process" }
}

// --- parsing helpers (malformed or negative input clamps to 0, never NaN/Infinity, never throws) ---

function clampNonNegative(n: number): number {
  return Number.isFinite(n) && n > 0 ? n : 0
}

function parseClampedNumber(raw: string | undefined): number {
  if (raw === undefined) return 0
  const trimmed = raw.trim()
  if (trimmed === "") return 0
  return clampNonNegative(Number(trimmed))
}

/** `key value` lines; unknown keys kept, keys without a number clamped to 0. */
function parseKeyedNumbers(text: string): ReadonlyMap<string, number> {
  const map = new Map<string, number>()
  for (const line of text.split("\n")) {
    const trimmed = line.trim()
    if (trimmed === "") continue
    const space = trimmed.search(/\s/)
    if (space === -1) {
      map.set(trimmed, 0)
      continue
    }
    map.set(trimmed.slice(0, space), parseClampedNumber(trimmed.slice(space + 1)))
  }
  return map
}

/** `<quota> <period>`, e.g. `400000 100000` -> 4. `max`/no-limit/malformed/`<=0` -> undefined. */
function parseCpuMax(text: string): number | undefined {
  const parts = text.trim().split(/\s+/)
  if (parts.length < 2) return undefined
  const quota = parts[0]
  const period = parts[1]
  if (quota === undefined || period === undefined || quota === "max") return undefined
  return quotaPeriod(quota, period)
}

/** quota/period as cores; no-limit (`-1`, `0`, malformed, `<=0`) -> undefined. */
function quotaPeriod(quotaRaw: string, periodRaw: string): number | undefined {
  const quota = Number(quotaRaw.trim())
  const period = Number(periodRaw.trim())
  if (!Number.isFinite(quota) || !Number.isFinite(period)) return undefined
  if (quota <= 0 || period <= 0) return undefined
  return quota / period
}

function msBetween(beforeUsec: number, afterUsec: number): number {
  const deltaUsec = clampNonNegative(clampNonNegative(afterUsec) - clampNonNegative(beforeUsec))
  return round2(deltaUsec / 1000)
}

function round2(n: number): number {
  if (!Number.isFinite(n)) return 0
  return Math.max(0, Math.round((n + Number.EPSILON) * 100) / 100)
}

// --- file reading (never throws) ---

async function readText(path: string): Promise<string | undefined> {
  return readFile(path, "utf8").catch(() => undefined)
}

async function readFirstText(paths: ReadonlyArray<string>): Promise<string | undefined> {
  for (const path of paths) {
    const text = await readText(path)
    if (text !== undefined) return text
  }
  return undefined
}
