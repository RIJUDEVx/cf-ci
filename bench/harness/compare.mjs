#!/usr/bin/env node
/**
 * Summarize cf-ci benchmark results and compare them with runnersbench data.json.
 *
 * Accepts one `bench/runnersbench/run.py` result, a `{ samples: [...] }` collection, or a
 * nightly report with `medians`. Cache, Docker, and queue timings come from `extra` when the
 * separate cf-ci pipelines measured them.
 *
 * Usage:
 *   node bench/harness/compare.mjs results.json [runnersbench-data.json]
 */
import { readFileSync } from "node:fs"
import { median, metricsFromResult } from "./nightly.mjs"

const METRICS = [
  { key: "ci_job", label: "CI job (s)", lower: true, format: "s" },
  { key: "ci_cost", label: "$ per CI job", lower: true, format: "usd" },
  { key: "zod_test", label: "Zod tests (s)", lower: true, format: "s" },
  { key: "posthog_typecheck", label: "PostHog type check (s)", lower: true, format: "s" },
  { key: "posthog_lint", label: "PostHog lint (s)", lower: true, format: "s" },
  { key: "redis_build", label: "Redis build (s)*", lower: true, format: "s" },
  { key: "docker_cold", label: "Docker build cold (s)*", lower: true, format: "s" },
  { key: "docker_cached", label: "Docker build cached (s)*", lower: true, format: "s" },
  { key: "queue", label: "Queue (s)", lower: true, format: "s" },
  { key: "cache_restore", label: "Cache restore 1 GB (s)", lower: true, format: "s" },
  { key: "cache_save", label: "Cache save 1 GB (s)", lower: true, format: "s" },
  { key: "download", label: "Download (MB/s)", lower: false, format: "mbps" },
  { key: "apt_install", label: "Package install (s)", lower: true, format: "s" },
  { key: "cpu_single", label: "CPU 1 thread (events/s)", lower: false, format: "int" },
  { key: "cpu_multi", label: "CPU all threads (events/s)", lower: false, format: "int" },
  { key: "memory", label: "Memory (MiB/s)", lower: false, format: "int" },
  { key: "seq_read", label: "Seq read (MB/s)", lower: false, format: "mbps" },
  { key: "seq_write", label: "Seq write (MB/s)", lower: false, format: "mbps" },
  { key: "rand_read", label: "4k rand read (IOPS)", lower: false, format: "int" },
  { key: "rand_write", label: "4k rand write (IOPS)", lower: false, format: "int" },
  { key: "fsync", label: "fsync writes (/s)", lower: false, format: "int" },
]

const numberFromExtra = (entry) => {
  if (typeof entry === "number") return entry
  if (entry && typeof entry === "object") {
    for (const key of ["seconds", "cold_seconds", "cached_seconds", "value"]) {
      if (typeof entry[key] === "number") return entry[key]
    }
  }
  return undefined
}

const ourValues = (results) => {
  const samples = Array.isArray(results.samples) ? results.samples : results.benchmarks ? [results] : []
  const maps = samples.map(metricsFromResult)
  const flat = { ...(results.medians ?? {}) }
  if (results.extra && typeof results.extra === "object") {
    for (const [key, value] of Object.entries(results.extra)) {
      const values = Array.isArray(value) ? value.map(numberFromExtra) : [numberFromExtra(value)]
      const nums = values.filter((v) => typeof v === "number" && Number.isFinite(v))
      if (nums.length > 0) flat[key] = median(nums)
    }
  }
  return {
    get: (key) => {
      if (typeof flat[key] === "number") return flat[key]
      const values = maps.map((m) => m[key]).filter((v) => typeof v === "number" && Number.isFinite(v))
      return values.length > 0 ? median(values) : undefined
    },
  }
}

const formatValue = (value, format) => {
  if (value === undefined || !Number.isFinite(value)) return "–"
  if (format === "s") return value.toFixed(2)
  if (format === "usd") return `$${value.toFixed(4)}`
  if (format === "mbps") return value >= 100 ? Math.round(value).toLocaleString("en-US") : value.toFixed(1)
  return Math.round(value).toLocaleString("en-US")
}

const isX64FourVcpu = (runner) => {
  const arch = String(runner?.arch ?? "").toLowerCase()
  return (arch === "x64" || arch === "x86_64" || arch === "amd64") && runner?.vcpus === 4
}

const renderTable = (headers, rows) => {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)))
  const pad = (row) => `| ${row.map((cell, i) => cell.padEnd(widths[i])).join(" | ")} |`
  const sep = `| ${widths.map((w) => "-".repeat(w)).join(" | ")} |`
  return [pad(headers), sep, ...rows.map(pad)].join("\n")
}

const main = () => {
  const args = process.argv.slice(2)
  if (args.length === 0 || args[0] === "-h" || args[0] === "--help") {
    console.error("Usage: node bench/harness/compare.mjs <results.json> [runnersbench-data.json]")
    process.exit(args.length === 0 ? 1 : 0)
  }

  const results = JSON.parse(readFileSync(args[0], "utf8"))
  const rbData = args[1] !== undefined ? JSON.parse(readFileSync(args[1], "utf8")) : undefined
  const x64Runners = rbData
    ? (Array.isArray(rbData.runners) ? rbData.runners : []).filter((r) => isX64FourVcpu(r) && r.provider !== "cf-ci")
    : undefined
  const githubRunners = x64Runners?.filter((r) => String(r?.provider ?? "").toLowerCase() === "github")
  const ours = ourValues(results)

  const rows = METRICS.map((metric) => {
    const value = ours.get(metric.key)
    const ourCell = formatValue(value, metric.format)
    if (!x64Runners) return [metric.label, ourCell]

    const fieldValues = x64Runners
      .map((r) => r?.medians?.[metric.key])
      .filter((v) => typeof v === "number" && Number.isFinite(v))
    const fieldMedian = median(fieldValues)
    const githubMedian = median(
      githubRunners.map((r) => r?.medians?.[metric.key]).filter((v) => typeof v === "number" && Number.isFinite(v)),
    )

    let rankCell = "–"
    if (value !== undefined && fieldValues.length > 0) {
      const better = fieldValues.filter((v) => (metric.lower ? v < value : v > value)).length
      rankCell = `${better + 1}/${fieldValues.length + 1}`
    }

    return [
      metric.label,
      ourCell,
      rankCell,
      formatValue(fieldMedian, metric.format),
      formatValue(githubMedian, metric.format),
    ]
  })

  const headers = x64Runners
    ? ["Metric", "Ours", "Rank", "Field median", "GitHub"]
    : ["Metric", "Ours"]

  console.log(renderTable(headers, rows))
  console.log("")
  console.log("* Redis version may differ, and Docker rows build our own test app, not runnersbench's.")
}

main()
