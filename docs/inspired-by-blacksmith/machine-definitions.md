# Machine definitions

Inspired by [Machine definitions](https://docs.blacksmith.sh/blacksmith-caching/machine-definitions).

Blacksmith bakes repeated setup steps into a machine image so every job starts with its toolchain
already installed. cf-ci has three layers that do the same job.

## How cf-ci does it

- **Toolchain snapshot**: an install-wide apt list plus an operator script
  (`packages/server/src/config.ts:13-18,31-32`, `server/src/toolchain.ts:12-15`), snapshotted per
  machine size and primed (`hub.ts:2280-2296`). Every job starts from it.
- **Base** (`Base.make("toolchain", { key, steps })`): a repository-defined, expression-keyed setup
  whose result is snapshotted once per key and size. On a miss the job runs the steps while a
  builder bakes the snapshot (`hub.ts:1932-1939`). Make the key content-derived — for example
  `Expr.filesHash("pnpm-lock.yaml")` — so a PR hits main's base instead of reinstalling.
- **OCI job images** (`Image.oci`): a repository can name a container rootfs; the control plane
  proxies the pull and the runner unpacks it under `unshare --root`
  (`packages/runner/src/oci-job.ts:33-42,80-92`, `server/src/oci.ts`).

## Gap

There is no repo-authored machine definition baked once per image digest: `Image.oci` still pulls
and unpacks a rootfs for the job. First use of a large image cost 10.7–18.3 s in our measurements
(`bench/speed.md:52`), while a warm pull-through costs ~0 s. Baking the unpacked rootfs into a
start snapshot keyed by digest would remove that first-use cost.
