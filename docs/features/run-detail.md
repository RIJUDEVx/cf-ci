# Run detail and history

`GET /api/runs?repository=&before=&limit=` lists runs; `GET /api/runs/:id` returns a run with jobs,
steps, timings, cost and size advice (`packages/server/src/api.ts:156-174`). The CLI's `cf-ci runs`
and `cf-ci show` print the same, and the console's `#/runs` and `#/run/<id>` pages render them.

Each job records `delivered → queued → start → claim → finish → publish` and `bootMs`
(`packages/api/src/schemas.ts:67-75`). Step buttons link to the log at a line
(`packages/console/src/app.ts:232,454-462`). Audit, schedules, caches and stats are separate views.

Filters are currently repository/before/limit only; there is no run-to-run comparison view or
graphical step gantt, although steps already carry `startedAt` and `finishedAt`.
