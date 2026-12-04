# Right-sizing

Inspired by [Right-sizing](https://docs.blacksmith.sh/blacksmith-runners/rightsizing).

An oversized job pays for idle cores; an undersized one runs slowly or runs out of memory.
Blacksmith records CPU and memory for every job, suggests a different runner, and opens a PR.

## How cf-ci does it

- Per-step and per-job CPU µs and peak RSS come from cgroup v2/v1 with a process fallback
  (`packages/runner/src/metrics.ts:28-50`, `packages/runner/src/steps.ts:238-241`).
- `recommendMachineSize` (`packages/server/src/hub.ts:259-296`) needs at least three samples. It
  upsizes when p95 CPU or memory exceeds 85%, and downsizes when both fit under 65% of the next
  smaller size. Samples are kept for 30 days (`hub.ts:2143-2156`).
- The advice is exposed in `GET /api/stats` (`packages/server/src/api.ts:340-380`), in
  `cf-ci stats` (`packages/cli/src/cli.ts:464-482`) and on the console's run and stats pages.
- `cf-ci resize --repository owner/name` prints a PR-ready Markdown table with each job's current
  and suggested size, the reason, p95 CPU/memory and sampled cost.

```sh
cf-ci resize --repository acme/shop
```

## Gap

The command produces the PR body; it does not open the PR. `GitHubShape`
(`packages/github/src/client.ts:263-340`) has reads, checks, deployments and tree access, but no
method to write a file or open a pull request. Adding one is the next step. The 30-day window also
differs from Blacksmith's seven days; both are configurable if a shorter window is wanted.
