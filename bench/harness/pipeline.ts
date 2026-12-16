/**
 * Benchmark pipelines for cf-ci, running the vendored runnersbench v6 suite
 * (`bench/runnersbench/run.py`) on cf-ci machines.
 *
 * Add these to a repository's `ci/` default export, e.g. `pipelines: [..., ...benchPipelines]`.
 *
 * Cache and Docker benchmarks are split into two pipelines each (`bench-cache-save` ->
 * `bench-cache-restore`, and `bench-docker-cold` -> `bench-docker-cached`) because a cached
 * step must run on a fresh machine after the first run's save finished, just as runnersbench
 * uses separate jobs.
 *
 * Bump `ROUND` (lowercase `[a-z0-9-]` so disk names stay valid) before each fresh round so
 * cache keys and disk names start empty.
 */
import { Cache, Disk, Expr, Job, type JobRef, Network, Pipeline, Step, Trigger } from "@rijudevx/cf-ci/pipeline"
import { Effect } from "effect"

const ROUND = "r0"
const SAMPLES = [1, 2, 3] as const
const MACHINE = { cpu: 4, memoryMiB: 12288, diskMiB: 20000 } as const
const SPEC = JSON.stringify({
  provider: "cf-ci",
  label: "cf-ci-standard-4",
  arch: "x64",
  platform: "x64",
  price_per_minute: 0.0067,
  billing: { increment_seconds: 1 },
  vcpus: 4,
  memory_gib: 12,
  disk_gb: 20,
})

const benchCache = (sample: number) =>
  Cache.make("bench", {
    key: Expr.text`bench-${ROUND}-${sample}`,
    restore: [],
    paths: ["/root/.cache/bench"],
  })

const dockerDisk = (sample: number) => Disk.make(`bench-docker-${ROUND}-${sample}`, { path: "/var/lib/docker" })

const dockerStep = (mode: "cold" | "cached") =>
  Step.sh`bash bench/harness/docker.sh "${mode}" | tee /tmp/docker.out
node -e '
const fs = require("node:fs");
const raw = fs.readFileSync("/tmp/docker.out", "utf8").trim();
let obj;
try {
  obj = JSON.parse(raw);
} catch {
  for (let i = raw.lastIndexOf("{"); i >= 0; i = raw.lastIndexOf("{", i - 1)) {
    try { obj = JSON.parse(raw.slice(i)); break; } catch {}
  }
}
if (!obj) { console.error("bench/harness/docker.sh did not emit JSON"); process.exit(1); }
console.log("BENCH_DOCKER " + JSON.stringify(obj));
'`

export const bench = Pipeline.make(
  "bench",
  { on: [Trigger.manual()] },
  Effect.fn(function* () {
    yield* Effect.forEach(SAMPLES, (sample) =>
      Job.make(
        `run-${sample}`,
        { machine: MACHINE, network: Network.open, timeout: "60 minutes" },
        Step.sh`RUNNER_SPEC="${SPEC}" bash bench/harness/run.sh --output /tmp/bench.json
node -e 'const fs = require("node:fs"); const r = JSON.parse(fs.readFileSync("/tmp/bench.json", "utf8")); console.log("BENCH_RESULT " + JSON.stringify({ spec: r.spec, system: r.system, benchmarks: r.benchmarks }))'`,
      ),
    )
  }),
)

// Same suite on the job disk with fsync kept: a job's default /tmp is in memory and skips fsync.
export const benchDisk = Pipeline.make(
  "bench-disk",
  { on: [Trigger.manual()] },
  Effect.fn(function* () {
    yield* Effect.forEach(SAMPLES, (sample) =>
      Job.make(
        `run-${sample}`,
        { machine: MACHINE, network: Network.open, durableWrites: true, timeout: "60 minutes" },
        Step.sh`RUNNER_SPEC="${SPEC}" bash bench/harness/run.sh --output /workspace/bench.json --workdir /workspace/rb
node -e 'const fs = require("node:fs"); const r = JSON.parse(fs.readFileSync("/workspace/bench.json", "utf8")); console.log("BENCH_RESULT " + JSON.stringify({ spec: r.spec, system: r.system, benchmarks: r.benchmarks }))'`,
      ),
    )
  }),
)

// cf-ci horizontally scales a CI job: the three runnersbench workloads that make up a CI job run
// in parallel on separate 4-vCPU machines. Redis and lint use upstream's own BENCH_ONLY selector;
// Zod, PostHog lint and PostHog typecheck are sharded by harness adapters that import the untouched
// vendored run.py and give each container a subset of paths. The job finishes when the slowest
// workload (or shard) finishes, not after their sum. Samples are chained with `needs`: eight
// concurrent 4-vCPU jobs, not twenty-four, so the host is not oversubscribed.
const CI_JOBS = [
  { id: "redis", tool: "run", workload: "compile_redis", mode: "", shard: "" },
  { id: "lint-1", tool: "posthog", workload: "", mode: "lint", shard: "1/2" },
  { id: "lint-2", tool: "posthog", workload: "", mode: "lint", shard: "2/2" },
  { id: "type-1", tool: "posthog", workload: "", mode: "typecheck", shard: "1/2" },
  { id: "type-2", tool: "posthog", workload: "", mode: "typecheck", shard: "2/2" },
  { id: "zod-1", tool: "zod", workload: "", mode: "", shard: "1/3" },
  { id: "zod-2", tool: "zod", workload: "", mode: "", shard: "2/3" },
  { id: "zod-3", tool: "zod", workload: "", mode: "", shard: "3/3" },
] as const

export const benchCi = Pipeline.make(
  "bench-ci",
  { on: [Trigger.manual()] },
  Effect.fn(function* () {
    let previous: ReadonlyArray<JobRef<void>> = []
    for (const sample of SAMPLES) {
      const current: Array<JobRef<void>> = []
      for (const job of CI_JOBS) {
        current.push(
          yield* Job.make(
            `ci-${job.id}-${sample}`,
            {
              machine: MACHINE,
              network: Network.open,
              ...(previous.length > 0 ? { needs: previous } : {}),
              timeout: "60 minutes",
            },
            job.tool === "run"
              ? Step.sh`BENCH_ONLY="${job.workload}" RUNNER_SPEC="${SPEC}" bash bench/harness/run.sh --output /tmp/ci.json
node -e 'const fs = require("node:fs"); const r = JSON.parse(fs.readFileSync("/tmp/ci.json", "utf8")); console.log("BENCH_CI " + JSON.stringify({ benchmarks: r.benchmarks, wall_seconds: (Date.parse(r.finished_at) - Date.parse(r.started_at)) / 1000 }))'`
              : job.tool === "zod"
                ? Step.sh`RUNNER_SPEC="${SPEC}" python3 bench/harness/zod_shard.py --shard "${job.shard}" --output /tmp/zod.json
node -e 'const fs = require("node:fs"); const r = JSON.parse(fs.readFileSync("/tmp/zod.json", "utf8")); console.log("BENCH_ZOD " + JSON.stringify({ shard: r.shard, seconds: r.seconds, tests: r.tests, wall_seconds: r.wall_seconds }))'`
                : Step.sh`RUNNER_SPEC="${SPEC}" python3 bench/harness/posthog_shard.py --mode "${job.mode}" --shard "${job.shard}" --output /tmp/ph.json
node -e 'const fs = require("node:fs"); const r = JSON.parse(fs.readFileSync("/tmp/ph.json", "utf8")); console.log("BENCH_PH " + JSON.stringify({ mode: r.mode, seconds: r.seconds, wall_seconds: r.wall_seconds }))'`,
          ),
        )
      }
      previous = current
    }
  }),
)

export const benchCacheSave = Pipeline.make(
  "bench-cache-save",
  { on: [Trigger.manual()] },
  Effect.fn(function* () {
    yield* Effect.forEach(SAMPLES, (sample) =>
      Job.make(
        `run-${sample}`,
        {
          machine: MACHINE,
          checkout: false,
          cache: "write",
          caches: [benchCache(sample)],
          timeout: "10 minutes",
        },
        Step.sh`mkdir -p /root/.cache/bench
for j in $(seq 1 16); do
  dd if=/dev/urandom of="/root/.cache/bench/part-\${j}.bin" bs=1M count=64 status=none
done`,
      ),
    )
  }),
)

export const benchCacheRestore = Pipeline.make(
  "bench-cache-restore",
  { on: [Trigger.manual()] },
  Effect.fn(function* () {
    yield* Effect.forEach(SAMPLES, (sample) =>
      Job.make(
        `run-${sample}`,
        {
          machine: MACHINE,
          checkout: false,
          cache: "read",
          caches: [benchCache(sample)],
          timeout: "10 minutes",
        },
        Step.sh`total=$(find /root/.cache/bench -type f -exec stat -c %s {} + | awk '{s+=$1} END {print s+0}')
if [ "$total" -ne 1073741824 ]; then
  echo "expected 1073741824 bytes, got $total" >&2
  exit 1
fi`,
      ),
    )
  }),
)

export const benchDockerCold = Pipeline.make(
  "bench-docker-cold",
  { on: [Trigger.manual()] },
  Effect.fn(function* () {
    yield* Effect.forEach(SAMPLES, (sample) =>
      Job.make(
        `run-${sample}`,
        {
          machine: MACHINE,
          network: Network.open,
          disks: [dockerDisk(sample)],
          nestedContainers: true,
          timeout: "20 minutes",
        },
        dockerStep("cold"),
      ),
    )
  }),
)

export const benchDockerCached = Pipeline.make(
  "bench-docker-cached",
  { on: [Trigger.manual()] },
  Effect.fn(function* () {
    yield* Effect.forEach(SAMPLES, (sample) =>
      Job.make(
        `run-${sample}`,
        {
          machine: MACHINE,
          network: Network.open,
          cache: "read",
          disks: [dockerDisk(sample)],
          nestedContainers: true,
          timeout: "20 minutes",
        },
        dockerStep("cached"),
      ),
    )
  }),
)

export const benchPipelines = [
  bench,
  benchCi,
  benchDisk,
  benchCacheSave,
  benchCacheRestore,
  benchDockerCold,
  benchDockerCached,
] as const
