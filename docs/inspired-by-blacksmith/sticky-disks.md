# Sticky disks

Inspired by [Sticky Disks](https://docs.blacksmith.sh/blacksmith-caching/dependencies-sticky-disks).

Blacksmith mounts a saved disk at a path in about three seconds and lets a protected job commit a
new snapshot. cf-ci's `Disk.make("docker", { path: "/var/lib/docker" })` is the same idea with a
stronger trust rule.

## How cf-ci does it

- A disk is a keyless named folder with a generation chain in the repository's Durable Object
  (`packages/pipeline/src/index.ts:402-408`, `packages/server/src/hub.ts:55-56,1957-1981`).
- Only a passing job on protected code can publish a generation; a member PR, fork or `Job.once`
  reads but never writes (`packages/server/src/run.ts:918-930`). Compare-and-set drops a stale
  save, and the replaced generation stays alive for in-flight downloads.
- Recent generations are **baked into the start snapshot**, so a job does not download them:
  first step after about 1 s instead of ~13 s (`hub.ts:1901-1923`). Bakes are trusted and their
  builder has no checkout, steps, caches or user image (`run.ts:598-606`). The cadence is one new
  bake per three minutes (`hub.ts:37`), which keeps a new generation from main visible to PRs
  quickly while bounding snapshot churn.
- Restoring an unbaked disk is ~2.2 s for a small one and 9–11 s for 500 MB / 50k files; baked,
  the whole job finishes in ~3 s (`bench/speed.md:74`).

## Gap

A Blacksmith sticky disk can be keyed, and a job gets its own copy-on-write view. cf-ci has one
generation chain per disk name per repository. Splitting it by key would need changes to the disk
table, object keys, compare-and-set and bake logic, and would weaken the "only protected code
writes" rule. PRs already read main's generation, so this is not needed for cross-branch reuse.
