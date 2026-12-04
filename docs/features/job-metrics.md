# Job metrics

CPU user/system time and peak RSS are read from cgroups with a process fallback
(`packages/runner/src/metrics.ts:28-50`) and attached to each step and to the job
(`packages/runner/src/steps.ts:238-241`, `packages/plan/src/protocol.ts:138-144`). They are
persisted into the repository Hub's Durable Object SQLite `job_metrics` table with 30-day
retention (`packages/server/src/hub.ts:500-502,2143-2156`).

`GET /api/stats` adds wait percentiles by reason, cost breakdown and size advice
(`hub.ts:2158-2198`). The control plane also has Effect-native telemetry in
`packages/server/src/observability.ts`: HTTP request/error counters, latency histogram,
`http.request` spans in the control plane and `api.request` spans in the CLI's API client,
JSON CLI logs, and an OTLP-JSON flush when
`OTEL_EXPORTER_OTLP_ENDPOINT` is set.

Not yet present: network-byte and disk-I/O counters, and a collector-readable `/metrics` endpoint.
