# Speed findings (spikes/speed, 2026-12-01, Cloudflare standard-4, cloudflare/debian-trixie, near India)

> Historical: recorded before the vendored runnersbench v6 suite. Current results live in `bench/cf-ci.json` and `bench/page/data.json`.

| Measure | Result |
| --- | --- |
| Container start (managed image) | 0.30 s |
| CPU, 1e9 int loop | 13.9 s (developer Mac 5.4 s); 4 in parallel 14.1 s, so four real cores |
| Sequential write + fsync | 159 MB/s |
| 50k small files | 10.3 s |
| `pnpm install`, large monorepo manifests, cold | 101 s, 203k files, 3.3 GB |
| Snapshot of that disk | 65 s, 1.58 GB stored |
| First restore of a snapshot | 42.6 s |
| Later restores | 0.12-0.30 s: 1 sequential, 12 concurrent, 4 after 3 idle minutes. All files readable, no-op install 0.4 s |
| Delta snapshot on a restored disk (30 MB) | 9.9 s, 30 MB stored; first restore 32.8 s, then 0.12 s (2 of 2) |

Not measured: how long the fast path lasts, other regions, R2 throughput, a real gate.

Design rules that follow
1. A base is published only after a throwaway machine has restored it once (priming).
2. A job never waits for a snapshot. On a miss the job runs the base steps itself, from the newest base of the same name; a separate builder machine makes the snapshot.
3. All Durable Objects of an install use one location hint, so restores land where the snapshot is warm.
4. The runner and system tools live in a toolchain snapshot, so an install needs no Docker and no image push.
5. Cores are slow and capped at four, so speed comes from fan-out, `reuse` and the build-tool cache, not bigger machines.

Snapshot warmth is per machine size: after priming on standard-4, the first standard-1 restore took 29.7 s. Bases are keyed and primed per size.

## Regions (same 1.58 GB snapshot, standard-4, location hint on the Durable Object, 12 restores at once)

| Hint | CPU, 1e9 loop | Restores under 3 s |
| --- | --- | --- |
| apac (Singapore) | 4.4-4.6 s (EPYC 9684X, 6 of 6 machines) | 36 of 36 (three rounds) |
| enam | 4.5-8.8 s, mixed EPYC 9684X and 7713 | 4, then 11, then 10 of 12; a miss is 36-53 s |
| wnam | 4.5-9.9 s, mixed | 0, then 5 of 12 with the rest failed or not answered |

Without a hint the Durable Object sat near the developer (India) on EPYC 7713: 13.9 s. The snapshot was first used
near Singapore, which may favour it. Warmth is per host: a region with many hosts needs several primers.
Default for this install: `apac`. Open: hedged launches (a second machine when the first has not claimed after 2 s).


## First real runs (a small test repository, Singapore, standard-3, 2026-12-01)

Push to completed check, warm, 8 pushes: 21.7 s (just deployed), then 11.8-13.0 s. Two jobs deep.
Per job: launch to claim 1.2-2.0 s, checkout 0.6-0.8 s, dependencies 0 s (base hit). Median from machine start to first user step 2.0 s.
A job on a base that already held its commit ran in 0.3 s. Turborepo 2 of 2 remote hits in 0.23 s. 150 MB cache: save 2.3-6.9 s (after the verdict), restore 2.6-3.9 s.
Killed machine: job running again in about 3 s, three attempts at most. Redeploy during a 150 s job: 150 of 150 lines in order.

## Services and triggers (2026-12-01, standard-3, Singapore)

| Measure | Result |
| --- | --- |
| pgvector/pgvector image, first use: fetch and unpack | 10.7-18.3 s |
| The same image on a saved disk | 0 s; server accepts connections after 1.5-2.4 s |
| redis alpine image, first use / saved | 0.7-7.8 s / 0 s; ready after 0.4-0.6 s |
| Artifact download of a small directory | 0.13-0.25 s |
| Manual run, webhook run, no checkout | 2.3-2.6 s from request to result |
| Schedule, after its minute | 1.7 s |

Docker Hub refuses anonymous pulls from Cloudflare's shared addresses (429), so `mirror.gcr.io` is the second source.

## Start sooner, and faster caches (2026-12-02, Singapore, the demo pull request: 10 jobs, two deep, warm)

| Measure, after `git push` returns | Before (4 pushes) | After (6 pushes) |
| --- | --- | --- |
| First job queued | 5.2-6.1 s | 2.0-2.9 s |
| First job started | 6.2-7.1 s | 2.8-3.6 s |
| Run finished | 12.3-13.0 s | 8.6-10.3 s |

Pull-request pipelines that read only the commit, the changed files and the pull request's number start on the push webhook. 17 of 17 early starts were confirmed by the event and kept. Tried on real runs: two pushes in a row, force-push back and forward, a cancel by hand right after the start, closing and reopening the pull request, the event delivered again, two pull requests pushed at once. One run per commit every time.

1 GiB cache of random bytes, standard-4: restore 5.2-6.1 s (download 2.8-3.4, unpack 2.4-2.7; four runs), was 11.8 s. 50,000 files of 2 KiB unpack in 2.9 s, was 6.6 s (on a Mac). Save 9.5 s (pack 4.0, upload 5.4), after the verdict, was 16-18 s. Targets were 5 and 7 s: not reached. The transport alone takes 1.8-2.8 s; the rest is one slow core.
Docker in a job (`nestedContainers`): container 0.9-1.0 s, small image build 3.8-3.9 s, again with one changed file 0.4 s.

Disks (Docker's 51 MiB plus 500 MiB and 50,000 small files): from R2, restore 2.2 s and 9.1-11.2 s, job start to first step 12.6-13.8 s. Built into the start snapshot: first step after 1.0-1.4 s, whole job 2.8-3.1 s instead of 12.2-14.6 s. A bake took 26.7 s to build and 0.15 s to prime. Saving after the verdict: 1.9-3.2 s and 9.4 s.

Job files are written without btrfs copy-on-write (workspace, /tmp, HOME): runnersbench sequential write 384 -> 1001 MB/s, 4k random write 14k -> 58k IOPS, Redis build 48.7 -> 44.2 s. One machine downloads from GitHub at 485 MB/s sustained (4 streams); three machines at once get 41-70 MB/s each, so the benchmark's download column measures that, not one job.

Workspaces (200 MB): archived 3.2-3.9 s after the verdict, restored 1.3-3.7 s; the consumer starts 5.1-5.7 s after the producer's verdict. A job that cannot start yet asks again every 2 s (it waited out its 30 s retry backoff before).

zstd level 1 for caches and disks: 1 GiB of incompressible data packs in 3.1 s on a job (2.0 s alone) against 3.8-4.9 s at level 3; node_modules is 20% larger.

## Cache & execution optimizations (implemented, pending live re-benchmark)

- **File caches**: streaming unpack while downloading (matching disks and workspaces), in-memory archive packing during save, unchanged exact-key aliasing (skipping upload when the digest matches), and incremental delta layers on prefix-matched hits.
- **In-memory execution**: `workspaceInMemory: true` and `tmpInMemory` (default `true` when `CF_CI_TUNE_DISK` is set) keep scratch and workspace I/O on tmpfs; `libeatmydata` preload is automatically skipped when AddressSanitizer is active.
- **Nightly runner**: `bench/harness/nightly.sh` runs repeated local iterations and computes per-metric median and spread.
