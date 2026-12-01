# Rationale: pipeline as data

File cites are under `packages/` of Alchemy's repository unless they say otherwise. `usage.md` is the caller's view, `sketch.ts` the shape.

## Problem

Build a self-hosted CI and deploy system on Alchemy with GitHub Actions' features, written in Effect, that runs any Linux command on any sandbox Alchemy supports. Two things make the shape non-obvious. Pipeline code is user code, sometimes hostile, yet something trusted must schedule it, hold its locks and hand it production credentials. And the job must outlive its supervisor: a Cloudflare exec dies with its scope (`cloudflare/src/Containers/ContainerClient.ts:143-151`), Alchemy's sandbox agent keeps 1 MiB of output and restarts its process ids from `p1` (`alchemy/src/SandboxAgent.ts:65-67,242`), and no document says an exec survives a Durable Object restart. The 11 decisions in grounding are constraints.

## Usage (caller's view)

See `usage.md`. Its three pipeline files were typechecked against `sketch.ts` and effect 4.1.5; so were four intended errors (branching on an `Expr`, `retry` on `Job.once`, a step outside a job, a wrong success type). The server-side snippets (stack, policy, pools) were not typechecked. The check found two inference defects under `Effect.fn`, both fixed: a two-argument pipeline body became `any`, and empty `inputs` became `never`. Both are traps for this API style, so keep a type test for them.

## Shape

```
 repo ci/*.ts                                   operator's Policy
      | evaluator sandbox (no secrets)                |
      v                                               v
 Plan + bundle --decodePlan--> RepoHub --grants--> Run.step(plan, state, event) -> state + outbox
 (R2, by digest)               one DO per repo      one DO per run, pure reducer        |
                               plan cache, locks,                                       | Launch / Destroy
                               deliveries, schedules                                    v
                                                    Attempt <--claim, sync-- runner in SandboxPlatform
 GitHub checks + deployments <--Publish (projection)  one DO per attempt: lease, log, injection
                                                    Vault: one DO per environment
```

**Data first.** `Plan` is every pipeline of one commit, including triggers, so an event selects from a plan and never evaluates. `RunState` is a list of instance states plus the last applied `seq`. Dominant reads: "what is ready" is one scan of at most a few hundred instances; "who holds lock L" is one row in RepoHub; "live log" goes to one Attempt object and never touches the Run; "what does this PR change" is a diff of two plans.

**Load-bearing decisions**

1. *The plan is the authority on shape, the grant on power.* A forged plan from a hostile pull request is still only data: what it receives is decided by the provenance of its definition. `decodePlan` is the only door (validate at boundaries).
2. *A pure reducer, not a workflow engine.* A workflow engine replays user code from the top and stores activities (`cloudflare/src/Workflows/DurableObjectEngine.ts:19-24`, present in beta.87). With a data plan there is nothing to replay: state is a row. Control-plane upgrades mid-run are safe because state is versioned data, not a position in code. Run-once stops fighting an engine whose runs are "retried when cut short".
3. *The sandbox dials out.* The platform seam is `launch`, `touch`, `destroy`, `list`. The runner is the sandbox's main process, owns the steps, spools logs to its own disk, and pushes. Nothing is reattached, so the unproven fact shrinks from "an exec and its log survive" to "the container survives and can still reach us".
4. *The claim is the point of no return.* Before it, no user code ran, so relaunching is safe even for a deploy. After it, `Once` becomes `unknown`. This gives decision 7 an exact line.

**Dynamic things, honestly.** Dynamic matrix: `Job.matrix` is a template node; the reducer expands it when `over` is known, keyed by value, capped by a mandatory `max`. Its body is built once with a symbolic element, so you cannot branch in TypeScript on a dynamic element; use `when`, or a step program, which receives the real decoded value. Static matrix: `Effect.forEach`. Conditions: a total expression language of 12 operators over outputs, statuses, inputs, event fields and git tree facts. `Absent` is contagious; an absent `when` is false. With no `when`, a job runs only if all its `needs` succeeded; an explicit `when` replaces that rule. A pipeline in which every job was skipped fails unless it says `whenNothingRuns: "pass"`. Anything richer is computed in a `Step.run` and branched on as a boolean output, at the cost of a job. Reuse: functions and npm packages, resolved at evaluation; there is no run-time reuse registry. Not expressible: a job set whose *steps or edges* depend on a running job's result. You over-declare and skip.

**Effect step bodies.** The evaluator bundles `ci/index.ts`, evaluates it, and submits plan and bundle together. A `Program` step in the plan is an id plus wire schemas. In the job's sandbox the runner starts its own JS runtime as a child inside the job's root filesystem, loads that bundle by hash, re-evaluates it under the same frozen Clock and Random with no network, checks the digest (`PlanDrift` otherwise), finds the step, decodes `input`, provides `ChildProcessSpawner`, `FileSystem`, `Path`, `HttpClient`, `Scope`, `JobContext`, runs it, encodes the `Exit`. So closures over plan-time constants work; anything from run time must arrive through `input`. Re-evaluation takes `ci/**` and the `reads` files of the definition commit, which ship inside the bundle archive. Retry schedules inside a body are ordinary `Schedule`s; retries of a *job* are data (`times`, error tags, backoff). A JS runtime that works on any Linux image has a precedent: `aws/src/ECS/CreateSandbox.ts:190-194`.

**Interface depth.** A pipeline author learns `Pipeline`, `Job` (3 constructors), `Step` (4), `Expr`, and small value modules. An operator learns `ControlPlane.make`, a pool, one policy function. An adapter author learns four calls. Hidden: evaluation, scheduling, leases, log transport, snapshots, git and OCI proxying, GitHub projection, encryption. Exposed and unavoidable: `Expr` is not a value; `Job.once` needs a lock; `input` is explicit. Encoded in types: no retry on `once`; steps only inside jobs; no side effects in descriptions (`R` is only `PipelineScope | PlanFiles`); grants fixed per run.

### Module map

| Module | Owns | Runs in |
| --- | --- | --- |
| `@ci/plan` | Plan and Expr schemas, `decodePlan` | everywhere |
| `@ci/pipeline` | authoring constructors | evaluator, program host |
| `@ci/runner` | evaluate, program host, steps, spool, OCI root filesystems, services, cache and artifact transfer | sandbox |
| `@ci/server/run` | `step`, expression evaluation, outbox | Run DO |
| `@ci/server/hub` | deliveries, plan cache, admission, locks, schedules, run index, sweeper | RepoHub DO |
| `@ci/server/attempt` | claim, lease, log, egress injection | Attempt DO + egress entrypoint |
| `@ci/server/vault` | sealed secrets | Vault DO |
| `@ci/server/github` | App auth, webhook decode, checks and deployments projection | Worker |
| `@ci/<platform>` | `SandboxPlatform` adapter | Worker init |
| `@ci/console`, `@ci/cli` | two callers of `Operator` | Worker, laptop |

Alchemy pieces: DOs declared inside Worker init as the engine does (`cloudflare/src/Workflows/DurableObjectEngine.ts:49-66,120-147`); timers with `makeCallback` (`alchemy/src/Callback.ts:326`), at least once, which `seq` absorbs; `R2.PresignPutObject`; `SecretsStore.ReadSecret:34`; `GitHub.fromApp` (`github/src/Credentials.ts:101`); the `access` prop (`cloudflare/src/Workers/Worker.ts:690`). Webhooks use a plain signed route, not `RepositoryEventSource`: that provisions a per-repository hook (`github/src/RepositoryEventSourceLive.ts`), and `check_run.rerequested` goes only to the App. GitHub calls use distilled operations that exist: `checks.create/update`, `repos.createDeployment/createDeploymentStatus/getEnvironment`, `apps.createFromManifest/listWebhookDeliveries/redeliverWebhookDelivery`, `actions.listEnvironmentVariables/listEnvironmentSecrets`.

### State machine and crashes

Each transition is one SQLite transaction: state + `seq` + outbox rows. An alarm drains the outbox; every command is idempotent by key. "Crash" means the Worker/DO dies at that point.

Run: `planning -> rejected | active -> (waiting-for-person <-> active) -> done`.

| Instance transition | Crash just before | Crash just after |
| --- | --- | --- |
| delivery received -> run `planning` | no 2xx; a 5-minute sweep lists failed deliveries and redelivers | delivery id is the key; redelivery is a no-op |
| `planning` -> `active` / `rejected` | evaluation reruns; same tree, same digest | plan and grants already fixed |
| `Blocked` -> `AwaitingApproval` / `AwaitingLock` | recomputed from state | approval binds to plan digest + instance; repeat is a no-op |
| lock granted | RepoHub re-grants to the same holder | same |
| -> `Attempting/Intended` | nothing launched | outbox launches; attempt id is the platform key |
| `Intended -> Launched` | reply lost: launch again; two sandboxes may exist, one can claim, the sweeper destroys the other through `list` | `touch` continues |
| `Launched -> Claimed` | unclaimed for 3 minutes: destroy, relaunch, **also for `Once`** | reply lost: the runner repeats the claim with a nonce it chose and gets the same reply; a different process gets `AlreadyClaimed` and exits |
| `Claimed` -> `Reported` | runner keeps spooling and resends from `acked`; the lease is restored with a grace period equal to the outage, capped at 10 minutes | duplicate report ignored by `seq` |
| lease expired, `touch` says running | keep waiting until the job deadline | - |
| lease expired, stopped or absent, `Restartable` | -> `Lost`; new attempt, at most 2, not counted as a user retry | outbox destroys |
| lease expired or deadline passed, `Once` | -> `Unknown`; lock kept; check `action_required` | a late report is stored as evidence, never applied |
| cancel requested | command re-sent on next `sync` | no ack in 60 s: `Restartable` -> `cancelled`; `Once` -> `Unknown` |
| `Unknown` -> `Finished` | only `Resolved` by a person does this | resolver recorded; lock released |

An old runner that returns after being declared lost gets `LeaseLost` and stops, if it was restartable. A `Once` runner never kills itself over a lost lease: a half-stopped deploy is worse than an orphan one. The platform deadline still ends it.

### Decisions 1-11

1. Self-hosted: two Workers, four DO classes, one R2 bucket, one Secrets Store key; all Alchemy resources.
2. Parity: triggers, needs, matrix, conditions, outputs, concurrency, timeouts, retries, artifacts, caches, services, environments, approvals, secrets, reuse, re-run (a new linked run on the same plan digest; succeeded outputs are copied), cancel, inputs, schedules, summaries and annotations are all plan fields or runner events.
3. Effect: typed errors and Schema cross the sandbox wall; step bodies are Effects; the platform is an Effect built in init. Honest exception: job-level retry is data, not a `Schedule`.
4. Evaluated without secrets; definitions that touch an environment load from the protected branch.
5. Any image: `Image.oci`; any trigger: `Trigger.webhook`.
6. Policy is one function over one plan job; `Policy.safe` is the default.
7. The crash table.
8. Vault, injection, GitHub below.
9. Checks, Console behind Access, CLI over the same `Operator`.
10. Capability table below.
11. `Job.once`, Vault and deployments form one later stage. `PlanEffect` and the claim ship with checks.

### GitHub Environments, Deployments, secrets

For a `Once` job with an environment the control plane reads the GitHub Environment live and enforces it itself: branch policy first, then reviewers (user or team), prevent-self-review against the run's actor, then the wait timer. It then calls `createDeployment` with `required_contexts: requires`, `auto_merge: false`. A 409 rejects the job; GitHub remains the judge of "checks passed". Statuses: `queued` (waiting), `in_progress` (claimed, and while unknown, with the reason), `success`, `failure`, `error` (rejected), with `log_url` and `environment_url`. Our deployments carry the run id in `payload`, so the echoed webhook is ignored; anyone else's deployment fires `Trigger.deployment`, its `payload` decoded against `inputs`, and we only post statuses to it. One check run per pipeline, created at receipt, before evaluation, so a required check can never be silently missing; buttons are Run / Approve / Cancel. A GitHub click resolves to a login that is checked against reviewers; a console click resolves through an operator-owned email-to-login map.

GitHub never returns a secret value, so the **Vault is the source of truth and GitHub is the gate**. Environment *variables* are read live and become `env`. Secrets arrive by `ci secrets set`, or by `ci secrets import`: a generated one-file workflow with `environment: production` runs once, GitHub enforces its own approval, the workflow seals its values to the Vault's public key and posts them to `/import` with an OIDC token that we verify (repository, environment, protected ref). `listEnvironmentSecrets` gives names and dates, so `secrets diff` and the console show "newer in GitHub". We do not copy Vault values back by default. Deploys keep working while Actions is down.

Vault: one KEK in Secrets Store, a data key per environment, AES-GCM with environment, name and version as associated data. `open` needs a live attempt whose grant names that secret; each open is an audit row.

### Platforms

| | kernel | any OCI image | egress rule | header injection | snapshot |
| --- | --- | --- | --- | --- | --- |
| Cloudflare | linux amd64 | root filesystem | hosts, by interception with `enableInternet:false` | yes, `ContainerClient.ts:171` | root fs, 30 days |
| Modal | linux | root filesystem | hosts (`modal/src/SandboxClient.ts:74-107`) | yes, `headerReplacements` :99 | yes :357 |
| E2B | linux | root filesystem | hosts (`e2b/src/Sandbox.ts:52-60`) | yes, `rules` :64-67 | yes |
| Archil | linux | root filesystem | default deny (`archil/src/SandboxOptions.ts:33-41`) | yes, `headers` :13-28 | unproven: start with none |
| Daytona | linux | root filesystem | domains (`daytona/src/Sandbox.ts:123`) | yes, host-bound secrets :109-113 (value lives in Daytona) | yes |
| Boat | linux | root filesystem | none seen: `open-only` | no | yes |
| AWS ECS/Nitro | linux | root filesystem, if the task permits it | security groups: `open-only` | no | no |
| Rivet | **wasm** (`rivet/src/Sandbox.ts:449-453`) | **no** | unproven | no | no |

Alchemy's shared sandbox shape (`alchemy/src/Sandbox.ts:12-21`) is what adapters use *inside* `launch`: put the runner there, start it. Cloudflare boots it as the entrypoint.

What happens when a platform lacks something is decided at admission, once: **isolation is never silently weakened; speed is.** No snapshot: a tarball in R2 (it is always written; the snapshot is only a hint, since Cloudflare's expire and cannot be listed). No injection: an `Injected` secret rejects the job unless the grant says `secretFallback: "env"`. No host-level egress: a job granted `None` or `Hosts` is rejected, so untrusted PRs cannot run on Boat or ECS under `Policy.safe` until the operator opens them. Shorter maximum life or smaller machine than asked: rejected. Wasm: only `Image.host` jobs without services; everything else is rejected with the reason. That is all Rivet can honestly do.

**Any image.** Cloudflare prepares a declared image list at deploy (`cloudflare/src/Containers/Container.ts:286-287`), so a run-time image is not its native model. The runner therefore pulls the OCI image, unpacks it, and runs steps in that root filesystem (mount namespace + chroot). Services are the same mechanism sharing the network namespace, so Postgres is `localhost:5432` everywhere, without Docker. Digests are pinned once per run. Pulls go through `/oci` (a pull-through cache in R2), which also answers the "403 from Cloudflare egress" report.

### Untrusted code

- The evaluator gets `ci/**` and `reads`, no network, no token, 60 s, 1 GiB. Dependencies of `ci/` come from its own lockfile, fetched through the registry proxy in a separate earlier step, with install scripts off. Output over 4 MiB is refused.
- **Plan cache is partitioned by provenance.** Keyed by tree id alone, a hostile evaluator could submit a forged plan for a tree that later merges unchanged. Protected runs reuse only plans evaluated from a protected commit.
- Grants are per run and fixed before launch. Caches: `pr-N` scopes read trusted, never write it. Artifacts belong to one run; downloading across runs needs the producer's provenance to be at least the consumer's.
- No credential for git, registries, caches or artifacts enters a sandbox. Clones go to `https://ci.../git/owner/repo` with the lease token; we forward with an installation token limited to the job's grant (`contents: read` unless a protected `Job.once` was granted `write`, which pushing a release tag needs). Works on every platform because it is our host, not interception.
- A `Once` job has no cache write and, by default, no cache read except content-addressed workspaces built in the same run.
- `Secret.env` is readable by the process: that is what it means. Values are redacted (raw, base64, URL-encoded) in the runner and again in Attempt; failures carry typed tags and messages, never environments.
- Interception on Cloudflare must target a Worker entrypoint, not a DO (`integration-tests/test/Cloudflare/Container/fixtures/native/object.ts:124`); the entrypoint gets the attempt in `props` (`cloudflare/src/Workers/Worker.ts:2773`), so a sandbox cannot name another attempt.
- Never bound by position: a launch carries one attempt id and one single-use claim token; both fit in two short env vars, so the 16 KB limit is out of reach.
- Trusted: operator's Worker, the runner binary, protected-branch `ci/**`. **A member who can merge to the protected branch can read what that branch's environments allow.** GitHub reviewers are the control for that, as on Actions.

### Caching and snapshots

Keys use git blob and tree ids resolved by the control plane, so no key walks a file tree. Entries are immutable R2 objects uploaded by presigned URL; RepoHub holds `(scope, key) -> object`. First writer wins. A workspace (`from:`) is the dirty layer of the producing job's root filesystem: tar + zstd, plus a platform snapshot when available and the pool is the same. A missing or expired snapshot (`LaunchError "snapshot-gone"`) falls back to the tarball. Plan cache: most commits do not touch `ci/**` or `reads`, so most runs start with no evaluator at all.

### Deliberately absent

Marketplace actions and YAML import. Plans that emit plans. User code in the control plane. (Amended 2026-12-01: `Job.compute` runs small programs in a Worker isolate apart from the control plane; the evaluator still runs in a sandbox.) Running a Linux emulator such as unkernel inside Workers: 128 MB, no runtime WebAssembly compilation, one slow CPU. A budget ledger: the operator's report says buggy ledgers stop all CI; instead `concurrentJobs`, hard platform deadlines and a sweeper. Warm pools. Interactive shells. Per-step containers. Windows and macOS. Auto-resolution of unknown deploys. Cross-repository run-time reuse. Multi-tenant hosting.

### Smallest falsifying spike, then the plan

**Spike 0 (one day, Cloudflare).** A DO-managed container whose *entrypoint* is a 100-line runner that claims, runs `for i in $(seq 1200); do echo $i; sleep 1; done`, spools, and syncs through an intercepted host with `enableInternet:false`. While it runs: redeploy the Worker, abort the DO, evict it, 5 times each. Pass: one claim, 1,200 lines in order, no gaps, exit 0, no second container. *Falsified if* the container dies with its DO, or interception cannot be re-armed on a running container from the new DO instance. First failure mode: fall back to direct egress to the Worker host. Second: Cloudflare can host checks only, never `Once`.
**Spike 1.** The same runner unpacks `postgres:17`, `golang:1.24-alpine` and a distroless image as root filesystems on Cloudflare, Modal and E2B; measure cold start against the native image. Falsified if chroot or mounts are refused, or a 1 GB image adds more than 30 s cold.
**Spike 2.** A production monorepo's gate and deploy rewritten as plans: count every place the expression language was not enough.

Stages: (A) plan, `step`, evaluator, Cloudflare, push/PR, shell steps, logs, one check. (B) programs, matrix, artifacts, caches, workspaces, services, re-run, cancel, console, CLI. (C) Modal and E2B adapters with the capability tests; then the rest. (D) Vault, injection, `Once`, locks, Environments, Deployments, import.

## Synthesis decision

## Tradeoffs accepted

- We accept a small expression language, which authors must learn and will sometimes hit the end of, in exchange for a control plane that cannot be made to run user code.
- We accept re-evaluating the bundle for each program step (tens of milliseconds expected, unmeasured) in exchange for closures that need no serialisation.
- We accept writing our own runner, OCI unpacker included, in exchange for a four-call platform seam and identical behaviour across platforms.
- We accept not using Alchemy's Effect workflow engine or `AI.Sandboxes`; the reducer looks like reinvention but has nothing to replay.
- We accept that Boat, ECS and Rivet reject many jobs under the safe policy in exchange for never weakening isolation quietly.
- We accept that a deploy killed one second after its claim needs a person, even if it did nothing.
- We accept writing the workspace tarball even when a snapshot exists.

## Alternatives considered

- **Durable pipeline program** (user code as an Effect `Workflow` in a DO or isolate). Exposes less: plain `if`, loops, `Schedule`. Hides less: authors must learn replay determinism and activity naming, upgrades break in-flight runs, and secrets policy must reason about arbitrary code. Lost on trust and on crash semantics.
- **Pipeline runs as an orchestrator job inside a sandbox**, calling the control plane to spawn jobs. Full TypeScript at run time and a thin server. The orchestrator is then one more process that can die mid-run, holds authority to spawn anything, and policy sees jobs one at a time, never the whole. Lost for the same reason a deploy is dangerous.
- **Generate YAML/JSON by hand and commit it** (plan checked in). Deepest reviewability, no evaluator. Exposes drift between source and output to every author. We get the same review from plan diffs.

## Open questions and risks

- Is "compute a boolean in a job, then branch" acceptable day to day, or will users want a fast evaluator for small programs?
- Should a person be able to declare a `Once` job *re-entrant* (safe to re-run), or is that just `Job.make` with a lock? Today: re-run as a new run.
- Root-filesystem execution is unproven under Cloudflare's container kernel settings. Is a declared-images-only Cloudflare pool acceptable if Spike 1 fails?
- Does interception survive a DO restart without a container restart? Documents say re-register per start, and are silent about restarts.
- Does a ~100 MB runner hurt cold start, and can it be baked into each platform's base image?
- Should member pull requests govern themselves (`definition: "head"`, as on Actions) when the check is required? A hostile member could empty the check; `"base"` blocks that but makes pipeline changes untestable in their own PR.
- Wait timers and reviewers are enforced by us, so a GitHub-side rule kind we do not know (custom protection rules) must fail closed: the job is rejected. Acceptable?
- Boat egress, Archil snapshots, ECS chroot and Rivet egress need checking before their rows are trusted.

## Next implementation step

Build Spike 0's runner and its `claim`/`sync` Attempt object on Cloudflare, and try to break it with deploys and DO aborts.
