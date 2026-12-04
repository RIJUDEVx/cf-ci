# Benchmark

cf-ci runs the published [runnersbench](https://github.com/lockyer-labs/runnersbench) v6 suite
unchanged, then adds cf-ci as one more runner in the comparison page.

```text
bench/runnersbench/   upstream bench/ copied verbatim (run.py, cache.py, docker.py, docker/)
bench/page/           upstream site/ copied verbatim, plus data.json with cf-ci appended
bench/cf-ci.json      cf-ci runner record: metadata, medians, ranges
bench/harness/        the only cf-ci adapters (pipeline, nightly, compare, data merge)
bench/results/        nightly reports
bench/benchmark.md    method, caveats, results
bench/speed.md        historical measurement log
```

`bench/runnersbench/` (upstream `bench/`) and `bench/page/` (upstream `site/`) are byte-identical to
[`lockyer-labs/runnersbench@411a136`](https://github.com/lockyer-labs/runnersbench/tree/411a13662af93187445dbe5f91de60bfe1b2bf12),
except for `bench/page/data.json`. The only additions are `cf-ci.json`, `bench/harness/`, and that
data file. To refresh, copy `bench/*` and `site/*` again, then run the generator below.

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

Cache and Docker need fresh machines after the first job, so they stay separate:
`bench-cache-save` → `bench-cache-restore`, and `bench-docker-cold` → `bench-docker-cached`.
Docker is measured with `bench/harness/docker.sh`, which builds `bench/runnersbench/docker/`
and reuses upstream's layer-cache check.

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
saved copy.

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
