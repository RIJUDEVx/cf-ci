# Remote build cache

`remoteCache: ["turbo"]` injects `TURBO_API`, `TURBO_TOKEN` and `TURBO_TEAM` automatically, and the
control plane implements the Turborepo artifact protocol
(`packages/blobs/src/turbo.ts:7-18,55-191`, `packages/server/src/run.ts:914-917`).

A task's hash covers the files it reads, its environment and its `turbo.json` configuration. A
later job with the same hash restores the outputs instead of running the task. Reads fan out across
the scopes the job is granted; writes go only to its single write scope, so a fork cannot poison
main's cache (`blobs/src/turbo.ts:108-109,143-177`). Measured: 2/2 hits in 0.23 s
(`bench/speed.md:45`).

The key does not include CPU architecture, which is safe only while ARM and macOS are out of scope.
Bazel and Go `GOCACHEPROG` adapters are not implemented yet.
