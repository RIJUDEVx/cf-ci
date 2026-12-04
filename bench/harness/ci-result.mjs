#!/usr/bin/env node
/**
 * Folds a `bench-ci` run into the cf-ci runner record.
 *
 * Each sample starts eight 4-vCPU jobs: one Redis build, two lint shards, two typecheck shards and
 * three Zod shards. Workloads use adapters that import the untouched vendored run.py. A sharded
 * workload's time is the slowest shard; the CI job is the slowest of Redis, lint, typecheck and Zod
 * (the parallel equivalent of runnersbench's sum of all four).
 *
 * `ci_cost` follows runnersbench's rule (price × measured workload seconds, setup excluded), summed
 * over all eight machines. The real bill, which also pays for every machine's setup, is kept apart
 * as `ci_cost_billed`: other runners' published cost leaves setup out, so it is not comparable.
 *
 * Usage: node bench/harness/ci-result.mjs <log-file> [cf-ci.json]
 */
import { readFileSync, writeFileSync } from "node:fs"

const median = (values) => {
  const sorted = values.filter((v) => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b)
  if (sorted.length === 0) return undefined
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

const KEY = {
  redis: "redis_build",
  lint: "posthog_lint",
  typecheck: "posthog_typecheck",
  compile_redis: "redis_build",
  posthog_lint: "posthog_lint",
  zod_test: "zod_test",
}
const SOURCE = {
  redis: "compile_redis",
  compile_redis: "compile_redis",
}
const EXPECTED = { redis: 1, lint: 2, typecheck: 2, zod: 3 }
const JOB_KEYS = ["redis_build", "posthog_lint", "posthog_typecheck", "zod_test"]

/** Requires every expected job line; a missing shard makes the sample incomplete, not a fast one. */
export function collectCi(log) {
  const samples = new Map()
  const ensure = (sample) => {
    if (!samples.has(sample)) samples.set(sample, { metrics: {}, counts: {}, walls: [], work: 0 })
    return samples.get(sample)
  }
  const add = (sample, source, metric, seconds, wall) => {
    const s = ensure(sample)
    s.counts[source] = (s.counts[source] ?? 0) + 1
    s.work += seconds
    if (typeof s.metrics[metric] !== "number" || seconds > s.metrics[metric]) s.metrics[metric] = seconds
    if (typeof wall === "number" && Number.isFinite(wall)) s.walls.push(wall)
  }
  for (const line of log.split("\n")) {
    const job = line.match(/bench-ci\/(ci-[\w-]+)\//)?.[1]
    const sample = job?.match(/-(\d+)$/)?.[1]
    if (sample === undefined) continue
    if (job.startsWith("ci-lint-") || job.startsWith("ci-type-")) {
      const payload = line.match(/BENCH_PH (\{.*\})/)
      if (!payload) continue
      const r = JSON.parse(payload[1])
      if (typeof r.seconds !== "number" || !Number.isFinite(r.seconds)) continue
      add(sample, r.mode, KEY[r.mode], r.seconds, r.wall_seconds)
      continue
    }
    if (job.startsWith("ci-zod-")) {
      const payload = line.match(/BENCH_ZOD (\{.*\})/)
      if (!payload) continue
      const r = JSON.parse(payload[1])
      if (typeof r.seconds !== "number" || !Number.isFinite(r.seconds)) continue
      add(sample, "zod", "zod_test", r.seconds, r.wall_seconds)
      continue
    }
    const payload = line.match(/BENCH_CI (\{.*\})/)
    if (!payload) continue
    const workload = job.match(/^ci-([\w]+)-\d+$/)?.[1]
    if (workload === undefined || SOURCE[workload] === undefined) continue
    const r = JSON.parse(payload[1])
    const { benchmarks = {} } = r
    const seconds = benchmarks[SOURCE[workload]]?.seconds ?? benchmarks[KEY[workload]]?.seconds
    if (typeof seconds !== "number" || !Number.isFinite(seconds)) continue
    const wall = typeof r.wall_seconds === "number" ? r.wall_seconds
      : r.finished_at !== undefined && r.started_at !== undefined
        ? (Date.parse(r.finished_at) - Date.parse(r.started_at)) / 1000 : undefined
    add(sample, "redis", "redis_build", seconds, wall)
  }
  const complete = [...samples.entries()].filter(([, s]) =>
    Object.entries(EXPECTED).every(([source, count]) => s.counts[source] === count) && s.walls.length === 8,
  )
  return complete.map(([, s]) => ({ ...s.metrics, _walls: s.walls, _work: s.work }))
}

export function summarize(samples, pricePerMinute) {
  const keys = [...new Set(Object.values(KEY))]
  const medians = {}
  const ranges = {}
  for (const key of keys) {
    const values = samples.map((s) => s[key])
    medians[key] = median(values)
    ranges[key] = [Math.min(...values), Math.max(...values)]
  }
  const jobTimes = samples.map((s) => Math.max(...JOB_KEYS.map((k) => s[k])))
  medians.ci_job = median(jobTimes)
  ranges.ci_job = [Math.min(...jobTimes), Math.max(...jobTimes)]
  if (typeof pricePerMinute === "number" && Number.isFinite(pricePerMinute)) {
    const cost = (seconds) => (pricePerMinute * Math.ceil(seconds)) / 60
    // Comparable: every machine's measured workload seconds, priced the way runnersbench prices one.
    const costs = samples.map((s) => cost(s._work))
    medians.ci_cost = median(costs)
    ranges.ci_cost = [Math.min(...costs), Math.max(...costs)]
    // Actual bill: every machine's wall time, setup included.
    const billed = samples.map((s) => cost(s._walls.reduce((total, wall) => total + wall, 0)))
    medians.ci_cost_billed = median(billed)
    ranges.ci_cost_billed = [Math.min(...billed), Math.max(...billed)]
  }
  return { medians, ranges, jobTimes }
}

function main() {
  const [logPath, cfciPath = "bench/cf-ci.json"] = process.argv.slice(2)
  if (!logPath) {
    console.error("Usage: node bench/harness/ci-result.mjs <log-file> [cf-ci.json]")
    process.exit(1)
  }
  const samples = collectCi(readFileSync(logPath, "utf8"))
  if (samples.length === 0) throw new Error("no complete 8-job BENCH_CI samples found in " + logPath)
  const cfci = JSON.parse(readFileSync(cfciPath, "utf8"))
  const { medians, ranges, jobTimes } = summarize(samples, cfci.price_per_minute)
  const next = {
    ...cfci,
    medians: { ...cfci.medians, ...medians },
    ranges: { ...cfci.ranges, ...ranges },
    sample_count: samples.length,
  }
  writeFileSync(cfciPath, `${JSON.stringify(next, null, 2)}\n`)
  console.log(
    `samples ${samples.length}, ci_job ${medians.ci_job.toFixed(3)} s, cost $${medians.ci_cost.toFixed(4)} comparable,` +
      ` $${medians.ci_cost_billed.toFixed(4)} billed (8 machines)`,
  )
  console.log("job wall times:", jobTimes.map((t) => t.toFixed(3)).join(", "))
  console.log("updated", cfciPath)
}

if (process.argv[1] && process.argv[1].endsWith("ci-result.mjs")) main()
