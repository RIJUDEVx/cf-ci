# Benchmark

cf-ci runs the published [runnersbench](https://github.com/lockyer-labs/runnersbench) v6 suite
unchanged, then adds cf-ci as one more runner in the comparison page.

```text
bench/runnersbench/   upstream bench/ copied verbatim (run.py, cache.py, docker.py, docker/)
bench/page/           upstream site/, plus cf-ci in data.json and a highlight for it in app.js and style.css
bench/cf-ci.json      cf-ci runner record: metadata, medians, ranges
bench/harness/        the only cf-ci adapters (pipeline, nightly, compare, data merge)
bench/results/        nightly reports
bench/benchmark.md    method, caveats, results
bench/speed.md        historical measurement log
```

`bench/runnersbench/` (upstream `bench/`) and `bench/page/` (upstream `site/`) are byte-identical to
[`lockyer-labs/runnersbench@411a136`](https://github.com/lockyer-labs/runnersbench/tree/411a13662af93187445dbe5f91de60bfe1b2bf12),
except for three files in `bench/page/`:

- `data.json` carries cf-ci as the first runner.
- `app.js` lists any runner with `"featured": true` first, marks it with an "ours" badge, opens
  Compare on it against GitHub, and says why a priced runner is missing from the price chart.
- `style.css` adds the orange highlight for the featured runner.

The other additions are `cf-ci.json` and `bench/harness/`. To refresh, copy `bench/*` and `site/*`
again, re-apply the `app.js` and `style.css` changes, then run the generator below.

## Run the suite

On a Linux runner, as root or with `sudo`:

```sh
bash bench/harness/run.sh --output results.json
```

That is upstream `bench/runnersbench/run.py` with a Python bootstrap. It installs
`sysbench`, `fio`, and `build-essential`, then measures package install, CPU, memory, disk,
fsync, download, Redis, PostHog lint and type check, Zod tests, and (when a cache result is
provided) cache save/restore. Each benchmark fails independently, recorded as `{ "error": ... }`.

The cf-ci pipelines run it with the v6 workload set:

```sh
cf-ci run bench --repo owner/repo --watch
```

`bench-ci` fans the CI workloads across eight 4-vCPU machines per sample using cf-ci's
horizontal scaling: Redis uses upstream's `BENCH_ONLY` selector, while Zod, PostHog lint and
typecheck are sharded by `zod_shard.py` and `posthog_shard.py` (both import the untouched vendored
`run.py`). Samples are chained
with `needs` to avoid oversubscribing the host; `bench/harness/ci-result.mjs` folds the results
into one runner record. Cache and Docker need fresh machines after the first job, so they
stay separate: `bench-cache-save` → `bench-cache-restore`, and `bench-docker-cold` →
`bench-docker-cached`. Docker is measured with `bench/harness/docker.sh`, which builds
`bench/runnersbench/docker/` and reuses upstream's layer-cache check.

Runner metadata (label, price, billing) is passed as `RUNNER_SPEC`; see `bench/harness/pipeline.ts`.

## Compare and update the page

```sh
node bench/harness/compare.mjs results.json bench/page/data.json
```

After a nightly run, `bench/cf-ci.json` holds the new medians and `bench/page/data.json` is
regenerated from it:

```sh
bash bench/harness/nightly.sh          # 3 local samples, median + min/max
node bench/harness/page.mjs            # fetch runnersbench.com/data.json + append cf-ci
```

`page.mjs` fetches the live runnersbench dataset by default; pass `--source FILE` to use a
saved copy. If the fetch fails, it rebuilds from the runnersbench runners already in the
current `data.json` (cf-ci is replaced, not duplicated); `--fallback FILE` picks another copy.

## cf-ci pricing

The [Cloudflare Containers pricing page](https://developers.cloudflare.com/containers/pricing/)
lists these rates on the $5/month Workers Paid plan, with 375 vCPU-minutes, 25 GiB-hours of
memory and 200 GB-hours of disk included each month:

- CPU: $0.000020 per vCPU-second, charged on **active** CPU use only.
- Memory: $0.0000025 per GiB-second, charged on provisioned memory.
- Disk: $0.00000007 per GB-second, charged on provisioned disk.

A `standard-4` instance (4 vCPU, 12 GiB, 20 GB) at full CPU therefore costs
`4 × 0.000020 + 12 × 0.0000025 + 20 × 0.00000007 = $0.0001114/s`, or **$0.006684/min**.
That is the full-CPU upper bound and the listed `price_per_minute`; with an idle CPU the real
bill is lower because memory and disk are provisioned but CPU is not charged. Containers are
billed per 10 ms, modelled as per-second billing. Egress beyond the included 1 TB (North
America and Europe) or 500 GB (elsewhere) costs $0.025/GB, $0.04/GB or $0.05/GB by region,
and Workers/Durable Objects and logs are billed separately. These extra costs are recorded in
`pricing_caveat`, so cf-ci is shown but is never the "cheapest" winner on the page.

Derived costs use runnersbench's rule: `price_per_minute × billed_seconds / 60`, with
`billed_seconds = ceil(duration)` for per-second billing. As in runnersbench, `ci_job` is the
Redis build plus PostHog lint plus PostHog typecheck plus Zod tests; `nightly.mjs` recomputes it
and `ci_cost` from cf-ci's own price after every run. (The earlier 130.5 s sequential figure left
typecheck out, so it understated the job.) The fanned-out `bench-ci` run prices every machine's
workload seconds as `ci_cost` and keeps the real bill, setup included, as `ci_cost_billed`
(`ci-result.mjs`).

Disk, fsync and the workloads on the page come from `bench-disk`, which runs the suite on the job
disk with fsync kept. The default `bench` pipeline gets the same workload times, but its disk
tests land on the in-memory `/tmp`, so they measure memory, not disk.

View the page from a static server, because the upstream site loads `data.json` with `fetch`:

```sh
cd bench/page && python3 -m http.server 8000
```

## Requirements

- Linux x86-64 (Ubuntu or Debian with `apt-get`) for the runner suite
- Python 3 (add `python3` to `CF_CI_TOOLCHAIN_APT` to avoid the bootstrap install)
- Root or passwordless `sudo`
- Docker with Buildx for the Docker pipelines

## What each benchmark measures

The authoritative descriptions and flags live in upstream `bench/runnersbench/run.py` and
its README. In short:

- **Package install**: `apt-get update` + `sysbench fio build-essential`.
- **CPU**: `sysbench cpu`, 1 thread and all threads, after a 5 s warm-up.
- **Memory**: `sysbench memory`, all threads, each writing its own 256 MiB buffer.
- **Disk**: `fio` sequential read/write (1M), 4k random read/write IOPS, and 4k writes with
  `fsync`.
- **Download**: a 1 GB release asset over 4 connections for 10 s or the whole file.
- **Redis**: `make -j$(nproc)` of Redis 8.10.3.
- **PostHog lint**: `ruff check`, `ruff format --check`, and `oxlint` at a fixed commit.
- **PostHog type check**: `ty check` at the same commit.
- **Zod tests**: Zod's `test` script on Node 24 through nub.
- **Cache**: save and restore 1 GiB of incompressible data (cf-ci's native cache).
- **Docker**: cold build, then a one-file rebuild on fresh machines (our own test app).
- **CI job**: Redis build + PostHog lint + Zod tests, priced with a provider's billing rounding.
