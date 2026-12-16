# cf-ci

Self-hosted CI on Cloudflare Containers: write your pipeline in TypeScript
inside your repo's `ci/` folder, and cf-ci runs each job on a Cloudflare
Container that boots in about a second — with dependencies pre-installed
into reusable bases, caches shared across runs, and parallel machines on
demand. You own the install, the machines, and the bill (machine-seconds
only).

```text
push / pull request ─▶ your cf-ci Worker ─▶ Cloudflare Containers ─▶ green or red check on GitHub
```

Source, full documentation and benchmarks:
<https://github.com/RIJUDEVx/cf-ci>

## Get started

Install the authoring package (and Effect, its peer) in the repository
whose CI you want cf-ci to run:

```bash
pnpm add -D @rijudevx/cf-ci effect
```

Write `ci/index.ts`:

```ts
import * as Effect from "effect/Effect"
import { Base, Expr, Job, Network, Pipeline, Repository, Step, Trigger } from "@rijudevx/cf-ci/pipeline"

const deps = Base.make("deps", {
  key: Expr.filesHash("pnpm-lock.yaml"),
  steps: Step.sh`npm i -g pnpm && pnpm install --frozen-lockfile`,
})

const ci = Pipeline.make(
  "ci",
  { on: [Trigger.push({ branches: ["main"] }), Trigger.pullRequest({ branches: ["main"] })] },
  Effect.fn(function* () {
    const o = { base: deps, network: Network.registries } as const
    const check = yield* Job.make("check", o, Step.parallel(
      Step.sh`pnpm lint`,
      Step.sh`pnpm typecheck`,
    ))
    yield* Job.make("test", { ...o, needs: [check] }, Step.sh`pnpm test`)
  }),
)

export default Repository.make({ pipelines: [ci] })
```

Then install a cf-ci control plane on your own Cloudflare account and point
it at your repo. The step-by-step guide (local emulation with no cloud
account, exact GitHub/Cloudflare token permissions, first green check) is
in [Getting started](https://github.com/RIJUDEVx/cf-ci/blob/main/docs/getting-started.md).

For command-line use anywhere:

```bash
pnpm add -g @rijudevx/cf-ci
cf-ci dispatch --repository owner/repo --pipeline ci
```

## Documentation

- [Getting started](https://github.com/RIJUDEVx/cf-ci/blob/main/docs/getting-started.md) — local try, install, first run
- [Writing pipelines](https://github.com/RIJUDEVx/cf-ci/blob/main/docs/pipelines.md)
- [Operations](https://github.com/RIJUDEVx/cf-ci/blob/main/docs/operations.md) — configuration, API, upgrade, uninstall
- [Team setup](https://github.com/RIJUDEVx/cf-ci/blob/main/docs/team-setup.md) — multi-developer repos without a GitHub App
- [Examples](https://github.com/RIJUDEVx/cf-ci/tree/main/examples) — Node + pnpm, Python + uv, Go

## Notes

- Requires Node ≥ 24. Running jobs for real needs a Cloudflare account on
  a Workers Paid plan (Containers and Dynamic Workers are paid features).
- GitHub auth can be a fine-grained personal access token (no GitHub App
  installation) or a GitHub App.
- Early and experimental: expect breaking changes.

MIT licensed.
