# Roadmap

Goal: the shortest time from a push to a verdict, with caches that always pay for themselves. Everything here was checked against the code or measured; sources are named. Dates are 2026-12-02.

## Where we stand (measured on this install: Singapore, 4 vCPU, 12 GiB)
Workloads and flags are those of runnersbench.com (Linux x64, 4 vCPU, 23 runners in its 2 December 2026 data). Three runs of ours on 3 December, after the disk defaults, on the job disk with fsync kept (pipeline `bench-disk`), so the disk rows measure the disk, not memory. Not an official entry. The full comparison page is `bench/page/index.html`; its data for cf-ci is `bench/cf-ci.json`, merged into `bench/page/data.json`.

| Measure | cf-ci | Rank of 23 (x64) | Their best | Their median | Bound by |
| --- | --- | --- | --- | --- | --- |
| Queue time | 1.3 s (0.9–1.2 s on `bench`) | #1 | 1.2 s | 9.0 s | us |
| Redis build | 23.8 s (42-43 s before the disk defaults) | #5 | 22.6 s | 32.4 s | hardware, disk |
| $ per Redis build (full-CPU price) | $0.0027 | #7 of 22 | $0.0011 | $0.0037 | price |
| CPU, 1 thread / 4 threads (events/s) | 4,074 / 16,030 | #18 / #14 | 6,909 / 27,778 | - | hardware |
| Memory (MiB/s) | 25,642 | #12 | 108,511 | - | hardware |
| Sequential read / write (MB/s) | 7,911 / 785 | #10 / #18 | 44,516 / 19,095 | - | disk |
| 4k random read / write (IOPS) | 111,544 / 56,842 | #17 / #19 | 715,177 / 746,292 | - | disk |
| fsync writes per second | 2,255 (540,860 with the default: steps skip fsync) | #19 | 182,358 | - | disk |
| Download | 518 MB/s | #3 | 922 | - | network |
| apt install of three tools | 6.4 s (20.5 s before build-essential was preinstalled) | #9 | 2.6 s | - | mirror |
| Cache save, 1 GiB | 10.3 s median (`8.8–11.8 s`; pack `3.2–3.7 s`, upload `5.3–8.6 s`) | #18 | 2.0 s | - | us |
| Cache restore, 1 GiB | 5.5 s (`5.4–5.5 s` download, `0.0–0.2 s` unpack) | #10 | 2.3 s | - | us |
| Docker build cold / cached | 6.9 / 5.5 s (`6.70–6.90 s` / `4.62–5.62 s`) | #1 / #5 | 7.5 / 4.2 s | - | - |

With the job defaults (`bench`: /tmp in memory, steps skip fsync) the same suite measures sequential write about 7 GB/s, 4k IOPS about 300,000 and fsync 523,000/s, because it writes to /tmp. That is what a job's /tmp gets, but it is memory, so the table above uses the disk.

Push to queue: 4.0-5.6 s, of which GitHub's pull_request webhook is nearly all. Its **push** webhook for the same commit came 2.1-4.4 s earlier in 8 of 8 pushes. Webhook to queued on our side: 0.65 s (one clean sample).
Inside a job: start 10-35 ms, boot 400-560 ms, load and claim 220-300 ms, answer 10-230 ms, checkout and the rest 540-800 ms.

Docker: `dockerd` (overlay2) runs in a normal job with the rights jobs already have. Container 0.95 s, small image build 4.1 s cold, 0.46 s cached. Cloudflare documents Docker-in-Docker for the durable_object policy. Refusing it is our policy, not a limit.

What we cannot win: anything bound by the CPU, the disk or more than 4 vCPU. So: do less work, start sooner, split wider.

## Stage 1: start sooner (done 2026-12-02, except 4; numbers in [speed.md](../bench/speed.md))
4 (compile cache) saved 0-10 ms on a Mac and was dropped; `base()` beside the claim body is in.
1. **Act on the push webhook** for a branch with an open pull request; the pull_request event then only confirms. Target: 2-4 s off every pull-request run.
2. **Deliveries in parallel** (hub.ts `pumpOnce` handles one at a time), `base()` beside `claimBody()`, pipelines of one push together. The push webhook already carries the tree id and the changed files, so some reads are not needed.
3. **Commit pack fetched while the machine boots**: done. Measured first: the checkout step's median was 815 ms over the 73 recorded in `/tmp/rb-*/run.json` (p25 567, p75 1009, p90 1228, max 3.8 s), so it was worth building. The claim now carries a depth-1 pack the control plane makes beside the boot and stores in R2; the runner imports it when it lands within 700 ms and fetches as before otherwise. Live: `pack imported in 0.07-0.10 s` on every job measured. The 40 s stall seen once: every fetch attempt is bounded by a low-speed limit now, the last ones at 30 s.
4. **Runner start**: compile cache, no wait for `prepare`. Target: launch to first step 2.0 s to 1.0 s.
5. **Job end wakes the sync** instead of the 250 ms tick, and the 150 ms publish delay applies only to non-final updates.

6. **Code update strategy** of 30 s, so a deploy settles at once; inactivity timeout capped at 6 hours (with automatic renewal for >6 h jobs).

## Stage 2: caches that pay (done)
1. **Cache transfer**: 16-32 parts at once instead of 4, every part checked and retried, unpacking while downloading, no second pass over the file. Target: 1 GiB restore under 5 s, save under 7 s. Live 2026-12-03 on `cf-ci-dev` (`standard-4`, Singapore) after streaming restore + same-mount staging + in-memory packing + `3 s` ordered stall cutoff: 3-parallel 1.0 GiB `bench-cache-restore` hit **5.5 s** across all 3 jobs (`5.4–5.5 s` download, **0.0–0.2 s** unpack) after warm-up (`5.5 / 8.4 / 9.1 s` on the preceding cold run), and `bench-cache-save` reached **8.8 s** (`3.5 s` pack, `5.3 s` upload; `8.8–11.8 s` across 3 parallel jobs). Unchanged key aliasing and incremental delta layers are also implemented.
2. **Disks (generations)**: done. A named folder; a passing job of protected code saves a new generation (compare-and-set, so an older one never wins), after the verdict and only when it changed. The newest generations are built into the job's start snapshot (at most one new bake per 10 minutes), so a job does not download them: first step after about 1 s instead of 13 s. Cloudflare's folder snapshots are not available on deployed Workers, so a generation is an archive in R2 plus a whole-machine snapshot.
3. **Docker in jobs**: done. Its layers carry over on a disk over `/var/lib/docker`.
4. **A cache that costs more than it saves is reported**, with its restore and save time beside the time it avoided.
5. Cache size limit and eviction: done (`CF_CI_CACHE_LIMIT_GB`, 10 GiB per repository, daily, oldest-touched first, nothing touched in the last hour). Read-only Debian apt hosts (`deb.debian.org`, `security.debian.org`, HTTP+HTTPS `GET`/`HEAD`) are allowed in the egress gateway under `Network.registries` and narrowed PRs; `members` cache scope is shared across member branches and same-repo PRs.
6. Cache rules as data: done. `cache: "read-write" | "read" | "write" | "none"` narrows what trust allows, never widens it.

## Stage 3: do less work (1, 2, 3, 4 and 5 done)
1. **Workspaces** (`from`): done. Under 2 GiB the producer archives its workspace folder to R2 and the next job restores it on its normal start snapshot; above that, a machine snapshot. A 200 MB build: archived in 3.2-3.9 s, restored in 1.3-3.7 s, the next job starts 5.1-5.7 s after the first one's verdict (was 31 s).
2. **Test splitting**: done. `Job.split` divides the commit's test files into shards by earlier timings (JUnit, moving average per file), longest first. Live: 13 files, 78 s of tests on 3 machines: 30.2 / 22 / 26 s with no timings, then 26.0 / 26.0 / 26.2 s. **Dynamic splitting: done** (`dynamic: true`). The files of one split are a queue in the Run DO; a shard runs the job's steps once per batch (about 15 s, longest first, never fewer batches than machines) and asks for the next over `/sync` until it is empty, so a machine that boots 5-7 s late or runs a third slower takes less work instead of idling others. A lost machine's batch returns to the queue; a repeated ask answers the same batch; a failing shard stops and `failFast` defaults off so the rest is still reported. Live, same 13 files: 25.6 / 26.4 / 27.4 s in 7 batches (at least two per machine; four per machine with no timings).
3. **Flaky tests**: done. A test that failed and passed on the same commit is flaky; a job whose failed tests are all flaky is retried once on another machine, after at most 2 s. A `Job.split` retry runs only the files that held a failing test (the whole shard when that list is unknown); any other job reruns whole. Live: the retry ran `tests/flaky.test` alone (0.2 s) and the shard finished at 30 s instead of about 52 s.
4. **Job.compute** in a Dynamic Worker for small decisions: done. The bundle runs in a Dynamic Worker with no bindings, no secrets and no network; start and run time are logged per compute (`compute <job>: started in X ms, ran in Y ms`) Live: the compute job takes 110-190 ms from start to verdict, against about 1.8 s for a job on a machine.
5. Steps in parallel inside a job: done (`Step.parallel`). Two 2 s steps: 2.08 s.

## Stage 4: see it (done)
1. CPU used per job and per step, peak memory, and a timeline from delivery to publish (`delivered -> queued -> start -> claim -> finish -> publish`, `bootMs`) in `GET /api/runs/:id` and the console `#/run/<id>`.
2. Cost per job and per run, and machine size advice from history (`sizeAdvice` in `#/run/<id>` and `GET /api/stats` / `#/stats`).
3. Why a job waits and wait percentiles (`GET /api/stats` and `#/stats`).
4. Local benchmark median and spread runner: `bench/harness/nightly.sh` (`bench/harness/nightly.mjs`) runs repeated iterations locally without external publishing.

## Stage 5: many repositories (done)
1. One queue with order rules: done per repository. A launch that finds no machine (`full` from `maxMachines`, `capacity` from Cloudflare, or a resting size) joins the `Hub`'s wait table instead of retrying on its own clock; the Hub offers the first waiters by order (manual or an `urgent` pull request first, then the longest wait, then the smaller machine), keeps the next slot for a large job past 30 s, and a lost offer falls back to a 10 s retry. Cross-repository fairness (`chooseNextInstallWaiter` for the install-wide `@install` cap) balances across repositories under contention. Live: two 40-job runs at once against a cap of 40: the first run's jobs started in 1.4-13 s, the second's waited 22.8-48 s and started as the first's finished; all 80 passed.
2. A size or snapshot that fails to start rests before it is tried again: done for sizes (2 s doubling to 60 s); a snapshot that will not start is retired.
3. Merge queue events: done (`Trigger.mergeGroup`); batching and bisecting later.
4. Notifications, OIDC, and audit log: done (`NOTIFY_WEBHOOKS`, `JobContext.oidcToken` + `/.well-known/openid-configuration` + `/.well-known/jwks.json`, `GET /api/audit` + `#/audit`).

## Stage 6: reach (shell, preview, custom job images, approvals implemented; other platforms out of scope)
Shell into a held failed job (`holdOnFailure`, `/api/attempts/:id/shell`, `/api/attempts/:id/release`, and console `#/run/<id>`), preview URLs (`previewPort`, `/preview/<attempt>/`), custom job images (`Image.oci`), `workspaceInMemory`, `tmpInMemory`, and `TOOLCHAIN_KEEP_DOCS` / `toolchain.keepDocs` are implemented. Required reviewers and fork approval flows are covered by integration tests (`approval-flow.test.ts`); other platforms remain out of scope.

## Already here (asked of every product we studied)
Snapshot by key, fan-out from one snapshot, network allow-lists, secrets added at the gateway, remote build cache, lost-connection recovery, verdict before saving, per-scope caches, services, artifacts, idempotent starts, deploy locks.

## Cloudflare products
Studied from developers.cloudflare.com; numbers measured here on 2026-12-02.

| Product | Verdict | Why |
| --- | --- | --- |
| Durable Objects (SQLite), R2, Workers, Containers | keep | plans, state, logs and secrets beside the code that owns them; bytes in R2 |
| KV | no | about one write per second to a key, eventually consistent; nothing here needs a global read copy |
| D1 | no, for now | everything runs in one region, so read copies gain nothing; asking each repository's object is enough. Again when the console lists many repositories |
| Hub near GitHub | no | a GitHub read takes about 400 ms from Singapore and 225-400 ms from the US (one slow outlier left out), but a call to a US object costs 175-240 ms |
| R2 through the machine's own gateway | yes, small gain | same speed at 16 parts, 30% faster at 32; no public address, no token on the path |
| Cache API / Workers Cache for archives | no | 512 MB limit, parts are never stored; R2 alone is fast enough |
| Artifacts (git) as a code mirror | no | 1 GB a repository, 32 MB a file |
| Code update strategy | yes | the default lets old code serve for up to 300 s; that is the "few minutes" after a deploy |
| Queues, Workflows, Cron Triggers | no | a second at-least-once system beside the one we have |
| Dynamic Workers | yes, for Job.compute | start time is not documented; each compute logs it |
| Analytics Engine | measure, for cache and cost history | |
| Workers Logs and a Tail Worker, Access before the console, email on failure | later | useful, not speed |
| Hyperdrive, Vectorize, Pipelines, Secrets Store, Spectrum, Browser Run, Sandbox SDK | no | nothing here to speed up |

1 GiB between a machine and R2 (16 MiB parts, standard-4, two fresh machines, three rounds each, all 24 downloads had the right checksum; medians):

| | 16 at once | 32 at once | cf-ci today |
| --- | --- | --- | --- |
| Download, own gateway / public | 2.8 / 2.6 s | 1.8 / 2.5 s | 11.8 s, with unpacking |
| Upload (32 MiB parts), own gateway / public | 4.0 / 5.1 s | - | 16.2 s, with packing |

A single stream takes 12-20 s. Two earlier machines: 1.2-2.9 s and 3.3-7.2 s for the same download, so one machine proves nothing. One download there had a wrong checksum; parts were not retried in this test.
Also found: `setInactivityTimeout` is refused above 6 hours; active jobs now renew their inactivity timeout before 6 hours elapse.

## Not planned
- Memory snapshots, pause and resume, GPUs, macOS, Windows, ARM, more than 4 vCPU, KVM: Cloudflare Containers does not offer them.
- unkernel or computerplease as a job machine: about 2.5 s to start in a Durable Object and 5-10 times slower CPU, against 0.4 s and full speed here.
- Running GitHub Actions YAML: about a month, and those jobs get no bases, reuse or Turborepo cache.
- A pool of idle machines: start on the push webhook instead; nothing idles.

## Sources
runnersbench.com, aisandboxbench.com, github.com/kunchenguid/runner-up, github.com/pithings/unkernel, developers.cloudflare.com (Containers FAQ, snapshots), the public docs and blogs of about 50 sandbox and CI products. Speeds vendors publish about themselves were not used as targets.
