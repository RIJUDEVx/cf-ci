#!/usr/bin/env node
/**
 * Local repeatable nightly benchmark runner (item 4.18).
 *
 * Runs `bench/harness/run.sh` (the vendored runnersbench v6 suite) at least N times
 * (default 3), computes median / min / max / spread for every numeric metric, records
 * `bench/results/<date>.json`, flags regressions vs the latest prior result, and updates
 * local `bench/cf-ci.json` + `bench/page/data.json` (never publishes externally or submits
 * to runnersbench.com).
 */
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { deriveCostFields, mergeCfci } from "./page.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))

/** Exact median of sorted finite numbers. Throws on empty. */
export function median(values) {
  if (values.length === 0) throw new Error("median requires at least one finite value")
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

/** Round to 4 significant decimals to avoid binary float noise in JSON diffs. */
function roundMetric(value) {
  if (!Number.isFinite(value)) return value
  return Math.round(value * 10000) / 10000
}

/** Summarize an array of sample metric maps into median, min, max, spread, and raw values. */
export function summarizeSamples(samples) {
  if (!Array.isArray(samples) || samples.length === 0) {
    throw new Error("at least one sample is required")
  }
  const keys = new Set()
  for (const sample of samples) {
    if (typeof sample !== "object" || sample === null) continue
    for (const [k, v] of Object.entries(sample)) {
      if (typeof v === "number" && Number.isFinite(v)) keys.add(k)
    }
  }
  const summary = {}
  const medians = {}
  for (const key of [...keys].sort()) {
    const vals = []
    for (const sample of samples) {
      const v = sample?.[key]
      if (typeof v === "number" && Number.isFinite(v)) vals.push(v)
    }
    if (vals.length === 0) continue
    const min = Math.min(...vals)
    const max = Math.max(...vals)
    const med = roundMetric(median(vals))
    summary[key] = {
      median: med,
      min: roundMetric(min),
      max: roundMetric(max),
      spread: roundMetric(max - min),
      samples: vals.map(roundMetric),
    }
    medians[key] = med
  }
  return { summary, medians }
}

/** Higher-is-better vs lower-is-better classification matching bench/page/index.html. */
const HIGHER_BETTER = new Set([
  "cpu_single",
  "cpu_multi",
  "memory",
  "seq_read",
  "seq_write",
  "rand_read",
  "rand_write",
  "fsync",
  "download",
])

/** Detects metrics that regressed worse than `maxRegressionPct` against `previous`. */
export function findRegressions(previousMetrics, currentMedians, maxRegressionPct = 15) {
  const regressions = []
  for (const [key, current] of Object.entries(currentMedians)) {
    const prev = previousMetrics?.[key]
    if (typeof prev !== "number" || !Number.isFinite(prev) || prev <= 0) continue
    if (typeof current !== "number" || !Number.isFinite(current)) continue
    const higherBetter = HIGHER_BETTER.has(key) || key.endsWith("_mbps") || key.endsWith("_gbps") || key.endsWith("_iops") || key.endsWith("_ops")
    const changePct = higherBetter
      ? ((prev - current) / prev) * 100
      : ((current - prev) / prev) * 100
    if (changePct > maxRegressionPct) {
      regressions.push({
        metric: key,
        previous: prev,
        current,
        regressionPct: Math.round(changePct * 100) / 100,
      })
    }
  }
  return regressions
}

/** Finds latest prior dated JSON in `resultsDir`, excluding `excludeFile`. */
export function findPreviousResult(resultsDir, excludeFile) {
  if (!existsSync(resultsDir)) return undefined
  const files = readdirSync(resultsDir)
    .filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f) && f !== excludeFile)
    .sort()
  const latest = files.at(-1)
  if (!latest) return undefined
  try {
    const parsed = JSON.parse(readFileSync(join(resultsDir, latest), "utf8"))
    const metrics = parsed.medians ?? parsed.metrics ?? parsed.summary
    return { file: latest, metrics: extractFlatMetrics(metrics) }
  } catch {
    return undefined
  }
}

function extractFlatMetrics(obj) {
  if (!obj || typeof obj !== "object") return {}
  const out = {}
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === "number" && Number.isFinite(v)) out[k] = v
    else if (v && typeof v === "object" && typeof v.median === "number") out[k] = v.median
  }
  return out
}

const at = (obj, ...path) => path.reduce((o, k) => (o === null || o === undefined ? undefined : o[k]), obj)
const finite = (v) => (typeof v === "number" && Number.isFinite(v) ? v : undefined)

/**
 * Flattens a `bench/runnersbench/run.py` result into the page's metric keys.
 * Also accepts an already-flat `{ medians }` or `{ metrics }` document.
 */
export function metricsFromResult(raw) {
  if (!raw || typeof raw !== "object") return {}
  if (raw.medians && typeof raw.medians === "object") return extractFlatMetrics(raw.medians)
  if (raw.metrics && typeof raw.metrics === "object" && !raw.benchmarks) return extractFlatMetrics(raw.metrics)

  const b = raw.benchmarks ?? {}
  const extra = raw.extra ?? {}
  const out = {}
  const put = (key, value) => {
    const n = finite(value)
    if (n !== undefined) out[key] = n
  }

  put("apt_install", at(b, "apt_install", "seconds"))
  put("cpu_single", at(b, "cpu_single", "events_per_second"))
  put("cpu_multi", at(b, "cpu_multi", "events_per_second"))
  put("memory", at(b, "memory", "mib_per_second"))
  put("seq_read", at(b, "disk", "seq_read", "mb_per_second"))
  put("seq_write", at(b, "disk", "seq_write", "mb_per_second"))
  put("rand_read", at(b, "disk", "rand_read", "iops"))
  put("rand_write", at(b, "disk", "rand_write", "iops"))
  put("fsync", at(b, "fsync", "writes_per_second"))
  put("download", at(b, "download", "mb_per_second"))
  put("redis_build", at(b, "compile_redis", "seconds") ?? at(b, "redis_build", "seconds"))
  put("zod_test", at(b, "zod_test", "seconds"))
  put("posthog_lint", at(b, "posthog_lint", "seconds"))
  put("posthog_typecheck", at(b, "posthog_typecheck", "seconds"))
  put("cache_save", at(b, "cache", "save_seconds") ?? extra.cache_save)
  put("cache_restore", at(b, "cache", "restore_seconds") ?? extra.cache_restore)
  put("docker_cold", at(b, "docker", "cold_seconds") ?? extra.docker_cold)
  put("docker_cached", at(b, "docker", "cached_seconds") ?? extra.docker_cached)
  put("queue", extra.queue ?? at(raw, "timing", "queue_seconds"))

  // runnersbench's CI job is the sum of all four workloads, typecheck included.
  const ciJob = ["redis_build", "posthog_lint", "posthog_typecheck", "zod_test"]
    .map((key) => out[key])
    .filter((v) => typeof v === "number")
  if (ciJob.length === 4) out.ci_job = ciJob.reduce((a, b) => a + b, 0)
  const price = finite(at(raw, "spec", "price_per_minute"))
  if (price !== undefined && out.ci_job !== undefined) out.ci_cost = (price * out.ci_job) / 60

  return out
}

/**
 * Writes a nightly report into bench/cf-ci.json and, when present, bench/page/data.json.
 * Strictly local file writes only; never pushes or submits externally.
 */
export function updateLocalData({ cfciPath, dataPath }, report) {
  const updated = []
  if (!existsSync(cfciPath)) return updated

  let cfci
  try {
    cfci = JSON.parse(readFileSync(cfciPath, "utf8"))
  } catch {
    return updated
  }

  const ranges = { ...(cfci.ranges ?? {}) }
  for (const [key, s] of Object.entries(report.summary ?? {})) {
    if (s && typeof s.min === "number" && typeof s.max === "number") ranges[key] = [s.min, s.max]
  }
  const medians = { ...(cfci.medians ?? {}), ...report.medians }
  const derived = deriveCostFields({ ...cfci, medians })
  Object.assign(medians, derived.medians)
  Object.assign(ranges, derived.ranges)
  const next = {
    ...cfci,
    measured_at: report.date ?? report.generatedAt,
    sample_count: report.samplesCount ?? cfci.sample_count,
    medians,
    ranges,
  }
  writeFileSync(cfciPath, `${JSON.stringify(next, null, 2)}\n`)
  updated.push(cfciPath)

  if (dataPath && existsSync(dataPath)) {
    try {
      const data = JSON.parse(readFileSync(dataPath, "utf8"))
      writeFileSync(dataPath, `${JSON.stringify(mergeCfci(data, next), null, 1)}\n`)
      updated.push(dataPath)
    } catch {
      // Leave an unrecognized data.json intact.
    }
  }
  return updated
}

function parseArgs(argv) {
  let samples = 3
  let date = new Date().toISOString().slice(0, 10)
  let runner = join(HERE, "run.sh")
  let resultsDir = join(HERE, "..", "results")
  let cfciPath = join(HERE, "..", "cf-ci.json")
  let dataPath = join(HERE, "..", "page", "data.json")
  let maxRegressionPct = 15
  let allowRegression = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--samples") samples = Number(argv[++i])
    else if (arg === "--date") date = String(argv[++i])
    else if (arg === "--runner") runner = resolve(String(argv[++i]))
    else if (arg === "--results-dir") resultsDir = resolve(String(argv[++i]))
    else if (arg === "--cf-ci") cfciPath = resolve(String(argv[++i]))
    else if (arg === "--data") dataPath = resolve(String(argv[++i]))
    else if (arg === "--page-dir") dataPath = join(resolve(String(argv[++i])), "data.json")
    else if (arg === "--max-regression") maxRegressionPct = Number(argv[++i])
    else if (arg === "--allow-regression") allowRegression = true
    else if (arg === "--help" || arg === "-h") {
      console.log("Usage: nightly.mjs [--samples N>=3] [--date YYYY-MM-DD] [--runner PATH] [--cf-ci FILE] [--data FILE] [--max-regression PCT] [--allow-regression]")
      process.exit(0)
    } else {
      throw new Error(`unknown flag: ${arg}`)
    }
  }
  if (!Number.isInteger(samples) || samples < 3) {
    throw new Error(`nightly requires --samples >= 3 to compute reliable medians/spreads (got ${samples})`)
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error(`--date must be YYYY-MM-DD (got ${date})`)
  }
  return { samples, date, runner, resultsDir, cfciPath, dataPath, maxRegressionPct, allowRegression }
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  mkdirSync(opts.resultsDir, { recursive: true })
  const work = mkdtempSync(join(tmpdir(), "cf-ci-nightly-"))
  const sampleMaps = []
  try {
    for (let i = 0; i < opts.samples; i++) {
      const sampleFile = join(work, `sample-${i + 1}.json`)
      execFileSync(opts.runner, ["--output", sampleFile], {
        stdio: "inherit",
        env: { ...process.env, BENCH_OUT: sampleFile, BENCH_SAMPLE: String(i + 1) },
      })
      const raw = JSON.parse(readFileSync(sampleFile, "utf8"))
      sampleMaps.push(metricsFromResult(raw))
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }

  const { summary, medians } = summarizeSamples(sampleMaps)
  const outName = `${opts.date}.json`
  const outPath = join(opts.resultsDir, outName)
  const previous = findPreviousResult(opts.resultsDir, outName)
  const regressions = previous ? findRegressions(previous.metrics, medians, opts.maxRegressionPct) : []

  const report = {
    date: opts.date,
    generatedAt: new Date().toISOString(),
    samplesCount: opts.samples,
    medians,
    summary,
    rawSamples: sampleMaps,
    ...(previous ? { comparedTo: previous.file, regressions } : {}),
  }
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`)
  const updatedPages = updateLocalData({ cfciPath: opts.cfciPath, dataPath: opts.dataPath }, report)
  console.log(`nightly summary written to ${outPath} (${opts.samples} samples, ${Object.keys(medians).length} metrics)`)
  for (const [k, s] of Object.entries(summary)) {
    console.log(`  ${k}: median=${s.median} (min=${s.min}, max=${s.max}, spread=${s.spread})`)
  }
  if (updatedPages.length > 0) console.log(`updated local data: ${updatedPages.join(", ")}`)
  if (regressions.length > 0) {
    console.error(`REGRESSIONS vs ${previous.file}:`)
    for (const r of regressions) {
      console.error(`  ${r.metric}: ${r.previous} -> ${r.current} (-${r.regressionPct}%)`)
    }
    if (!opts.allowRegression) process.exitCode = 1
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
