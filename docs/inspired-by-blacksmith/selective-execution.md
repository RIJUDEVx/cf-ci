# Selective execution

Inspired by [Vitest Test Selection](https://docs.blacksmith.sh/blacksmith-selective-execution/vitest).

Blacksmith's Vitest plugin records which modules a test depends on and runs only tests affected by
the change. cf-ci currently takes the other route: run every matching test file, but split it
across as many machines as useful.

## How cf-ci does it

- `Job.split("test", { shards, files, junit }, ...)` shards the commit's matching test files by
  earlier JUnit timings, longest first (`packages/pipeline/src/index.ts:1291-1326`,
  `packages/plan/src/evaluate.ts:122-144`). The file list fails closed when it is truncated, so a
  split can never silently skip tests (`packages/github/src/files.ts:54-63`).
- Dynamic splitting hands out batches from one queue; a slow machine takes less work
  (`packages/server/src/queue.ts`, `packages/server/src/run.ts:251-275`).
- A test that failed and then passed on the same commit is recorded as flaky. A job whose failed
  tests are all known flaky is retried once on another machine, and a split retries only the
  files that held a failing test (`packages/server/src/run.ts:183-192`, `hub.ts:1991-2029`,
  `packages/run/src/step.ts:554-572`).
- `Expr.filesChanged` can skip a whole job when none of its declared paths changed.

Measured with 13 files / 78 s of tests: three shards finished in 30.2 / 22 / 26 s without
timings, and 25.6 / 26.4 / 27.4 s with dynamic batching (`docs/roadmap.md:53`).

## Gap

There is no test-to-source dependency map, so a change to `src/foo.ts` outside the test globs
still runs the full suite. Implementing that needs changed paths carried in the run facts, a
repository-checked-in manifest, and intersection before batching — with an empty list failing
closed. It would be the largest speed win here, but a false skip is a real correctness risk. A
clean authoring flag would need a frozen `packages/plan/src` change.
