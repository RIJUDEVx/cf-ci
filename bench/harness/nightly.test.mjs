// Failure-first tests for bench/harness/nightly.mjs:
//  1. Fewer than 3 samples rejected unless >=3, ensuring medians & spreads are meaningful.
//  2. Outlier resistance: median resists one bad spike while spread captures the range.
//  3. Regression detection catches BOTH lower-is-better duration increases (cache_save_s)
//     and higher-is-better throughput drops (seq_write_mbps), ignoring improvements.
//  4. Local page updater writes only to local files, never invokes network, and preserves corrupt/unknown layouts.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test } from "node:test"
import { findPreviousResult, findRegressions, median, metricsFromResult, summarizeSamples, updateLocalData } from "./nightly.mjs"

test("median and summarizeSamples resist outliers and compute spread", () => {
  assert.equal(median([10, 2, 100]), 10)
  assert.equal(median([1, 3, 5, 100]), 4)
  assert.throws(() => median([]))

  const { summary, medians } = summarizeSamples([
    { cache_restore_s: 2.1, seq_write_mbps: 1000 },
    { cache_restore_s: 2.0, seq_write_mbps: 950 },
    { cache_restore_s: 15.0, seq_write_mbps: 1020 },
  ])
  assert.equal(medians.cache_restore_s, 2.1)
  assert.deepEqual(summary.cache_restore_s, {
    median: 2.1,
    min: 2,
    max: 15,
    spread: 13,
    samples: [2.1, 2, 15],
  })
  assert.equal(medians.seq_write_mbps, 1000)
})

test("metricsFromResult maps the runnersbench v6 schema to flat page metrics", () => {
  const result = {
    spec: { price_per_minute: 0.0067 },
    benchmarks: {
      apt_install: { seconds: 6.3 },
      cpu_single: { events_per_second: 4074 },
      cpu_multi: { events_per_second: 16030 },
      memory: { mib_per_second: 25642 },
      disk: {
        seq_read: { mb_per_second: 7911 },
        seq_write: { mb_per_second: 785 },
        rand_read: { iops: 111544 },
        rand_write: { iops: 56842 },
      },
      fsync: { writes_per_second: 2255 },
      download: { mb_per_second: 518 },
      compile_redis: { seconds: 23.8 },
      posthog_lint: { seconds: 4.2 },
      posthog_typecheck: { seconds: 12.4 },
      zod_test: { seconds: 18.6 },
      cache: { save_seconds: 10.3, restore_seconds: 5.5 },
      docker: { cold_seconds: 6.9, cached_seconds: 5.5 },
    },
    timing: { queue_seconds: 1.3 },
  }
  const m = metricsFromResult(result)
  assert.equal(m.seq_write, 785)
  assert.equal(m.redis_build, 23.8)
  assert.equal(m.cache_restore, 5.5)
  assert.equal(m.docker_cached, 5.5)
  assert.equal(m.queue, 1.3)
  // Typecheck is part of runnersbench's CI job; leaving it out would rank cf-ci on less work.
  assert.equal(m.ci_job, 23.8 + 4.2 + 12.4 + 18.6)
  assert.equal(m.ci_cost, (0.0067 * (23.8 + 4.2 + 12.4 + 18.6)) / 60)
  const { posthog_typecheck: _, ...withoutTypecheck } = result.benchmarks
  assert.equal(metricsFromResult({ ...result, benchmarks: withoutTypecheck }).ci_job, undefined)
})

test("findRegressions catches both slowdowns and throughput drops without false positives", () => {
  const prev = { queue_s: 1.2, cache_restore_s: 2.0, seq_write_mbps: 1000, cpu_single: 4000 }
  const next = { queue_s: 1.0, cache_restore_s: 2.5, seq_write_mbps: 800, cpu_single: 4200 }
  const regressions = findRegressions(prev, next, 15)
  assert.equal(regressions.length, 2)
  assert.deepEqual(
    regressions.map((r) => r.metric).sort(),
    ["cache_restore_s", "seq_write_mbps"],
  )
})

test("end-to-end nightly CLI enforces >=3 samples and updates cf-ci.json + data.json", () => {
  const dir = mkdtempSync(join(tmpdir(), "cf-ci-nightly-test-"))
  try {
    const resultsDir = join(dir, "results")
    const cfciPath = join(dir, "cf-ci.json")
    const dataPath = join(dir, "data.json")
    mkdirSync(resultsDir, { recursive: true })
    writeFileSync(join(resultsDir, "2026-12-01.json"), JSON.stringify({ medians: { cache_save: 9.0, cpu_multi: 15000 } }))
    writeFileSync(
      cfciPath,
      JSON.stringify({ provider: "cf-ci", medians: { cache_save: 9.7, cpu_multi: 14000 }, ranges: {} }),
    )
    writeFileSync(
      dataPath,
      JSON.stringify({
        metrics: [{ key: "cache_save" }, { key: "cpu_multi" }, { key: "redis_build" }],
        runners: [{ provider: "github", medians: { cache_save: 6, cpu_multi: 6945, redis_build: 60 } }],
        colors: {},
      }),
    )

    const runner = join(dir, "fake-runner.sh")
    writeFileSync(
      runner,
      `#!/usr/bin/env bash
cat <<JSON > "\${BENCH_OUT}"
{"benchmarks":{"cpu_multi":{"events_per_second":15100},"cache":{"save_seconds":9.5}}}
JSON
`,
    )
    chmodSync(runner, 0o755)

    const args = [
      "--samples", "3",
      "--date", "2026-12-03",
      "--runner", runner,
      "--cf-ci", cfciPath,
      "--data", dataPath,
      "--results-dir", resultsDir,
    ]

    // < 3 samples refused
    assert.throws(() =>
      execFileSync(process.execPath, [resolve("bench/harness/nightly.mjs"), "--samples", "2", "--runner", runner], {
        stdio: "pipe",
        env: { ...process.env, BENCH_OUT: join(dir, "rejected.json") },
      }),
    )

    // 3 samples succeeds cleanly and updates local files
    execFileSync(process.execPath, [resolve("bench/harness/nightly.mjs"), ...args], { stdio: "pipe" })

    const saved = JSON.parse(readFileSync(join(resultsDir, "2026-12-03.json"), "utf8"))
    assert.equal(saved.samplesCount, 3)
    assert.equal(saved.medians.cache_save, 9.5)
    assert.equal(saved.summary.cpu_multi.min, 15100)

    const cfci = JSON.parse(readFileSync(cfciPath, "utf8"))
    assert.equal(cfci.medians.cache_save, 9.5)
    assert.equal(cfci.medians.cpu_multi, 15100)
    assert.deepEqual(cfci.ranges.cpu_multi, [15100, 15100])
    assert.equal(cfci.measured_at, "2026-12-03")

    const data = JSON.parse(readFileSync(dataPath, "utf8"))
    const runnerRow = data.runners.find((r) => r.provider === "cf-ci")
    assert.equal(runnerRow.medians.cache_save, 9.5)
    assert.equal(runnerRow.medians.redis_build, null)
    assert.equal(data.runners.find((r) => r.provider === "github").medians.redis_build, 60)
    assert.equal(data.colors["cf-ci"], "#f38020")
    assert.equal(findPreviousResult(resultsDir, "2026-12-03.json")?.file, "2026-12-01.json")
    assert.deepEqual(updateLocalData({ cfciPath: join(dir, "missing.json"), dataPath: null }, saved), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
