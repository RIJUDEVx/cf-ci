# Writing Pipelines

Pipelines are TypeScript modules written with `@@rijudevx/cf-ci/pipeline` and Effect 4. They describe jobs, steps, and conditions as data; the control plane evaluates them once per commit into an immutable JSON plan.

## Where pipelines live and how they run

Put your entry point at `ci/index.ts` and export `Repository.make({ pipelines, reads })` as the default export.

```ts
// ci/index.ts
import { Repository } from "@rijudevx/cf-ci/pipeline"
import { check } from "./check.ts"
import { deploy } from "./deploy.ts"

export default Repository.make({
  pipelines: [check, deploy],
  reads: ["package.json", "pnpm-workspace.yaml"],
})
```

You can split pipelines into separate files under `ci/` and import them from `ci/index.ts`. If `ci/` has third-party dependencies, put a `ci/package.json` beside a `pnpm-lock.yaml` or `package-lock.json`; the evaluator installs them with install scripts disabled and refuses an unpinned `ci/package.json`. `ci/` cannot be a symbolic link.

Evaluation runs once per commit inside a sandboxed child process with no network access, no secrets, and no environment tokens. `Clock` is frozen to the commit timestamp and `Random` is seeded deterministically so identical commits produce byte-identical plans. Only files listed in `reads` (relative paths under the repository root, at most 1 MiB each, no symbolic links) are embedded into the evaluation bundle and readable via `PlanFiles`.

```ts
// Reading a declared file at plan time inside a pipeline body
import * as Effect from "effect/Effect"
import { Job, Pipeline, PlanFiles, Step, Trigger } from "@rijudevx/cf-ci/pipeline"

export const manifestCheck = Pipeline.make(
  "manifest-check",
  { on: [Trigger.push({ branches: ["main"] })] },
  Effect.fn(function* () {
    const files = yield* PlanFiles
    const pkg = yield* files.readText("package.json")
    const parsed = JSON.parse(pkg) as { name: string }
    yield* Job.make("echo", {}, Step.sh`echo ${parsed.name}`)
  }),
)
```

Evaluation produces two immutable artifacts stored by digest: the JSON **plan** (triggers, job graph, conditions, and schemas) and the self-contained ESM **bundle** used later to execute `Step.run` Effect bodies. Because triggers are data inside the plan, incoming events match against the stored plan without re-evaluating user code.

## Pipelines and triggers

Define a pipeline with `Pipeline.make(name, options, body)`. By default a pipeline reports one combined check (`checks: "pipeline"`), or set `checks: "job"` to create a check run per job. Optionally override the pipeline check/status context and descriptions with `statusContext` and `statusDescriptions: { pending?, success?, failure? }`. When every job in a run is skipped, the pipeline fails by default (`whenNothingRuns: "fail"`); set `whenNothingRuns: "pass"` if skipping all jobs should succeed.

```ts
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { Expr, Job, Pipeline, Step, Trigger } from "@rijudevx/cf-ci/pipeline"

export const ci = Pipeline.make(
  "ci",
  {
    on: [
      Trigger.push({ branches: ["main"], paths: ["src/**", "package.json"] }),
      Trigger.pullRequest({ branches: ["main"], drafts: false }),
      Trigger.schedule("0 3 * * *", { timeZone: "UTC" }),
      Trigger.manual(),
    ],
    checks: "job",
    whenNothingRuns: "pass",
    inputs: {
      target: Schema.Literals(["unit", "all"]),
      dryRun: Schema.Boolean,
    },
  },
  Effect.fn(function* ({ event, inputs }) {
    yield* Job.make(
      "test",
      { when: Expr.not(inputs.dryRun) },
      Step.sh`pnpm test -- ${inputs.target} ${event.sha}`,
    )
  }),
)
```

Available triggers:

- `Trigger.push({ branches?, tags?, paths? })`: runs on branch pushes or tag pushes matching the globs.
- `Trigger.pullRequest({ branches?, paths?, types?, drafts? })`: defaults `types` to `["opened", "synchronize", "reopened", "ready_for_review"]` and `drafts` to `true`. Set `drafts: false` to skip draft pull requests.
- `Trigger.mergeGroup({ branches? })`: runs on GitHub `merge_group` (`checks_requested`) events for matching base branches.
- `Trigger.manual()`: enables manual dispatch. Combine with `inputs` (a `Schema.Struct.Fields` map) to validate dispatch inputs.
- `Trigger.schedule(cron, { timeZone? })`: runs on a 5-field cron schedule; `timeZone` defaults to `"UTC"`.
- `Trigger.webhook(name, { body })`: fires on signed `POST https://ci.example.com/hooks/owner/repo/<name>` requests (HMAC-SHA256 headers `x-cf-ci-timestamp` and `x-cf-ci-signature`, 64 KiB body limit) against the default branch head. Declare matching `inputs` on the pipeline to read payload fields; webhook inputs are closed to declared fields.
- `Trigger.deployment({ environments })`: fires when a GitHub Deployment is created for one of the named environments and reuses that deployment record.
- `Trigger.pipeline(upstream, { conclusions? })`: chains from another pipeline in the repository. An empty `conclusions` list fires only on `"success"`.

```ts
// Webhook and pipeline-to-pipeline triggers
export const nightly = Pipeline.make(
  "nightly",
  {
    on: [
      Trigger.webhook("reindex", { body: Schema.Struct({ tenant: Schema.String }) }),
      Trigger.pipeline(ci, { conclusions: ["success"] }),
    ],
    inputs: { tenant: Schema.String },
  },
  Effect.fn(function* ({ inputs }) {
    yield* Job.make("reindex", {}, Step.sh`./bin/reindex --tenant ${inputs.tenant}`)
  }),
)
```

## Concurrency groups

Use `concurrency` on `Pipeline.make` to serialize or cancel overlapping runs keyed by an expression over `event`.

```ts
export const prCheck = Pipeline.make(
  "pr-check",
  {
    on: [Trigger.pullRequest()],
    concurrency: {
      group: (e) => Expr.text`pr-${e.ref}`,
      whenBusy: "cancel-running",
    },
  },
  Effect.fn(function* () {
    yield* Job.make("check", {}, Step.sh`pnpm check`)
  }),
)
```

`whenBusy` accepts:

- `"queue"`: wait for the active run in the same group to finish.
- `"replace-queued"`: keep the running job, replace any waiting run in the group.
- `"cancel-running"`: cancel the active run and start the new one.

## Jobs and options

`Job.make(name, options, steps)` adds a sandbox job to the pipeline and returns a `JobRef` with `id`, `status`, `out`, and `workspace`.

```ts
import * as Effect from "effect/Effect"
import { Expr, Job, Network, Pipeline, Step, Trigger } from "@rijudevx/cf-ci/pipeline"

export const build = Pipeline.make(
  "build",
  { on: [Trigger.push({ branches: ["main"] })] },
  Effect.fn(function* () {
    const lint = yield* Job.make(
      "lint",
      {
        machine: { cpu: 2, memoryMiB: 8192, diskMiB: 16_000 },
        timeout: "10 minutes",
        retry: { times: 1, on: ["infrastructure"], backoff: "15 seconds" },
        network: Network.registries,
        env: { NODE_ENV: "production" },
      },
      Step.sh`pnpm lint`,
    )

    yield* Job.make(
      "report",
      {
        needs: [lint],
        when: Expr.always,
        checkout: false,
      },
      Step.summary(Expr.text`lint finished: **${lint.status}**`),
    )
  }),
)
```

Core `Job.make` options:

- `needs`: explicit `ReadonlyArray<AnyJobRef>`. Any `Expr` referencing another job's `out`, `status`, `ArtifactRef`, or `from: job.workspace` adds a `needs` edge automatically.
- `when`: `Expr<boolean>`. When omitted, the job runs only if all `needs` succeeded. Use `Expr.always` to run regardless of upstream failures, or `Expr.failed` to check if a dependency failed.
- `machine`: `{ cpu?, memoryMiB?, diskMiB?, gpu? }`, defaulting to `{ cpu: 2, memoryMiB: 4096, diskMiB: 10240 }`. On Cloudflare Workers, the scheduler picks the smallest size meeting your request:
  - `standard-1`: 0.5 CPU, 4096 MiB memory, 8000 MiB disk
  - `standard-2`: 1 CPU, 6144 MiB memory, 12000 MiB disk
  - `standard-3`: 2 CPU, 8192 MiB memory, 16000 MiB disk
  - `standard-4`: 4 CPU, 12288 MiB memory, 20000 MiB disk
- `pool`: runner pool name (defaults to `"default"`).
- `image`: `Image.host` (default) or `Image.oci(ref)` to run the job's steps inside a custom OCI rootfs pulled through the install's `/oci/` cache. Under `Policy.safe`, pull requests and forks are restricted to public `IMAGE_REGISTRIES`.
- `timeout`: `Duration.Input` (defaults to `"10 minutes"`). Jobs exceeding Cloudflare's 6-hour container inactivity cap automatically renew their inactivity timeout while active.
- `retry`: `{ times, on?: ReadonlyArray<"infrastructure" | "failure" | string>, backoff? }`. Defaults to `2` infrastructure retries, `0` failure retries, and `"30 seconds"` backoff. Naming typed error tags in `on` retries only those `Step.run` failures.
- `continueOnError`: `boolean` (defaults to `false`).
- `durableWrites`: `boolean` (defaults to `false`). By default a job's steps skip fsync (`libeatmydata`), because the machine's disk is thrown away after the job; AddressSanitizer/sanitizer runs automatically skip `libeatmydata` preload to avoid conflicts. Set `durableWrites: true` when a step tests what survives a crash.
- `workspaceInMemory`: `boolean` (defaults to `false`). Mounts the job's workspace on a tmpfs in memory for faster I/O when the workspace fits in RAM.
- `tmpInMemory`: `boolean` (defaults to `true` when `CF_CI_TUNE_DISK` is enabled). Controls whether `/tmp` is mounted on tmpfs; set `false` to keep `/tmp` on disk.
- `holdOnFailure`: `Duration.Input`. Keeps a failed container alive for up to the given duration so an operator can inspect it via the diagnostic shell (`POST /api/attempts/:id/shell` or the console) and release it (`POST /api/attempts/:id/release`).
- `previewPort`: `number`. Exposes an HTTP port on a held container through `/preview/<attempt>/` for operator inspection.
- `network`: `Network.none` (default), `Network.registries` (includes read-only `GET`/`HEAD` to Debian apt hosts `deb.debian.org` and `security.debian.org` over HTTP and HTTPS; see caveats below), `Network.hosts(...hosts)`, or `Network.open`. Untrusted pull requests are narrowed by policy.
- `checkout`: `false` or `{ depth?, ref? }` (defaults to `{ depth: 1 }`). `checkout.ref` is allowed only on `Job.once`.
- `env`: `Readonly<Record<string, In<string>>>`.
- `github`: installation token permissions, e.g. `{ contents: "read" }` (`contents: "write"` is allowed only on `Job.once`).
- `commitStatus`: `{ context, successDescription?, failureDescription? }`. Publishes a dedicated check/commit status under `context` once all instances of this job finish (unless every instance was skipped). Cannot be empty or collide with `statusContext` or another job's `commitStatus.context`.

## Steps

Steps execute in order inside a job and register into `JobScope`. Pass a single step or an `Effect.gen` block of steps to `Job.make`.

### Shell and exec steps

`Step.sh` runs a shell script (`bash -euo pipefail` when available, otherwise `sh -eu`). Every `${...}` interpolation becomes a positional argument (`$1`, `$2`, ...) and is never spliced into the script's text, so a branch name or pull request title cannot inject commands. The script reads it unquoted: the shell splits it on spaces (that is how `${shard.files}` becomes many arguments). Write `"${...}"` to keep a value as one word.

`Step.exec(argv, { name?, when?, cwd? })` runs a binary directly with an argument array and no shell.

```ts
yield* Job.make(
  "steps",
  {},
  Effect.gen(function* () {
    yield* Step.sh`git show --stat ${event.sha}`
    yield* Step.exec(["node", "scripts/check.mjs"], { cwd: "packages/app" })
  }),
)
```

### Effect steps (`Step.run`)

`Step.run` executes an Effect program inside the job sandbox with `StepServices` (`JobContext`, `FileSystem`, `Path`, `ChildProcessSpawner`, `HttpClient`, `Scope`). Pass runtime expressions via `input`, declare `success` and `error` schemas, and use the returned `ExprOf<S>` in later steps or downstream jobs.

The sandbox re-evaluates the bundle stored with the plan and aborts with `PlanDrift` if the bundle or plan digest differs.

```ts
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { Expr, Job, Step } from "@rijudevx/cf-ci/pipeline"

class BuildError extends Schema.TaggedError<BuildError>()("BuildError", {
  message: Schema.String,
}) {}

const buildJob = yield* Job.make(
  "build",
  {},
  Effect.gen(function* () {
    const info = yield* Step.run("version", {
      input: { sha: event.sha },
      success: Schema.Struct({ version: Schema.String }),
      error: BuildError,
      execute: Effect.fn(function* ({ sha }) {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const out = yield* spawner
          .string(ChildProcess.make("node", ["-p", "require('./package.json').version"]))
          .pipe(Effect.mapError((cause) => new BuildError({ message: String(cause) })))
        return { version: `${out.trim()}-${sha.slice(0, 7)}` }
      }),
    })
    yield* Step.summary(Expr.text`Built **${info.version}**`)
    return { version: info.version }
  }),
)
```

### Parallel steps and summaries

`Step.parallel(...steps)` runs its child steps concurrently on the same machine. Parallel blocks cannot be nested, and outputs from a step inside `Step.parallel` can only be read after the `Step.parallel` call completes.

`Step.summary(markdown)` appends Markdown to the job summary. Inside `Step.run`, `JobContext` also provides `summary(markdown)`, `annotate({ level, file, line, message })`, and `oidcToken(audience)` (mints a signed OIDC JWT for protected jobs when the install exposes `/.well-known/openid-configuration` and `/.well-known/jwks.json`).

```ts
yield* Job.make(
  "verify",
  {},
  Effect.gen(function* () {
    yield* Step.parallel(
      Step.sh`pnpm lint`,
      Step.sh`pnpm typecheck`,
    )
    yield* Step.summary("Lint and typecheck passed.")
  }),
)
```

## Compute jobs (`Job.compute`)

For a small decision — pick deploy targets from changed files, build a list, read a previous job's output and choose — use `Job.compute`. It runs one Effect program in a Cloudflare Dynamic Worker started by the Run Durable Object: no machine to boot, no checkout, no steps. The program is the pipeline bundle the plan already pins, looked up by job id, so it is the same code an evaluator saw.

```ts
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { Expr, Job, Step } from "@rijudevx/cf-ci/pipeline"

const targets = yield* Job.compute("targets", {
  input: { title: event.pullRequest.title, docs: Expr.filesChanged(["**"], { except: ["**/*.md"] }) },
  success: Schema.Struct({ apps: Schema.Array(Schema.String) }),
  execute: Effect.fn(function* ({ title, docs }) {
    return { apps: docs ? [] : title.startsWith("[Shop]") ? ["shop"] : ["shop", "docs"] }
  }),
})

yield* Job.make(
  "deploy",
  { needs: [targets], when: Expr.gt(Expr.length(targets.out.apps), 0) },
  Step.sh`pnpm deploy`,
)
```

- `input`, `success`, `error`, `needs`, `when` and `timeout` work as they do for `Step.run`; the returned `JobRef` exposes the program's output as an `Expr`.
- A compute is a job: it gets a grant, a claim, a report and a check, and it counts in the run's verdict like any other job. A typed failure, a throw, a timeout or an output over 64 KiB fails it.
- Limits: 1 s of CPU, 64 KiB of JSON output, the frozen commit time as its clock, one minute by default (`timeout`, capped by the grant's two hours).
- Trust: no secrets, no bindings and no network. The Worker starts with `globalOutbound: null` and an empty `env`; it has no disk and no cache, and `JobContext.secret` always fails. A `github` token is not granted, so a compute that needs GitHub should be a `Step.run` on a machine.
- Logs: a compute has no step log. The Run logs one line per compute, `compute <job>: started in X ms, ran in Y ms`, where `X` is loading the Worker and its modules and `Y` is re-reading the plan and running the program.
- Refused combinations, by `decodePlan`: caches, secrets, services, `from`, a checkout, `base`, `matrix`, an OCI image and nested containers.

## Expressions (`Expr`)

Values known only at run time—event metadata, dispatch inputs, file hashes, job statuses, and `Step.run` outputs—are `Expr<A>` descriptions. You cannot use JavaScript operators (`===`, `&&`, `if`) on an `Expr`; use `Expr.*` combinators instead.

```ts
const pr = event.pullRequest
const docsOnly = Expr.not(Expr.filesChanged(["**"], { except: ["docs/**", "**/*.md"] }))

yield* Job.make(
  "app-tests",
  {
    when: Expr.and(
      Expr.eq(event.kind, "pull_request"),
      Expr.not(pr.draft),
      Expr.not(docsOnly),
      Expr.or(
        Expr.startsWith(pr.title, "[All]"),
        Expr.has(pr.labels, "run-e2e"),
      ),
    ),
    env: {
      LOCK_HASH: Expr.filesHash("pnpm-lock.yaml"),
      PR_NUM: Expr.text`${pr.number}`,
    },
  },
  Step.sh`pnpm test`,
)
```

Key expression APIs:

- **Event fields**: `event.kind` (`"pull_request" | "push" | "schedule" | "manual" | "deployment" | "webhook" | "pipeline"`), `event.sha`, `event.baseSha`, `event.ref`, `event.actor`, `event.pullRequest.{number, title, draft, labels}`, `event.deployment.{id, environment}`. Accessing `event.pullRequest` on a non-PR event produces `Absent`, which propagates through expressions and evaluates a `when` condition to `false`.
- **Inputs**: `inputs.<name>` passed to the `Pipeline.make` body.
- **Repository file expressions**: `Expr.filesHash(...globs)` hashes matching git tree entries; `Expr.filesChanged(globs, { except? })` checks changed paths against globs.
- **Job status and fallbacks**: `job.status` yields `"success" | "failure" | "cancelled" | "skipped" | "unknown"`. `Expr.orElse(expr, fallback)` and `.status` absorb `Absent`.
- **Text and logic**: `Expr.text\`...\``, `Expr.eq`, `Expr.gt`, `Expr.and`, `Expr.or`, `Expr.not`, `Expr.in(expr, values)`, `Expr.has(list, value)`, `Expr.startsWith(str, prefix)`, `Expr.length(list)`, `Expr.always`, `Expr.failed`.

## Matrix jobs and test splitting

Use `Effect.forEach` over `Job.make` for static lists known at plan time. Use `Job.matrix` when the list is a runtime `Expr`, such as the output of an earlier `Step.run`.

```ts
const matrix = yield* Job.matrix(
  "pkg-test",
  {
    over: discover.out.packages,
    key: (pkg) => pkg.name,
    max: 32,
    concurrency: 8,
    failFast: false,
  },
  (pkg) => Step.sh`pnpm --filter ${pkg.name} test`,
)
```

- `key`: must reference the matrix element and produce a unique `Expr<string>` per entry.
- `max`: required upper bound on expanded elements so worst-case fan-out is bounded in the plan.
- `concurrency`: max concurrent matrix instances (defaults to `max`).
- `failFast`: cancel remaining instances on first failure (defaults to `true`).
- The returned `MatrixRef` exposes `status` and `all` (collected arrays of each returned output field).

For test suites, `Job.split` shards matching test files across `1..256` machines using historical JUnit timings (longest-first). If all failing tests in a shard are known flaky tests (seen both failing and passing on the same commit within the last 14 days), the scheduler retries that shard once automatically. The retry runs only the test files that held a failing test, so `shard.files` is shorter on it. When that file list is unknown (no JUnit files in the previous attempt, or a failed file that is not in the shard), the retry runs the whole shard as before; a job that is not split has no file list to narrow and always reruns whole.

```ts
yield* Job.split(
  "unit",
  {
    shards: 4,
    files: ["packages/**/test/**/*.test.ts"],
    junit: ["reports/**/*.xml"],
  },
  (shard) =>
    Step.sh`vitest run --reporter=junit --outputFile=reports/shard-${shard.index}.xml ${shard.files}`,
)
```

`shard.index` is the zero-based `Expr<number>` and `shard.files` is the shard's file paths joined by spaces (`Expr<string>`). On a flaky retry of a shard, `shard.files` holds only the files whose tests failed on the previous attempt.

### Dynamic splitting: machines take the next files instead of a fixed slice

A static shard is fixed when the machine starts. Machines start at different times (a 40-machine fan-out had 11 boot 5-7 s late), and their CPUs differ by as much as a third, so a shard that boots early or runs fast idles while another still works. With `dynamic: true`, the files of the split are one queue owned by the run, and each shard asks for the next batch until the queue is empty.

```ts
yield* Job.split(
  "unit",
  {
    shards: 4,
    files: ["packages/**/test/**/*.test.ts"],
    junit: ["reports/**/*.xml"],
    dynamic: true,
  },
  (shard) =>
    Step.sh`vitest run --reporter=junit --outputFile=reports/shard-${shard.index}.xml ${shard.files}`,
)
```

- **The job's steps run once per batch**, and `shard.files` is that batch. Put setup that should happen once in `base`; a base is restored from its snapshot instead of running again. One pass sees one `StepStarted`/`StepEnded` per step, and the step log restarts per pass.
- **Batches are cut longest first**, about 15 s of tests each (15 files when no timings are known), and never fewer than there are shards, so the last work left is short. A machine that finishes a batch takes the next one; the slowest file starts at the beginning of the run rather than on a machine that picked it last.
- **A failing batch stops that shard** and the job fails as it does today. Its batch is not handed out again, and the other shards keep taking the rest of the queue (`failFast` defaults to `false` in dynamic mode, so the run still reports every failing file it can). Pass `failFast: true` to cancel the shards instead.
- **A lost machine's batch goes back to the queue** when the attempt ends without a report, so another machine runs those files. A batch that ran is not handed out again: asking for the next one settles the last, and a report settles the final batch, so a retry repeats only the batch that was in flight.
- **The ask is idempotent.** A shard's request carries an id, and the same id always answers the same batch, so a reply lost on the way costs nothing. A finished queue answers "done".
- **`junit` is read per batch**, so the timings of each batch arrive with it, and a flaky retry runs only the files that held a failing test, as a static list. If the failed files are unknown, the failure stands rather than a retry that runs nothing.
- **One log line per batch** (`batch 3: 14 files in 12.4 s`, on the `cf-ci/batch` step) shows what each machine took and how long it held it: the balance of a fan-out is read from those lines and the shard durations.
- **An empty file list fails the job**, exactly as a static split does: no shard runs, and a run where nothing ran is not a pass.

## Speed features

```ts
import { Base, Cache, Disk, Expr, Job, Step } from "@rijudevx/cf-ci/pipeline"

const nodeBase = Base.make("toolchain", {
  key: Expr.filesHash("pnpm-lock.yaml"),
  steps: Step.sh`corepack enable && pnpm install --frozen-lockfile`,
})

const dockerDisk = Disk.make("docker", { path: "/var/lib/docker" })

const buildCache = Cache.make("vite", {
  key: Expr.text`vite-${Expr.filesHash("packages/*/src/**")}`,
  restore: ["vite-"],
  paths: ["node_modules/.vite"],
})

const build = yield* Job.make(
  "build",
  {
    base: nodeBase,
    caches: [buildCache],
    disks: [dockerDisk],
    remoteCache: ["turbo"],
    reuse: Expr.filesHash("package.json", "pnpm-lock.yaml", "packages/**"),
    cache: "read-write",
  },
  Step.sh`pnpm turbo build`,
)

yield* Job.make(
  "package",
  { from: build.workspace },
  Step.sh`ls -la dist`,
)
```

- **Bases (`Base.make`)**: snapshots the machine's disk once per `key` and machine size after the base steps finish. Subsequent jobs with the same key boot directly from that snapshot. On a cache miss, the job runs the base steps itself from the newest base of the same name while a separate builder snapshots it.
- **Job reuse (`reuse`)**: skips starting a machine when a passing run with the same `reuse` key, job definition, and machine exists in an allowed cache scope. Never valid on `Job.once`.
- **File caches (`Cache.make`)**: restores the first matching key (or prefix in `restore`) before steps run using streaming restore and saves `paths` after the job verdict using in-memory archive packing. Unchanged keys alias existing objects without re-uploading, and prefix-matched hits upload only incremental delta layers when changed. Paths without a leading `/` or `~/` resolve relative to the workspace; `~/...` resolves under `HOME`; `/...` is absolute.
- **Remote Turborepo cache (`remoteCache: ["turbo"]`)**: injects `TURBO_API`, `TURBO_TOKEN`, `TURBO_TEAM`, and `TURBO_REMOTE_CACHE_READ_ONLY` into the job environment automatically.
- **Disks (`Disk.make`)**: keyless persistent folders (such as `/var/lib/docker` or a package store). Passing jobs on protected branches save new generations after the verdict when contents change, and the control plane bakes recent generations into start snapshots. Disk names must match `/^[a-z0-9][a-z0-9-]{0,62}$/`, and paths must be absolute, normalized, and non-overlapping within a job.
- **Workspaces (`from: job.workspace`)**: starts a downstream job with the producer job's finished workspace (skipping checkout). Under 2 GiB the workspace folder travels as an archive and the next job starts on its normal snapshot; larger ones use a machine snapshot. Only the workspace folder carries over on the archive path.
- **Per-job cache rules (`cache`)**: `"read-write"` (default), `"read"`, `"write"`, or `"none"`. This narrows what the trust policy grants and never widens it.

### Sharing setup across branches and pull requests

Caches are already shared. `scopeOf` puts every member branch and same-repository PR in the `members` scope, while a passing protected build writes `trusted`, which **all** jobs — forks included — may read. Member jobs now try `["trusted", "members"]` in that order, so a fresh install cache from main wins over a stale member-scope entry; `members` stays the only thing a member job can write. Disks are one generation chain per repository: PRs read the same generation as main, and only a passing protected job can publish a new one.

To actually hit across branches, the install key must be **content-derived**, not branch-derived: use `Expr.filesHash("pnpm-lock.yaml", "package.json")` for the base and cache, and put branch-specific values in the *job's* `env` rather than in base steps (base identity folds `env`, network, services and image into the key). With that, a PR pays a snapshot restore (about 0.12–0.30 s, or nothing when base steps are skipped) instead of a cold install (about 101 s in our measurements). Forks are deliberately read-only and still need approval — do not weaken that barrier to speed up a fork PR.
- **Waiting for a machine**: when no machine is free (the install's `maxMachines`, or Cloudflare has none of that size), the repository's `Hub` keeps one queue instead of every run retrying on its own. A manual run and a pull request labelled `urgent` go first; otherwise the longest wait goes first, a smaller machine breaks a tie, and a large job that has waited 30 seconds keeps the next slot ahead of smaller ones. The waiting job's reason reads `waiting for capacity: position 3 of 7`. A run cancelled while it waits leaves the queue.

## Services

Attach sidecar OCI images with `Service.oci(name, options)`. Services run in isolated mount and PID namespaces sharing `localhost` (`127.0.0.1`) with the job—no Docker daemon required.

```ts
import { Job, Service, Step } from "@rijudevx/cf-ci/pipeline"

yield* Job.make(
  "integration",
  {
    services: [
      Service.oci("postgres", {
        image: "pgvector/pgvector:pg18",
        env: { POSTGRES_PASSWORD: "ci", POSTGRES_DB: "app" },
        ready: Service.tcp(5432),
      }),
      Service.oci("redis", {
        image: "redis:7-alpine",
        command: ["redis-server", "--save", ""],
        ready: Service.tcp(6379),
      }),
    ],
  },
  Step.sh`DATABASE_URL=postgres://postgres:ci@127.0.0.1:5432/app REDIS_URL=redis://127.0.0.1:6379 pnpm test:int`,
)
```

`command` replaces the image's `Cmd` (keeping its `Entrypoint`). When `ready` is set to `Service.tcp(port)`, the runner waits up to 30 seconds for the port to open and remain stable; without `ready`, the runner checks that the process stays alive for 500 ms. On pull requests and forks, `Policy.safe` restricts service images to public registries (`docker.io`, `ghcr.io`, `quay.io`, `public.ecr.aws`, `mcr.microsoft.com`, `gcr.io`, `registry.k8s.io`).

## Artifacts

Upload directories or files with `Artifact.upload` and download them in downstream jobs with `Artifact.download`. Both resolve paths strictly inside the workspace.

```ts
const build = yield* Job.make(
  "build",
  {},
  Effect.gen(function* () {
    yield* Step.sh`pnpm build`
    const dist = yield* Artifact.upload("dist", { path: "dist" })
    yield* Artifact.upload("junit", {
      path: "reports/junit.xml",
      when: "always",
      report: "junit",
    })
    return { dist }
  }),
)

yield* Job.make(
  "smoke",
  {},
  Effect.gen(function* () {
    yield* Artifact.download(build.out.dist, { to: "dist" })
    yield* Step.sh`node dist/server.js --smoke`
  }),
)
```

`Artifact.upload` supports `when: "success" | "always"` and `report: "junit" | "sarif"`. Passing `build.out.dist` to `Artifact.download` automatically adds `build` to the consumer's `needs`.

## Secrets and environments

Declare secrets on a job using `Secret.bearer`, `Secret.header`, or `Secret.env`. Under `Policy.safe`, only `Job.once` with an `environment` receives secrets, and only from protected commits. Setting `environment` on `Job.make` is rejected by `describe` in plan v1.

```ts
import { Job, Network, Secret, Step } from "@rijudevx/cf-ci/pipeline"

yield* Job.once(
  "publish",
  {
    lock: "publish-prod",
    environment: "production",
    network: Network.hosts("api.example.com"),
    secrets: {
      api: Secret.bearer("API_TOKEN", { hosts: ["api.example.com"] }),
      sentry: Secret.env("SENTRY_DSN"),
    },
  },
  Step.sh`curl -fsS -X POST https://api.example.com/release`,
)
```

- `Secret.bearer(name, { hosts })` and `Secret.header(name, { hosts, header, prefix? })`: inject the secret at the egress gateway on HTTPS requests to exact public hostnames. The secret never enters the sandbox, and redirects are returned unfollowed. `network` must be `Network.hosts(...)` covering every listed host (for example, `Secret.bearer` with `Network.open` is denied).
- `Secret.env(name)`: delivers the secret as an environment variable inside the sandbox and redacts its value (raw, base64, base64url, URL-encoded, and JSON-escaped forms of length >= 6) from logs. Reserved variable names (`CF_CI_*`, `GITHUB_*`, `PATH`, `HOME`, `NODE_OPTIONS`, `BASH_ENV`, `ENV`, `LD_*`, `DYLD_*`) are refused. Inside `Step.run`, read secrets with `JobContext.secret(name)`, which returns `Redacted.Redacted<string>`.

## Run-once deploys (`Job.once`)

Use `Job.once` for deployments and side-effecting releases. Unlike `Job.make`, `Job.once` takes a required `lock` expression and prohibits `retry`, `reuse`, and `base` at the type level.

```ts
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { Expr, Job, Network, Pipeline, Secret, Step, Trigger } from "@rijudevx/cf-ci/pipeline"

export const deploy = Pipeline.make(
  "deploy",
  {
    on: [Trigger.manual(), Trigger.deployment({ environments: ["production"] })],
    inputs: { app: Schema.Literals(["web", "api"]), tag: Schema.String },
  },
  Effect.fn(function* ({ inputs }) {
    yield* Job.once(
      "ship",
      {
        lock: Expr.text`deploy-${inputs.app}-production`,
        environment: "production",
        requires: ["ci / check"],
        url: Expr.text`https://${inputs.app}.example.com`,
        checkout: { ref: inputs.tag, depth: 0 },
        github: { contents: "write" },
        network: Network.hosts("api.example.com"),
        secrets: {
          deployToken: Secret.bearer("DEPLOY_TOKEN", { hosts: ["api.example.com"] }),
        },
      },
      Step.sh`pnpm deploy ${inputs.app} ${inputs.tag}`,
    )
  }),
)
```

- **Locks**: `lock` is held fairly across queued, running, and `Unknown` states so two deploys with the same lock never overlap.
- **GitHub Environments**: `environment` enforces the GitHub Environment's protection rules (wait timer, branch policy, required reviewers, prevent-self-review) before launch. A missing GitHub Environment is denied rather than auto-created.
- **GitHub Deployments**: creates a deployment with `required_contexts` from `requires`, posts status updates, and sets `environment_url` when `url` evaluates to `https://`. When triggered by `Trigger.deployment` for the same environment, it updates the firing deployment instead of creating a duplicate.
- **Crash handling**: if a machine dies before claiming work, it relaunches; if it fails after claiming, the instance enters `Unknown` and holds its lock until an operator resolves it.

## Docker in jobs (`nestedContainers`)

Set `nestedContainers: true` to start a `dockerd` daemon (`overlay2`, registry mirror `https://mirror.gcr.io`) beside the job's checkout. Pair it with `Disk.make("docker", { path: "/var/lib/docker" })` to carry image layers across runs.

```ts
import { Disk, Job, Step } from "@rijudevx/cf-ci/pipeline"

yield* Job.make(
  "container-build",
  {
    nestedContainers: true,
    disks: [Disk.make("docker", { path: "/var/lib/docker" })],
  },
  Step.sh`docker build -t app:test .`,
)
```

`nestedContainers` requires `dockerd` in the install's toolchain. It is refused for fork pull requests and cannot be used with `Job.compute`. For member pull requests, the egress gateway allows `GET` and `HEAD` requests to public image pull hosts (`registry-1.docker.io`, `auth.docker.io`, `production.cloudflare.docker.com`, `ghcr.io`, `pkg-containers.githubusercontent.com`, `mirror.gcr.io`, `mcr.microsoft.com`, `*.data.mcr.microsoft.com`).

## What pull requests and forks may do

`Policy.safe` grants capabilities based on provenance (`protected` commits on protected branches, `member` PR branches in the same repository, or `fork` PRs):

| Capability | `protected` | `member` PR | `fork` PR |
| --- | --- | --- | --- |
| Pipeline definition | `head` | `head` | `base` |
| Start mode | `automatic` | `automatic` | `needs-approval` |
| `Job.once` (deploys) | allowed | refused | refused |
| Secrets (`Secret.*`) | `Job.once` + `environment` | refused | refused |
| Network | as declared | narrowed to package registries (+ image pull `GET`/`HEAD` if `nestedContainers`) | narrowed to package registries (`Network.none` stays `none`) |
| Cache read | `["trusted"]` (none for `Job.once`) | `["trusted", "members"]` (main's trusted hit wins; members is the fallback) | `["trusted"]` |
| Cache write | `"trusted"` (none for `Job.once`) | `"members"` | none |
| Services (`Service.oci`) | any valid registry | public `IMAGE_REGISTRIES` only | public `IMAGE_REGISTRIES` only |
| Job image (`Image.oci`) | any valid registry | public `IMAGE_REGISTRIES` only | public `IMAGE_REGISTRIES` only |
| `nestedContainers` | allowed | allowed | refused |
| `github` token | `contents: "read"` (`"write"` on `Job.once`) | `contents: "read"` | `contents: "read"` |
| `privileged` | refused | refused | refused |
| Max job duration | >6 h (auto-renewed) | >6 h (auto-renewed) | >6 h (auto-renewed) |

`members` cache scope is shared across member branches and same-repository pull requests (`refs/heads/*` for members and `refs/pull/*/head`), while fork pull requests stay isolated in read-only `trusted`.

When `Network.registries` (or narrowed PR network) is active, the egress gateway allows read-only `GET`/`HEAD` requests to Debian apt hosts (`deb.debian.org`, `security.debian.org`) over both HTTP and HTTPS. Caveat: HTTPS-only or custom apt mirrors outside those two hostnames require explicit `Network.hosts(...)` (and are not reachable on narrowed PR jobs), and `POST`/write methods are always blocked.

A `Job.compute` gets none of the network, cache or secret rows whatever the definition asks: its Dynamic Worker has no bindings, no secrets and `globalOutbound: null`, and `Policy.safe` grants it no cache scope. Like any job, fork code still needs approval to start.

## Not supported yet

The following features are defined in types or under active development, and are currently refused or unverified:

- **`privileged: true` jobs**: refused by `Policy.safe`.
- **`environment` on `Job.make`**: rejected by `describe` in plan v1; only `Job.once` carries `environment`.
- **Platforms other than Cloudflare**: not yet implemented.
- **Built, not yet proven on real machines** (per `README.md`): environment required reviewers, approval of fork pull requests, and the console page.
