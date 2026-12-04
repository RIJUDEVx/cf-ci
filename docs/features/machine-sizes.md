# Machine sizes

A job declares `machine: { cpu, memoryMiB, diskMiB }`. `sizeOf` picks the smallest standard size
that meets the request (`packages/server/src/run.ts:109-110`), rounding up.

| Size | CPU | Memory | Disk |
| --- | --- | --- | --- |
| standard-1 | 0.5 | 4 GiB | 8 GB |
| standard-2 | 1 | 6 GiB | 12 GB |
| standard-3 | 2 | 8 GiB | 16 GB |
| standard-4 | 4 | 12 GiB | 20 GB |

A Cloudflare Container is capped at 4 vCPU, so there is no larger size: work that needs more
capacity has to be split across containers (see [fan-out](fan-out-and-queues.md)). Sizes that fail
to start are rested before retry (`packages/server/src/hub.ts:1809-1815`). See
[size advice](size-advice.md) for when a job is on the wrong one.
