# Run history

Inspired by [Run History](https://docs.blacksmith.sh/blacksmith-observability/history).

Blacksmith's run history searches and filters past jobs, compares runs, and jumps from a step in
the timeline to the relevant log lines. cf-ci has a run list and a detailed run view today.

## How cf-ci does it

- `GET /api/runs?repository=&before=&limit=` (`packages/server/src/api.ts:156-162`), the CLI's
  `cf-ci runs` and the console's `#/runs` list with "Load more".
- `GET /api/runs/:id` (`api.ts:169-174`), `cf-ci show`, and the console's `#/run/<id>` show jobs,
  steps, per-job timing, cost and size advice.
- Each job's timeline carries `delivered → queued → start → claim → finish → publish` plus
  `bootMs` (`packages/api/src/schemas.ts:67-75`), rendered in the console. Step buttons link to
  the log at a line (`packages/console/src/app.ts:232,454-462`).
- Audit, schedules, caches, stats and wait reasons are separate pages and API endpoints.

## Gap

Filters are only repository/before/limit — no status, pipeline, branch, sha, actor or time range.
There is no run-to-run comparison and the step timeline is a list of deltas, not a graphical gantt,
although the steps already carry `startedAt` and `finishedAt`. The cheapest next additions are a
`GET /api/runs/compare?left=&right=` endpoint and a `#/compare/<a>/<b>` console view reusing the
existing wire types.
