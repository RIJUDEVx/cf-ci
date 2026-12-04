#!/usr/bin/env node
/**
 * Folds the BENCH_CI lines from a `bench-ci` run into the cf-ci runner record.
 *
 * The three workloads that make up runnersbench's CI job run in parallel on separate 4-vCPU
 * containers (cf-ci's horizontal scaling). Each job uses upstream's BENCH_ONLY selector, so the
 * vendored suite is unchanged. The CI job time is the slowest of the three measured workloads in
 * a sample — the parallel equivalent of runnersbench's sum of the same three sequential workloads.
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
  lint: "posthog_lint",
  compile_redis: "compile_redis",
  posthog_lint: "posthog_lint",
  zod_test: "zod_test",
}

export function collectCi(log) {
  const samples = new Map()
  const shards = new Map()
  for (const line of log.split("\n")) {
    const job = line.match(/bench-ci\/(ci-[\w-]+)\//)?.[1]
    const sample = job?.match(/-(\d+)$/)?.[1]
    if (sample === undefined) continue
    if (job.startsWith("ci-lint-") || job.startsWith("ci-type-")) {
      const payload = line.match(/BENCH_PH (\{.*\})/)
      if (!payload) continue
      const { mode, seconds } = JSON.parse(payload[1])
      if (typeof seconds !== "number" || !Number.isFinite(seconds)) continue
      const key = `posthog:${mode}:${sample}`
      if (!shards.has(key)) shards.set(key, [])
      shards.get(key).push(seconds)
      continue
    }
    if (job.startsWith("ci-zod-")) {
      const payload = line.match(/BENCH_ZOD (\{.*\})/)
      if (!payload) continue
      const { seconds } = JSON.parse(payload[1])
      if (typeof seconds !== "number" || !Number.isFinite(seconds)) continue
      if (!shards.has(sample)) shards.set(sample, [])
      shards.get(sample).push(seconds)
      continue
    }
    const payload = line.match(/BENCH_CI (\{.*\})/)
    if (!payload) continue
    const workload = job.match(/^ci-([\w]+)-\d+$/)?.[1]
    const key = KEY[workload]
    if (key === undefined) continue
    const { benchmarks = {} } = JSON.parse(payload[1])
    const seconds = benchmarks[SOURCE[workload]]?.seconds ?? benchmarks[key]?.seconds ?? benchmarks[workload]?.seconds
    if (typeof seconds !== "number" || !Number.isFinite(seconds)) continue
    if (!samples.has(sample)) samples.set(sample, {})
    samples.get(sample)[key] = seconds
  }
  // Shards run simultaneously on separate machines; the suite is as slow as its slowest shard.
  for (const [key, values] of shards) {
    const metric = key.startsWith("posthog:") ? KEY[key.split(":")[1]] : "zod_test"
    const sample = key.startsWith("posthog:") ? key.split(":")[2] : key
    if (metric === undefined) continue
    if (!samples.has(sample)) samples.set(sample, {})
    samples.get(sample)[metric] = Math.max(...values)
  }
  const required = [...new Set(Object.values(KEY))]
  return [...samples.values()].filter((s) => required.every((key) => typeof s[key] === "number"))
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
  const jobTimes = samples.map((s) => Math.max(...keys.map((k) => s[k])))
  medians.ci_job = median(jobTimes)
  ranges.ci_job = [Math.min(...jobTimes), Math.max(...jobTimes)]
  if (typeof pricePerMinute === "number" && Number.isFinite(pricePerMinute)) {
    const cost = (seconds) => (pricePerMinute * Math.ceil(seconds)) / 60
    medians.ci_cost = cost(medians.ci_job)
    ranges.ci_cost = ranges.ci_job.map(cost)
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
  if (samples.length === 0) throw new Error("no complete BENCH_CI samples found in " + logPath)
  const cfci = JSON.parse(readFileSync(cfciPath, "utf8"))
  const { medians, ranges, jobTimes } = summarize(samples, cfci.price_per_minute)
  const next = {
    ...cfci,
    medians: { ...cfci.medians, ...medians },
    ranges: { ...cfci.ranges, ...ranges },
    sample_count: samples.length,
  }
  writeFileSync(cfciPath, `${JSON.stringify(next, null, 2)}\n`)
  console.log(`samples ${samples.length}, ci_job ${medians.ci_job.toFixed(3)} s, cost $${medians.ci_cost.toFixed(4)}`)
  console.log("job wall times:", jobTimes.map((t) => t.toFixed(3)).join(", "))
  console.log("updated", cfciPath)
}

if (process.argv[1] && process.argv[1].endsWith("ci-result.mjs")) main()
