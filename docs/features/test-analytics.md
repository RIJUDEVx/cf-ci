# Test timings and flaky tests

The runner parses JUnit reports from split jobs and sends per-file and per-case timings to the
control plane (`packages/runner/src/job.ts:519-525`). The Hub keeps a moving average per suite and
file and reads it once at admission to weight the next split
(`packages/server/src/hub.ts:1991-2029`, `packages/server/src/run.ts:242-245`).

A test that fails and later passes on the same commit is marked flaky. A failed job whose failed
tests are all known flaky is retried once on another machine after at most 2 s; a split retries
only the files that held a failing test (`packages/run/src/step.ts:554-572`). Timings and flaky
state are kept in the repository Hub's Durable Object SQLite and aged with the job metrics
(`packages/server/src/hub.ts:500-502,1991-2029`).
