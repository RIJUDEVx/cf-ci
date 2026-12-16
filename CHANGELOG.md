# Changelog

All notable changes to cf-ci are documented here. The npm package is
[`@rijudevx/cf-ci`](https://www.npmjs.com/package/@rijudevx/cf-ci);
versions below refer to it.

## 0.1.1 — 2026-12-16

- The npm package page now has a README with install and getting-started
  instructions.
- Published as `@rijudevx/cf-ci`: the bare `cf-ci` name is rejected by the
  npm registry staging endpoint ("version uniqueness check failed") for
  every tarball, while the scoped name stages and publishes fine.
- Pipelines now import from `@rijudevx/cf-ci/pipeline`. The evaluator
  still resolves the previous `cf-ci/pipeline` and `@cf-ci/pipeline`
  spellings, so existing `ci/index.ts` files keep working.

Install or upgrade:

```bash
pnpm add -D @rijudevx/cf-ci effect
```

## 0.1.0 — 2026-12-16

First npm release: one package, `@rijudevx/cf-ci`, containing everything a
user needs to author pipelines and drive an install.

- `cf-ci/pipeline` (now `@rijudevx/cf-ci/pipeline`): the pipeline authoring
  API — `Pipeline`, `Job`, `Step`, triggers, bases, caches, disks,
  services, secrets. Types ship as TypeScript source (`dist-src`), so
  `allowImportingTsExtensions` must be enabled for editor typechecking.
- The `cf-ci` CLI: dispatch and watch runs, stream logs, manage secrets,
  schedules and caches, approve fork pull requests.
- `effect` is a peer dependency, so your pipeline and the package share
  one Effect instance.
- The server evaluator resolves the published specifiers to its bundled
  copies, so the same import works in your editor and on the server.

Also in this release (the squashed commit behind 0.1.0):

- Publish follow-ups for personal-access-token mode: job commit-status
  publishing is deduped after a job finishes, and `CF_CI_PROTECTED_BRANCHES`,
  `statusContext`, `statusDescriptions` and job `commitStatus` are documented
  and tested.
- Try cf-ci with no cloud account: `deploy/local.sh` runs the full stack
  through Alchemy's local emulation (workerd + Docker containers).
- `node deploy/install.mjs --dry-run` shows an experimental installer
  wizard's preflight, questions and plan.
- Copy-paste examples for Node + pnpm, Python + uv and Go under
  `examples/`, evaluated by a test so they cannot drift from the API.
- `docs/getting-started.md`: local try, exact GitHub/Cloudflare token
  permissions, first green check, backup/upgrade/uninstall.
- This repository now runs its own CI on GitHub Actions, which caught and
  fixed several Linux-only bugs in the runner: GNU tar argument order for
  delta archives, a child-process stdout race against the evaluator output
  cap, `diskChanged` clock-skew handling, and platform-dependent tests.
