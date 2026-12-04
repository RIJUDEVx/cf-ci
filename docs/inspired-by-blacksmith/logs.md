# Logs

Inspired by [CLI Logs](https://docs.blacksmith.sh/blacksmith-cli/logs).

Blacksmith adds organization-wide log search with a query language (`level:error`, `repo:`,
`job_name:`, exact phrases) and a histogram of error counts. cf-ci's log tooling is currently
per-run.

## How cf-ci does it

- `cf-ci logs <run-id>` prints a job's log; `--job`, `--key` and `--follow` narrow and stream it
  (`packages/cli/src/cli.ts:229-255`).
- Logs are event rows `(seq, at, json)` in the attempt's Durable Object storage
  (`packages/server/src/attempt.ts:122,444`), read sequentially through
  `GET /api/attempts/:id/events?from=&wait=` (`packages/server/src/api.ts:271-274`).
- The console shows steps with line-deep links (`packages/console/src/app.ts:454-462`).
- Effect-native structured logs and spans were added in `packages/server/src/observability.ts`:
  JSON loggers in the CLI and `http.request` / `api.request` spans. They are inert unless
  `OTEL_EXPORTER_OTLP_ENDPOINT` is set.

## Gap

No full-text index, no cross-run search, no query language and no histogram. There is one internal
substring query used to build a failed step's check-run text (`attempt.ts:858-865`), not a search
feature. The next step is a SQLite FTS5 index populated in the same transaction as the event row,
an `/api/logs/search` endpoint, and `cf-ci logs --query`.
