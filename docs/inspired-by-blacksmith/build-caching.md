# Build caching

Inspired by [Turborepo Build Caching](https://docs.blacksmith.sh/blacksmith-caching/turborepo-build-caching).

Blacksmith transparently stores task outputs under a hash of inputs and restores them on a later
job with matching inputs, across branches. cf-ci implements the Turborepo remote-cache protocol
natively.

## How cf-ci does it

- `/v8/artifacts/status`, batch GET, HEAD and PUT, preflight and events are implemented in
  `packages/blobs/src/turbo.ts:7-18,55-191`, with the object layout
  `turbo/{repo}/{scope}/{hash}` (`:20-25`).
- Tokens carry `read: [...cacheRead], write: writeScope`; reads fan out across scopes and writes
  only to the one write scope (`server/src/run.ts:914-917`, `blobs/src/turbo.ts:108-109,143-177`).
  Fork jobs get read-only access, so a PR cannot poison main's build cache.
- `remoteCache: ["turbo"]` injects `TURBO_API`, `TURBO_TOKEN`, `TURBO_TEAM` and
  `TURBO_REMOTE_CACHE_READ_ONLY` automatically (`run.ts:914-917`, `runner/src/job.ts:676-680`).
- Measured: 2/2 remote hits in 0.23 s (`bench/speed.md:45`).

## Limitations

The cache key does not include CPU architecture (`turbo.ts:20-25`). That is safe while ARM and
macOS are out of scope (`docs/roadmap.md:106`), but should be fixed before they are added. There
are no native adapters for Bazel or Go's `GOCACHEPROG` yet; those are the next two protocols worth
adding beside `turbo.ts`.

To make a cache hit across branches, key it on file contents (`Expr.filesHash`) and keep
branch-specific values in the job's environment, not in the base steps.
