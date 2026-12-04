# Job logs

`cf-ci logs <run-id>` prints one attempt's log; `--job`, `--key` and `--follow` narrow and stream it
(`packages/cli/src/cli.ts:229-255`). The transport is
`GET /api/attempts/:id/events?from=&wait=` (`packages/server/src/api.ts:271-274`); log events are
rows `(seq, at, json)` in the attempt's Durable Object (`packages/server/src/attempt.ts:122,444`).

The console shows steps with line-deep links. Effect logs from the control plane are structured
JSON in the CLI and carry `http.method`/service annotations through `withSpan` and `annotateLogs`.

There is no cross-run full-text search or error histogram yet. An internal substring query builds
the failed-step text for GitHub checks (`attempt.ts:858-865`), not a user-facing search.
