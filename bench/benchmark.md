# Benchmark: method and results

Run the [runnersbench](https://runnersbench.com) v6 workloads as cf-ci pipelines on your own
install and compare medians against the published x64 4-vCPU field.

The suite itself is vendored unchanged in [`runnersbench/`](runnersbench/). cf-ci adds the
pipeline drivers, the cf-ci runner record, and one row in the comparison page.

## Method

Each pipeline dispatches three parallel jobs (`run-1`, `run-2`, `run-3`) on 4-vCPU machines
(`{ cpu: 4, memoryMiB: 12288, diskMiB: 20000 }`) with `Network.open`:

- **`bench`**: runs `bench/runnersbench/run.py` for package install, CPU (1 thread and all
  threads), memory, disk (sequential read/write, 4k random read/write), fsync, download,
  Redis 8.10.3, PostHog lint and type check, and Zod tests.
- **`bench-cache-save` / `bench-cache-restore`**: two pipelines using a per-sample cf-ci cache
  at `/root/.cache/bench`. Save writes 16 files of 64 MiB from `/dev/urandom`
  (1,073,741,824 bytes); restore runs on fresh machines after the save and verifies the byte
  total.
- **`bench-docker-cold` / `bench-docker-cached`**: two pipelines with `nestedContainers: true`
  and a per-sample `Disk` over `/var/lib/docker`. Cold builds `bench/runnersbench/docker/`;
  cached edits one source file and rebuilds on a fresh machine.

Cache and Docker are split into two pipelines each so the cached run starts on a fresh machine
after the first run's save completes, matching runnersbench's separate-job setup.

The runner records its own medians in [`cf-ci.json`](cf-ci.json). The comparison page is the
upstream [site](page/) copied verbatim; [`page/data.json`](page/data.json) is the live
runnersbench dataset with cf-ci appended.

## Run on your install

1. Install Docker in your toolchain if you plan to run the Docker pipelines
   (`CF_CI_TOOLCHAIN_APT=docker.io,docker-cli,docker-buildx,iptables`). Add `python3` to avoid
   the bootstrap install.
2. Add `benchPipelines` to `ci/index.ts` and push the branch with `bench/runnersbench/`,
   `bench/harness/`, and `bench/cf-ci.json`. Before repeating a round, bump `ROUND` at the top of
   [`harness/pipeline.ts`](harness/pipeline.ts) so caches and disks start empty.
3. Run the five manual pipelines in order, waiting for each save/cold run to finish before
   starting its paired restore/cached run:

```bash
export CF_CI_URL=https://ci.example.com CF_CI_TOKEN=...

cf-ci run bench --repo owner/repo --watch
cf-ci run bench-cache-save --repo owner/repo --watch
cf-ci run bench-cache-restore --repo owner/repo --watch
cf-ci run bench-docker-cold --repo owner/repo --watch
cf-ci run bench-docker-cached --repo owner/repo --watch
```

4. Collect the numbers:

- `cf-ci logs <run-id>` for `bench` and extract the JSON after `BENCH_RESULT ` on each job.
- Cache save/restore report the seconds printed by the cache pipeline (`cache bench: saved ...`
  and `cache bench: restored ...`).
- Docker jobs print `BENCH_DOCKER` with `cold_seconds` or `cached_seconds`.
- Read `queuedAt` and `startedAt` for the `bench` jobs from `GET /api/runs/<run-id>`.

5. Write a results file, compare, and update the page:

```bash
node bench/harness/compare.mjs results.json bench/page/data.json
node bench/harness/page.mjs --source runnersbench-data.json
```

## Caveats

- **Queue time**: measured as job queued (`queuedAt`) to machine started (`startedAt`) inside
  cf-ci; runnersbench measures from GitHub webhook delivery to runner start.
- **Download speed**: the three `bench` jobs run at the same time and share one outbound
  address, so per-job download speed is lower than a single job running alone.
- **Cached Docker build**: measures a rebuild after `/var/lib/docker` is already on the
  machine, excluding the disk restore before the job starts.
- **Versions**: Redis, PostHog, and Zod are pinned by upstream `runnersbench/run.py`. Our own
  Docker row builds a small Vite app, not runnersbench's, so treat that row as indicative.

## Horizontal scaling (`bench-ci`)

Cloudflare Containers cap a single container at 4 vCPUs, but cf-ci runs many containers through
one Durable Object. `bench-ci` uses that: each sample starts **eight** 4-vCPU jobs — one Redis
build selected with upstream's own `BENCH_ONLY` variable, three Zod shards, two PostHog lint shards
and two typecheck shards. Samples are chained with `needs`, so eight jobs run at once rather than
twenty-four. The CI job finishes when the slowest of Redis, lint and Zod finishes, not after their
sum.

Sharding is done by cf-ci harness adapters — [`zod_shard.py`](harness/zod_shard.py) and
[`posthog_shard.py`](harness/posthog_shard.py). They import the byte-identical vendored `run.py`,
reuse its setup and pinned tools, and give each container a subset: Vitest shards for Zod, and
per-extension directory/file shards for ruff/oxlint/ty. The union of shards covers the same source
files as upstream (`test_posthog_shard.py` asserts this); a passing sample must contain exactly
1 + 3 + 2 + 2 job records. Upstream is not edited. `ci-result.mjs` folds each set of shards into
one workload time (the slowest shard) and rejects incomplete samples.

## Results

Current medians are in [`cf-ci.json`](cf-ci.json) and on the page, measured at round `r0` on
2026-12-04. The fanned-out CI job — the slowest of Redis, lint, typecheck and Zod, matching
runnersbench's sum of all four — is **64.03 s, 1st of 23** (field median 127.67 s). Per-sample CI
job times were 57.06, 73.76 and 64.03 s; Zod 64.03 s, PostHog lint 10.64 s and typecheck 37.93 s.

**The 1st place comes from fan-out alone; each machine is slow.** The Redis build took 55.3 s
against 22.6 s on the field's fastest runners, and one third of the Zod suite took 40–74 s on a
cf-ci container, while the whole suite takes about 31 s on those runners. Across the eight
machines a sample did 256–321 s of workload, against about 172 s for GitHub's single sequential
runner. We have not yet established whether that is host contention or vCPUs that are not full
cores.

**Cost** is priced the way runnersbench prices other runners (price × ceil(measured workload
seconds) / 60, setup excluded), summed over all eight machines: **$0.0334, 21st of 23** (field
median $0.0139, GitHub $0.036). The real bill also pays for every machine's setup and is recorded
separately as `ci_cost_billed`: **$0.0673** (range $0.0586–$0.0722). It is not on the page because
no other runner's published cost includes setup. `page.mjs` keeps the explicit `ci_cost` rather
than deriving one machine's cost from the CI job time.

**Caveat:** other runners execute the workloads sequentially on one machine, while cf-ci fans them
out and shards each suite across containers, so the time and cost rows are not strictly
apples-to-apples. Directory sharding can miss cross-directory diagnostics. The sequential suite
remains the comparable measurement (`130.54 s` before tuning, but that figure left typecheck out;
it needs a re-run under the four-workload definition).

| Metric | cf-ci (2026-12-03) | Field median | GitHub |
| --- | --- | --- | --- |
| Queue (s) | 1.285 | 9.0 | 4.0 |
| Download (MB/s) | 518 | 518 | 425 |
| Docker cold / cached (s) | 6.9 / 5.5 | 18.1 / 9.2 | 24.0 / 14.2 |
| Cache restore / save 1 GB (s) | 5.5 / 10.3 | 6.8 / 5.3 | 14.2 / 6.0 |
| CPU 1 thread / all threads (events/s) | 4,074 / 16,030 | 5,432 / 18,067 | 3,299 / 6,945 |
| Memory (MiB/s) | 25,642 | 21,409 | 27,024 |
| Seq read / write (MB/s) | 7,911 / 785 | 4,053 / 2,233 | 472 / 226 |
| 4k rand read / write (IOPS) | 111,544 / 56,842 | 207,197 / 152,574 | 68,681 / 33,545 |
| fsync writes (/s) | 2,255 | 6,113 | 6,113 |
| Redis build (s) | 23.8 | 35.4 | 60.4 |
| CI job / Zod / PostHog | not yet measured | – | – |

The previous raw results are archived at [`results/archive/2026-12-02-pre-v6.json`](results/archive/2026-12-02-pre-v6.json).
