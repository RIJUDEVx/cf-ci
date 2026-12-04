# Concurrency

Inspired by [Unlimited concurrency](https://docs.blacksmith.sh/blacksmith-runners/concurrency).

Blacksmith runs as many jobs at once as the pipeline asks for. cf-ci deliberately caps machines
per install (`maxMachines`, default 40, in `packages/server/src/config.ts:27` and
`packages/server/src/index.ts:20`) because the cap is the cap on spend. Jobs over the cap join one
queue rather than retrying on their own clock (`packages/server/src/hub.ts:342-424`), with manual
runs and `urgent` pull requests first, then the longest wait, and a large job that waited 30 s
keeps the next slot.

## What already scales wide

- `Job.matrix` takes `max` and `concurrency`; the reducer refuses to launch more than
  `concurrency` instances at once (`packages/pipeline/src/index.ts:550`,
  `packages/run/src/step.ts:940-966`).
- `Job.split` allows 1–256 shards (`packages/pipeline/src/index.ts:557,1291-1326`), over the
  commit's test files, weighted by earlier JUnit timings.
- Dynamic splitting gives each shard a queue of batches. A machine that boots late or runs slowly
  takes less work instead of idling others (`packages/server/src/queue.ts`,
  `packages/server/src/run.ts:251-275`, `packages/runner/src/job.ts:427-444`).
- The benchmark fan-out in `bench/harness/pipeline.ts` runs eight 4-vCPU containers per sample.

```ts
const test = yield* Job.split("test", {
  shards: 16,
  files: ["test/**/*.test.ts"],
  junit: ["reports/**/*.xml"],
  dynamic: true,
}, (shard) => Step.sh`pnpm vitest run ${shard.files}`)
```

## Still missing

- No adaptive shard count: `shards` is a literal in the frozen plan. Choosing it from queue depth
  would need a new plan field — report that change, don't edit `packages/plan/src`.
- No hedged launch. A 40-machine fan-out had ~11 machines boot 5–7 s late; a second machine after
  2 s would cut that tail. This is listed as open in `bench/speed.md:38`.
- The 40-machine cap is a policy, not a bug. Raising it is a cost decision, not a code fix.
