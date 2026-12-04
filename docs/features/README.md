# Features

cf-ci's own names for the things a CI system needs: machines that start warm, work that is reused,
tests split across containers, and enough telemetry to see why a job waited.

## Running jobs

- [Machine sizes](machine-sizes.md) — the four container sizes and how a job's request is mapped.
- [Fan-out and queues](fan-out-and-queues.md) — parallel jobs, shard counts, waiting and scheduling.
- [Warm starts](warm-starts.md) — base snapshots and the toolchain disk.
- [Checkout packs](checkout-packs.md) — depth-1 pack made while the machine boots.
- [Held jobs and shell](held-shell.md) — keeping a failed machine for inspection.
- [Workspaces](workspaces.md) — handing a finished workspace to the next job without checkout.
- [Services and artifacts](services-and-artifacts.md) — sidecar images and named outputs.
- [Triggers and schedules](triggers-and-schedules.md) — what starts a run, including early starts.
- [Audit and job identity](audit-and-identity.md) — OIDC tokens, audit log and notifications.

## Reuse and warm state

- [File caches](file-caches.md) — keyed, scoped, streamed archives with delta layers.
- [Disk generations](disk-generations.md) — persistent folders, compare-and-set, baked snapshots.
- [Bases and job images](bases-and-images.md) — baking setup into a snapshot or a rootfs.
- [Docker layers](docker-layers.md) — carrying `/var/lib/docker` between jobs.
- [Remote build cache](remote-build-cache.md) — Turborepo outputs under a content hash.

## Testing and reporting

- [Test splitting](test-splitting.md) — shards, dynamic batches and flaky retries.
- [Test timings and flaky tests](test-analytics.md) — JUnit attribution and moving averages.
- [Job metrics](job-metrics.md) — CPU, memory and Effect-native control-plane telemetry.
- [Cost and wait reporting](cost-and-wait-reporting.md) — `/api/stats`, `cf-ci stats`, `cf-ci resize`.
- [Size advice](size-advice.md) — when a job is on the wrong machine.
- [Run detail and history](run-detail.md) — runs, jobs, steps and timeline.
- [Job logs](job-logs.md) — streaming an attempt's log.

## Running the install

- [CLI](cli.md) — the operator commands.
- [Permissions and approvals](permissions-and-approvals.md) — protected code, forks, secrets.
- [Network egress](network-egress.md) — allowed hosts, registries and the egress gateway.
- [GitHub App setup](github-app-setup.md) — connecting a repository.
