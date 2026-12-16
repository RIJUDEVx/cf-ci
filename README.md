# cf-ci

[![CI](https://github.com/RIJUDEVx/cf-ci/actions/workflows/ci.yml/badge.svg)](https://github.com/RIJUDEVx/cf-ci/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@rijudevx/cf-ci)](https://www.npmjs.com/package/@rijudevx/cf-ci)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

**Self-hosted CI that runs on your own Cloudflare account.** Write your
pipeline in TypeScript inside your repo's `ci/` folder, and cf-ci runs each
job on a Cloudflare Container that boots in about a second — with
dependencies already installed, caches shared across runs, and unlimited
parallel machines. You own the install, the machines, and the bill
(machine-seconds only).

```text
push / pull request ─▶ your cf-ci Worker ─▶ Cloudflare Containers ─▶ green or red check on GitHub
        ▲                    │
        └──── commit status / check run ────┘
```

> Early and experimental: expect breaking changes, and do not give it
> production credentials yet.

## A pipeline

```ts
// ci/index.ts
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
    // Jobs have no network unless they ask: package registries are enough here.
    const o = { base: deps, network: Network.registries } as const
    const check = yield* Job.make("check", o, Step.parallel(
      Step.sh`pnpm lint`,
      Step.sh`pnpm typecheck`,
    ))
    const test = yield* Job.split(
      "test",
      { ...o, shards: 4, files: ["test/**/*.test.ts"], junit: ["reports/*.xml"] },
      (s) => Step.sh`vitest run --reporter=junit --outputFile=reports/${s.index}.xml ${s.files}`,
    )
    yield* Job.make("build", { ...o, needs: [check, test] }, Step.sh`pnpm build`)
  }),
)

export default Repository.make({ pipelines: [ci] })
```

More complete, copy-paste versions live in [examples/](examples/):
Node + pnpm, Python + uv, and Go.

## Try it locally — no Cloudflare account

The whole control plane runs on your machine through Alchemy's local
emulation (Worker in workerd, Durable Objects and R2 emulated, job
containers via Docker):

```bash
pnpm install && pnpm build
deploy/local.sh        # needs Docker running
```

Open <http://localhost:1337> for the console. The operator token to sign in
with is `CF_CI_OPERATOR_TOKEN` in `.secrets/placeholder.env` (generated on
first run). Copy an [example](examples/) `ci/` folder into a test repo to
see real runs; cloning from GitHub additionally needs a `GITHUB_TOKEN` in
`.secrets/token.env` — see
[Getting started: try locally](docs/getting-started.md#option-a-try-it-locally-emulated-no-cloud-account).

## What you need

| To | You need |
| --- | --- |
| Try locally | Node ≥ 24, pnpm, Docker |
| Run for real | a Cloudflare account on a Workers Paid plan (Containers and Dynamic Workers are paid features), a GitHub repository, and either a fine-grained PAT or a GitHub App (below) |
| Write pipelines | TypeScript with the one `cf-ci` package (dev dependency for editor support: `pnpm add -D @rijudevx/cf-ci effect`, then `import ... from "@rijudevx/cf-ci/pipeline"`) |

### GitHub auth: pick one

| | Personal access token | GitHub App |
| --- | --- | --- |
| Setup | Create a fine-grained PAT scoped to your repo, add one repo webhook | One-time manifest flow (`deploy/create-app.mjs`) |
| Reports back as | Commit statuses (`cf-ci`, `cf-ci / <pipeline>`) | Check Runs with Approve/Cancel buttons |
| Fork PR approval | `cf-ci approve` CLI or console | GitHub button |
| Best for | Solo devs and small teams, fastest setup | Teams that want GitHub-native check UX, multiple repos |

Either way, one install serves every developer on the repo — see
[docs/team-setup.md](docs/team-setup.md).

## Install on your Cloudflare account

1. `pnpm install && pnpm build`
2. Choose GitHub auth (table above):
   - **GitHub App**: `node deploy/create-app.mjs https://ci.example.com my-cf-ci [org] [--deployments]`, then install the App on your repositories.
   - **Personal access token**: `export GITHUB_TOKEN=github_pat_...` (or `.secrets/token.env`), optionally with a repository webhook at `https://ci.example.com/github`.
3. `export CF_CI_PUBLIC_URL=https://ci.example.com CF_CI_REPOSITORIES=owner/repo`
   (for Docker in jobs, also `export CF_CI_TOOLCHAIN_APT=docker.io,docker-cli,docker-buildx,iptables`).
4. `CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN_FILE=... deploy/al.sh deploy --stage dev --yes`
   — or let the experimental wizard ask and run it for you: `node deploy/install.mjs --dry-run` shows the plan first.
5. `deploy/api.sh "/api/warm?size=standard-2&size=standard-3&size=standard-4" -X POST` until every size returns `true`, add the webhook, push, and watch the first check go green on GitHub.

Step-by-step with exact token permissions is in
[docs/getting-started.md](docs/getting-started.md); configuration, API,
upgrade and uninstall are in [docs/operations.md](docs/operations.md).

## Why it is fast

- [Bases](docs/pipelines.md#speed-features): snapshots the machine's disk once per key so later jobs boot with dependencies installed.
- [Reuse](docs/pipelines.md#speed-features): skips starting a machine when a passing run already matches the key, job definition, and machine.
- [Disks](docs/pipelines.md#speed-features): persists folders like `/var/lib/docker` across generations and bakes recent ones into start snapshots.
- [Workspaces](docs/pipelines.md#speed-features): passes a producer job's finished workspace to downstream jobs without re-checking out.
- [Test splitting and flaky retry](docs/pipelines.md#matrix-jobs-and-test-splitting): balances `Job.split` shards from JUnit timings and retries shards once when only known flaky tests fail.
- [Parallel steps](docs/pipelines.md#parallel-steps-and-summaries): runs `Step.parallel` steps concurrently on one machine.
- [Compute jobs](docs/pipelines.md#compute-jobs-jobcompute): `Job.compute` decides in a Worker isolate, with no machine to boot.
- [Caches and Turborepo](docs/pipelines.md#speed-features): restores keyed file caches and configures `TURBO_*` remote caching automatically under per-job `cache` rules and repo limits.
- [Results before saves](docs/pipelines.md#speed-features): reports the job verdict before uploading file caches, disk generations, and workspaces.

## Benchmark

Fast to start and to fetch, slow per CPU core and on disk writes (Cloudflare's largest machine is 4 vCPU). The suite, latest results, method, and caveats live in [bench/](bench/README.md).

## Status

**Works today** (all run on a test repository): push, pull request, merge queue (`Trigger.mergeGroup`), manual, scheduled, webhook, and pipeline triggers; checks, live logs, shell and Effect steps, parallel steps, dynamic matrix, conditions, retries, timeouts (with >6 h inactivity renewal), cancel, and re-run; bases, reuse, workspaces, Turborepo cache, streaming file caches with unchanged-key aliasing and incremental delta layers, `members` shared cache scope, cache rules, and repo size limits; test splitting and flaky retry; OCI services (Postgres, Redis) without Docker; custom job images (`Image.oci`); `workspaceInMemory`, `tmpInMemory`, `holdOnFailure`, `previewPort`, and diagnostic shell; OIDC tokens (`JobContext.oidcToken` + `/.well-known/openid-configuration` + `/.well-known/jwks.json`); `/api/stats`, `/api/audit`, and `NOTIFY_WEBHOOKS`; artifacts; run-once deploys (`Job.once`) with locks, crash recovery, and resolve; GitHub Environments and Deployments; sealed secrets (as a header the job never sees, or as a redacted variable); network off by default (with read-only Debian apt hosts when `Network.registries` is set); Docker in jobs (not for forks); disks with Docker's layers carried over; `Job.compute` decisions in a Worker isolate, with no machine.

**Built, not yet proven on real machines**: an environment's required reviewers, approval of fork pull requests, and the console page.

**Not yet**: platforms other than Cloudflare.

## Docs

- [docs/getting-started.md](docs/getting-started.md) — try locally, then install, then your first green check
- [docs/pipelines.md](docs/pipelines.md) — writing pipelines
- [docs/operations.md](docs/operations.md) — running an install: configuration, API, upgrade, uninstall
- [docs/team-setup.md](docs/team-setup.md) — multi-developer repo setup without a GitHub App
- [docs/architecture.md](docs/architecture.md) — how it works, for contributors
- [docs/roadmap.md](docs/roadmap.md) — roadmap
- [docs/features/](docs/features/) — cf-ci's features by name: machines, fan-out, warm starts, caches, disks, test splitting, CLI and observability
- [docs/design/](docs/design/) — original design notes
- [bench/README.md](bench/README.md) — benchmark suite, latest results, method, and caveats

## The npm package

One package on npm: [`@rijudevx/cf-ci`](https://www.npmjs.com/package/@rijudevx/cf-ci).

- In your repo: `pnpm add -D @rijudevx/cf-ci effect` gives your editor the pipeline API (`effect` is a peer dependency, so your pipeline and the package share one Effect instance)
  (`import { Pipeline, Job, Step, Trigger } from "@rijudevx/cf-ci/pipeline"`). The
  server provides the same modules when it evaluates `ci/index.ts`, so the
  import works on both sides.
- On your machine: `pnpm add -g @rijudevx/cf-ci` (or `pnpm dlx @rijudevx/cf-ci ...`) gives you
  the `cf-ci` command — dispatch, logs, secrets, approvals.
- Subpaths `@rijudevx/cf-ci/plan`, `@rijudevx/cf-ci/api` and `@rijudevx/cf-ci/vault` carry the plan
  contract, the operator-API client and the sealed-secrets cryptography
  the other two build on.

## Layout

```text
packages/          libraries that compose into an install
  plan             frozen contract
  pipeline         pipeline authoring API
  run              scheduler
  runner           runner inside the machine
  github           GitHub App and webhooks
  blobs            caches and artifacts
  vault            sealed secrets
  server           control plane (asset build in server/scripts)
  api              HTTP client and schemas
  console          web console
  cli              CLI
deploy/            the install: stack, setup, and operator commands
examples/          copy-paste ci/index.ts for Node, Python and Go repos
bench/             benchmark: vendored runnersbench, cf-ci runner, page, results
docs/              user and design docs
```

MIT licensed.
