# Fan-out and queues

`Job.matrix` has `max` and `concurrency`, and the reducer refuses to launch more than
`concurrency` instances at once (`packages/pipeline/src/index.ts:550`,
`packages/run/src/step.ts:940-966`). `Job.split` allows 1–256 shards of the commit's test files,
weighted by earlier timings (`pipeline/src/index.ts:1291-1326`).

Dynamic splitting gives shards a shared queue of short batches: a machine that boots late or runs
slowly takes less work instead of idling the others (`packages/server/src/queue.ts`,
`server/src/run.ts:251-275`, `runner/src/job.ts:427-444`).

There is a deliberate install-wide cap (`maxMachines`, default 40). Jobs past the cap join one
queue rather than retrying: manual runs and `urgent` pull requests first, then the longest wait;
a small job breaks a tie and a large job waiting 30 s keeps the next slot
(`packages/server/src/hub.ts:342-424,393-404,2113-2138`). The machine cap is configurable per install; the ordering rules and priority are currently
fixed in code (`packages/server/src/hub.ts:393-404`, `packages/server/src/run.ts:113-117`).

Still open: adaptive shard counts (a frozen-plan change) and a hedged second machine when the first
has not claimed after 2 s (`bench/speed.md:38`).
