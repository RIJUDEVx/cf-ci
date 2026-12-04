# Bases and job images

Two ways to give a job a prepared filesystem:

- **Base** (`Base.make`): a keyed setup run once by a throwaway machine and snapshotted per size.
  Later jobs with the same key boot straight from it, skipping the steps
  (`packages/server/src/hub.ts:1932-1939`, `packages/server/src/run.ts:700-720`).
- **Job image** (`Image.oci`): a repository names an OCI rootfs. The control plane proxies the
  pull and the runner unpacks it under `unshare --root`
  (`packages/runner/src/oci-job.ts:33-42,80-92`, `packages/server/src/oci.ts`).

A workspace (`from: otherJob.workspace`) is the third form: the consumer starts with the producer's
finished files and skips checkout — an archive below 2 GiB, a machine snapshot above it
(`docs/pipelines.md`).

First use of a large OCI image cost 10.7–18.3 s; a warm pull-through is ~0 s (`bench/speed.md:52`).
Baking the unpacked rootfs into a snapshot keyed by digest is still to be done.
