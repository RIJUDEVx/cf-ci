# Test splitting

`Job.split("test", { shards, files, junit, dynamic: true }, ...)` divides the commit's matching
test files by earlier JUnit timings, longest first, and gives each shard a batch of work
(`packages/pipeline/src/index.ts:1291-1326`, `packages/plan/src/evaluate.ts:122-144`). The file list
fails closed when truncated, so a split cannot silently skip tests (`packages/github/src/files.ts:54-63`).

Dynamic splitting keeps one queue in the run's Durable Object: shards ask for the next batch and a
slow machine takes less work (`packages/server/src/queue.ts`, `server/src/run.ts:251-275`). A test
that failed and then passed on the same commit is recorded as flaky; a job whose failures are all
known flaky is retried once, and a split retries only the affected files
(`server/src/run.ts:183-192`, `hub.ts:1991-2029`).

Measured with 13 files / 78 s: 30.2 / 22 / 26 s on three shards without timings, and
25.6 / 26.4 / 27.4 s with dynamic batches (`docs/roadmap.md:53`). There is no test-to-source
dependency map for affected-test selection yet.
