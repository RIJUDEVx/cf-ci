#!/usr/bin/env node
/**
 * Builds bench/page/data.json: the runnersbench dataset with cf-ci appended as one runner.
 *
 * The page itself (bench/page/) is a byte-for-byte copy of runnersbench's site; this script
 * is the only cf-ci addition. Re-run it after a nightly run or when runnersbench publishes
 * new data:
 *
 *   node bench/harness/page.mjs
 *   node bench/harness/page.mjs --source ./runnersbench-data.json
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_SOURCE = "https://runnersbench.com/data.json"
const DEFAULT_CFCI = resolve(HERE, "../cf-ci.json")
const DEFAULT_OUTPUT = resolve(HERE, "../page/data.json")

const finite = (value) => (typeof value === "number" && Number.isFinite(value) ? value : undefined)

/**
 * Prices measured durations the way runnersbench does: price per minute × billed seconds / 60,
 * rounding up to the billing increment (1 s for Cloudflare Containers). The full CI job needs
 * the Redis build, PostHog lint and Zod tests; until all three are measured, no ci_job is
 * published, and the cost prices the measured Redis build (runnersbench's old `redis_cost`).
 */
export function deriveCostFields(runner) {
  const price = finite(runner?.price_per_minute)
  const medians = runner?.medians ?? {}
  // A fanned-out run prices every machine it started; never overwrite that with a one-machine estimate.
  const explicit = finite(medians.ci_cost)
  if (explicit !== undefined) {
    const range = runner?.ranges?.ci_cost
    return { medians: { ci_cost: explicit }, ranges: Array.isArray(range) ? { ci_cost: range } : {} }
  }
  const jobSeconds = finite(medians.ci_job)
  const seconds = jobSeconds ?? finite(medians.redis_build)
  if (price === undefined || seconds === undefined) return { medians: {}, ranges: {} }
  const cost = (value) => (price * Math.ceil(value)) / 60
  const range = runner?.ranges?.[jobSeconds !== undefined ? "ci_job" : "redis_build"]
  return {
    medians: { ci_cost: cost(seconds) },
    ranges: Array.isArray(range) && range.length === 2 ? { ci_cost: range.map(cost) } : {},
  }
}

/** Fills every metric with null when cf-ci has no measurement, so the site's sorters never see undefined. */
export function mergeCfci(data, cfci) {
  const medians = { ...(cfci.medians ?? {}) }
  for (const metric of data.metrics ?? []) {
    if (!(metric.key in medians)) medians[metric.key] = null
  }
  const derived = deriveCostFields({ ...cfci, medians })
  Object.assign(medians, derived.medians)
  const ranges = { ...(cfci.ranges ?? {}), ...derived.ranges }
  const runner = { ...cfci, medians, ranges }
  const runners = (data.runners ?? []).filter((r) => r.provider !== runner.provider)
  return {
    ...data,
    runners: [runner, ...runners],
    colors: { ...(data.colors ?? {}), [runner.provider]: "#f38020" },
  }
}

async function loadSource(source, fallback) {
  if (/^https?:\/\//.test(source)) {
    try {
      const response = await fetch(source)
      if (!response.ok) throw new Error(`${source} answered ${response.status}`)
      return await response.json()
    } catch (error) {
      if (!fallback || !existsSync(fallback)) throw error
      console.warn(`could not fetch ${source} (${error.message}); rebuilding from ${fallback}`)
      source = fallback
    }
  }
  return JSON.parse(readFileSync(source, "utf8"))
}

function parseArgs(argv) {
  const options = { source: DEFAULT_SOURCE, cfci: DEFAULT_CFCI, output: DEFAULT_OUTPUT, fallback: DEFAULT_OUTPUT }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--source") options.source = argv[++i]
    else if (arg === "--cf-ci") options.cfci = resolve(argv[++i])
    else if (arg === "--output") options.output = resolve(argv[++i])
    else if (arg === "--fallback") options.fallback = resolve(argv[++i])
    else if (arg === "--help" || arg === "-h") {
      console.log("Usage: page.mjs [--source URL|FILE] [--cf-ci FILE] [--output FILE] [--fallback FILE]")
      process.exit(0)
    } else throw new Error(`unknown flag: ${arg}`)
  }
  return options
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const data = await loadSource(options.source, options.fallback)
  const cfci = JSON.parse(readFileSync(options.cfci, "utf8"))
  writeFileSync(options.output, `${JSON.stringify(mergeCfci(data, cfci), null, 1)}\n`)
  console.log(`wrote ${options.output} (${data.runners?.length ?? 0} runners + ${cfci.provider})`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message)
    process.exit(1)
  })
}
