# Workspaces

`Job.make("package", { from: build.workspace }, ...)` starts the consumer on the producer's finished
files: checkout, node_modules and build output are already there. The dependency edge is the
`from` field itself (`packages/pipeline/src/index.ts`).

Below 2 GiB the producer archives only its workspace folder to R2 and the consumer restores it on
its normal start snapshot; at or above 2 GiB the producer's machine snapshot is reused. Only the
workspace folder carries over on the archive path (`docs/pipelines.md`).

Measured: a 200 MB build was archived in 3.2–3.9 s and restored in 1.3–3.7 s, and the next job
started 5.1–5.7 s after the producer's verdict, down from 31 s (`docs/roadmap.md:52`).

A failed producer does not hand over its workspace: `from` waits on that job's success. Workspaces
do not grant new rights — the consumer runs with its own job's permissions.
