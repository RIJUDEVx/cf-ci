# File caches

`Cache.make("deps", { key, restore, paths })` restores matching archives before a job's steps and
saves the named paths after the verdict (`packages/pipeline/src/index.ts:392-400`).

- Storage is `cache/{repo}/{scope}/{name}/{key}`; the two scopes are `trusted` (written by passing
  protected jobs) and `members` (written by member branches and same-repo PRs). Forks only read
  `trusted` (`packages/blobs/src/cache.ts:22-29`, `packages/server/src/policy.ts:11-12,84-94`).
- Restore streams 16–32 parts at once and unpacks while downloading; save packs in memory and
  uploads after the verdict, so a failed job never waits for an upload
  (`packages/runner/src/cache.ts`, `packages/runner/src/archive.ts`).
- An unchanged key writes a zero-byte alias instead of re-uploading, and a prefix hit uploads only
  changed delta layers (`packages/server/src/run.ts:1069-1107`).
- A cache that costs more than it saves is warned about in the job log when restore exceeds 10 s.

Live 1 GiB numbers: restore 5.5 s, save 10.5 s (`bench/cf-ci.json`). Keep the key content-derived
so the cache is shared across branches and PRs.
