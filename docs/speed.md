# Speed findings (spikes/speed, 2026-12-01, Cloudflare standard-4, cloudflare/debian-trixie, near India)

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
