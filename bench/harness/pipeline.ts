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
import { Cache, Disk, Expr, Job, Network, Pipeline, Step, Trigger } from "@cf-ci/pipeline"
import { Effect } from "effect"

const ROUND = "r2"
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
        Step.sh`RUNNER_SPEC='${SPEC}' bash bench/harness/run.sh --output /tmp/bench.json
node -e 'const fs = require("node:fs"); const r = JSON.parse(fs.readFileSync("/tmp/bench.json", "utf8")); console.log("BENCH_RESULT " + JSON.stringify({ spec: r.spec, system: r.system, benchmarks: r.benchmarks }))'`,
      ),
    )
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
  benchCacheSave,
  benchCacheRestore,
  benchDockerCold,
  benchDockerCached,
] as const
