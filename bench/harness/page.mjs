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
import { readFileSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_SOURCE = "https://runnersbench.com/data.json"
const DEFAULT_CFCI = resolve(HERE, "../cf-ci.json")
const DEFAULT_OUTPUT = resolve(HERE, "../page/data.json")

/** Fills every metric with null when cf-ci has no measurement, so the site's sorters never see undefined. */
export function mergeCfci(data, cfci) {
  const medians = { ...(cfci.medians ?? {}) }
  for (const metric of data.metrics ?? []) {
    if (!(metric.key in medians)) medians[metric.key] = null
  }
  const runner = { ...cfci, medians }
  const runners = (data.runners ?? []).filter((r) => r.provider !== runner.provider)
  return {
    ...data,
    runners: [...runners, runner],
    colors: { ...(data.colors ?? {}), [runner.provider]: "#f38020" },
  }
}

async function loadSource(source) {
  if (/^https?:\/\//.test(source)) {
    const response = await fetch(source)
    if (!response.ok) throw new Error(`${source} answered ${response.status}`)
    return response.json()
  }
  return JSON.parse(readFileSync(source, "utf8"))
}

function parseArgs(argv) {
  const options = { source: DEFAULT_SOURCE, cfci: DEFAULT_CFCI, output: DEFAULT_OUTPUT }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--source") options.source = argv[++i]
    else if (arg === "--cf-ci") options.cfci = resolve(argv[++i])
    else if (arg === "--output") options.output = resolve(argv[++i])
    else if (arg === "--help" || arg === "-h") {
      console.log("Usage: page.mjs [--source URL|FILE] [--cf-ci FILE] [--output FILE]")
      process.exit(0)
    } else throw new Error(`unknown flag: ${arg}`)
  }
  return options
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const data = await loadSource(options.source)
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
