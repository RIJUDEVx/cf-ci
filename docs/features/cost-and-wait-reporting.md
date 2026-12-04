# Cost and wait reporting

`GET /api/stats` returns wait count, p50/p95/max, counts by reason, cost total and cost by job,
plus machine-size advice (`packages/server/src/hub.ts:2158-2198`). `cf-ci stats --repository ...`
prints all of it in the terminal (`packages/cli/src/cli.ts:464-482`), and the console's `#/stats`
page shows the same.

`cf-ci resize --repository ...` turns the advice into a PR-ready table with current and suggested
sizes, the reason, p95 CPU/memory and the sampled cost of each job. It does not open the PR: the GitHub client has
no file-write method yet. Job cost is estimated from CPU, memory and disk at the full rate
(`packages/server/src/run.ts:66-75`); an idle CPU costs less in practice.
