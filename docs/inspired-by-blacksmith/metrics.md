# Metrics

Inspired by [Metrics](https://docs.blacksmith.sh/blacksmith-observability/metrics).

Blacksmith collects machine metrics for every job automatically, so a user can see whether a job
is resource-constrained or overprovisioned. cf-ci does the same at the job level and adds
Effect-native process telemetry at the control-plane level.

## How cf-ci does it

- CPU user/system time and peak RSS are read from cgroups with a process fallback
  (`packages/runner/src/metrics.ts:28-50`) and attached to each step
  (`packages/runner/src/steps.ts:238-241`) and to the job
  (`packages/plan/src/protocol.ts:138-144`, `packages/server/src/attempt.ts:82-85`).
- They are persisted into D1 `job_metrics` with 30-day retention (`hub.ts:2143-2156`) and
  aggregated with wait percentiles and cost into `GET /api/stats` (`hub.ts:2158-2198`).
- `cf-ci stats --repository ...` prints wait percentiles, wait reasons, cost by job and machine-size
  advice (`packages/cli/src/cli.ts:464-482`). `cf-ci resize` turns the advice into a PR body.
- `packages/server/src/observability.ts` adds Effect 4 counters for HTTP requests, errors and
  latency, `http.request` and `api.request` spans, and an optional OTLP-JSON flush before a Worker
  suspends. It uses only the installed `effect` package.

## Gap

No network-byte or disk-I/O counters in `JobStats`, so "CPU-bound or waiting on the network?" is
still answered indirectly — relevant because one machine downloads at 518 MB/s while three
concurrent machines get 41–70 MB/s each (`bench/speed.md:76`). There is no collector-readable
`/metrics` endpoint and no automatic "constrained / overprovisioned" verdict beyond the static
thresholds in `recommendMachineSize`. Adding a graphical step gantt from the existing timestamps
is a smaller win.
