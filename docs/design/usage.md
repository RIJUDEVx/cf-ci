# Usage (caller's view)

Pipeline files describe. They are evaluated once per commit, in a sandbox with no secrets, into a
JSON **plan**. The control plane validates the plan, asks your policy about every job, and executes
it. It never imports your code. Placeholder packages:

| Package | Who imports it |
| --- | --- |
| `@ci/pipeline` | `ci/*.ts` in the repo being built |
| `@ci/server` | your Alchemy stack |
| `@ci/cloudflare`, `@ci/modal`, `@ci/e2b`, ... | your Alchemy stack, one per sandbox platform |
| `@ci/cli` | `pnpm ci ...` on a laptop |

## 1. Install: `alchemy.run.ts`

```bash
pnpm ci github create-app --org acme      # GitHub App manifest flow; writes the key to Secrets Store
pnpm alchemy deploy --stage prod
```

```ts
// src/ci.ts: the control plane. Public: GitHub webhooks and sandboxes reach it.
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Effect from "effect/Effect"
import { ControlPlane, GitHubApp, Policy } from "@ci/server"
import { CloudflareSandboxes } from "@ci/cloudflare"
import { Store } from "./store.ts"

export default class Ci extends Cloudflare.Worker<Ci>()(
  "Ci",
  { main: import.meta.url, domain: "ci.acme.dev" },
  ControlPlane.make({
    github: GitHubApp.fromSecretsStore(Store, { appId: "123456" }),
    repositories: ["acme/shop"],
    pools: {
      default: CloudflareSandboxes.pool({ maxInstances: 40 }),
    },
    policy: Policy.safe,
  }).pipe(Effect.provide(ControlPlane.CloudflareLive)),
) {}
```

```ts
// src/console.ts: the web page, behind Access. A separate Worker, because Access gates a whole Worker.
export default class Console extends Cloudflare.Worker<Console>()(
  "CiConsole",
  { main: import.meta.url, domain: "ci-console.acme.dev", access: { policies: [Staff] } },
  ConsoleApp.make({ controlPlane: Ci }),
) {}
```

```ts
// alchemy.run.ts
export default Alchemy.Stack(
  "Ci",
  { providers: Layer.mergeAll(Cloudflare.providers(), GitHub.providers()), state: Cloudflare.state() },
  Effect.gen(function* () {
    const ci = yield* Ci
    const console = yield* Console
    // Pin the required check to our App, so nothing else can publish it.
    yield* GitHub.Ruleset("main", { /* required check "ci / check", integration id 123456 */ })
    return { webhook: ci.url, console: console.url }
  }),
)
```

`Policy.safe` is the default. It grants:

| Where the definition came from | Secrets | Network | Cache | Starts by itself |
| --- | --- | --- | --- | --- |
| `protected`: at the head of a protected branch | the environments the job names, if GitHub's rules pass | as declared | write trusted | yes |
| `member`: a PR branch in the same repo | none | package registries only | write `pr-N`, read trusted | yes |
| `fork` | none | package registries only | read trusted | no, a maintainer presses **Run** on the check |

To change it, write a function. It is *your* code in *your* Worker. It sees plan data, never user code.

```ts
policy: Policy.make((request) =>
  request.job.privileged && request.provenance !== "protected"
    ? Effect.fail(new Policy.Denied({ reason: "privileged jobs only run from main" }))
    : Policy.safe.grant(request).pipe(
        Effect.map((grant) => ({ ...grant, network: Network.open })),
      ),
),
```

## 2. A CI pipeline: `ci/check.ts`

```ts
import { Artifact, Cache, Expr, Image, Job, Pipeline, Service, Step, Trigger } from "@ci/pipeline"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { Effect, Schedule, Schema } from "effect"

const node = Image.oci("node:24-bookworm")

const pnpmStore = Cache.make("pnpm", {
  // Resolved from git blob ids by the control plane. No sandbox walks a tree to compute a key.
  key: Expr.text`pnpm-${Expr.filesHash("pnpm-lock.yaml")}`,
  restore: ["pnpm-"],
  paths: ["/root/.local/share/pnpm"],
})

export const check = Pipeline.make(
  "check",
  {
    on: [Trigger.pullRequest(), Trigger.push({ branches: ["main"] })],
    concurrency: { group: (e) => Expr.text`check-${e.ref}`, whenBusy: "cancel-running" },
  },
  Effect.fn(function* ({ event }) {
    const install = yield* Job.make(
      "install",
      { image: node, caches: [pnpmStore], timeout: "5 minutes" },
      Effect.gen(function* () {
        yield* Step.sh`corepack enable && pnpm install --frozen-lockfile`
        // A step body written as an Effect program. Runs inside this job's sandbox.
        const packages = yield* Step.run("affected", {
          input: { base: event.baseSha },
          success: Schema.Array(Schema.Struct({ name: Schema.String, dir: Schema.String })),
          error: TurboFailed,
          execute: Effect.fn(function* ({ base }) {
            const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
            const out = yield* spawner.string(
              ChildProcess.make("pnpm", ["turbo", "ls", "--output=json", `--filter=...[${base}]`]),
            ).pipe(
              Effect.retry({ times: 2, schedule: Schedule.exponential("1 second") }),
              Effect.mapError((cause) => new TurboFailed({ message: String(cause) })),
            )
            return yield* decodeAffected(out) // your Schema decode; fails with TurboFailed
          }),
        })
        return { packages }
      }),
    )

    // Same files on disk as `install` left. `Workspace` picks the platform's snapshot when it has one.
    const from = install.workspace

    yield* Job.make("lint", { image: node, from }, Step.sh`pnpm lint`)

    // Dynamic matrix: `over` is another job's output. `test` runs once per element.
    const test = yield* Job.matrix(
      "test",
      {
        image: node,
        from,
        over: install.out.packages,
        key: (pkg) => pkg.name,
        max: 40,                    // required when `over` is dynamic; the plan's worst case is visible
        concurrency: 8,
        failFast: false,
        when: Expr.gt(Expr.length(install.out.packages), 0),
        services: [Service.oci("postgres", {
          image: "postgres:17",
          env: { POSTGRES_PASSWORD: "ci" },
          ready: Service.tcp(5432),
        })],
        retry: { times: 1, on: ["infrastructure"] },
        timeout: "15 minutes",
      },
      Effect.fn(function* (pkg) {
        yield* Step.sh`pnpm --filter ${pkg.name} test -- --reporter=junit --outputFile=junit.xml`
        yield* Artifact.upload("junit", {
          path: Expr.text`${pkg.dir}/junit.xml`, when: "always", report: "junit",
        })
      }),
    )

    // Static matrix: plain TypeScript. Values are real at plan time.
    const builds = yield* Effect.forEach(["web", "api"] as const, (app) =>
      Job.make(`build-${app}`, { image: node, from },
        Effect.gen(function* () {
          yield* Step.sh`pnpm --filter ${app} build`
          return { dist: yield* Artifact.upload(`${app}-dist`, { path: `apps/${app}/dist` }) }
        })),
    )

    // Conditions are expressions over data. `always` + `status` is GitHub's `if: always()`.
    yield* Job.make(
      "report",
      { when: Expr.always, needs: [test, ...builds], checkout: false },
      Step.summary(Expr.text`tests: **${test.status}**`),
    )
  }),
)

class TurboFailed extends Schema.TaggedError<TurboFailed>()("TurboFailed", { message: Schema.String }) {}
```

```ts
// ci/index.ts: the one entry point the evaluator loads
export default Repository.make({
  pipelines: [check, deploy, nightly],
  reads: ["package.json", "pnpm-workspace.yaml"], // files the description may read; nothing else is on disk
})
```

What you see: `install.out.packages` is an `Expr<ReadonlyArray<{name, dir}>>`, not an array.
`if (pkg.name === "api")` on a dynamic element is a compile error (`Expr` has no boolean overlap with
`string`); write `Expr.eq(pkg.name, "api")`. Using an `Expr` from another job *is* the `needs` edge.
Interpolating an `Expr` into `Step.sh` becomes a quoted positional argument, so a branch called
`$(curl evil)` is a string.

### Deciding without starting a machine

```ts
// An ordinary Effect program in a Worker isolate. It cannot use a disk or start a process: such a body does not compile.
const verdict = yield* Job.compute("same-tree-verdict", {
  input: { sha: event.sha },
  success: Schema.Struct({ reused: Schema.Boolean }),
  error: ApiFailed,
  github: { statuses: "read" },
  execute: readVerdict, // (input) => Effect<{ reused: boolean }, ApiFailed, HttpClient | JobContext>
})

yield* Job.make("gate", { image: node, when: Expr.not(verdict.out.reused) }, Step.sh`pnpm app:ci`)
```

## 3. A production deploy: `ci/deploy.ts`

```ts
import { HttpClient } from "effect/http"
import { JobContext, Secret } from "@ci/pipeline" // plus the imports above

export const deploy = Pipeline.make(
  "deploy",
  {
    on: [
      Trigger.manual(),
      Trigger.deployment({ environments: ["production"] }), // GitHub Deployment made by anyone else
    ],
    inputs: { app: Schema.Literals(["web", "api"]), dryRun: Schema.Boolean },
  },
  Effect.fn(function* ({ event, inputs }) {
    const build = yield* Job.make("build", { image: node },
      Effect.gen(function* () {
        yield* Step.sh`pnpm install --frozen-lockfile && pnpm --filter ${inputs.app} build`
        return { dist: yield* Artifact.upload("dist", { path: Expr.text`apps/${inputs.app}/dist` }) }
      }))

    // Job.once: user code starts at most once. There is no `retry` field to set.
    const ship = yield* Job.once(
      "ship",
      {
        image: node,
        when: Expr.not(inputs.dryRun),
        environment: "production",
        lock: Expr.text`deploy-${inputs.app}-production`,   // held while queued, running AND unknown
        requires: ["ci / check"],                           // GitHub required_contexts
        url: Expr.text`https://${inputs.app}.acme.dev`,
        secrets: {
          // Never enters the sandbox: added to matching requests on the way out.
          cloudflare: Secret.bearer("CLOUDFLARE_API_TOKEN", { hosts: ["api.cloudflare.com"] }),
          // Must be readable by the process. Plan shows it; policy can refuse it.
          sentry: Secret.env("SENTRY_DSN"),
        },
        timeout: "20 minutes",
      },
      Effect.gen(function* () {
        yield* Artifact.download(build.out.dist, { to: "dist" })
        yield* Step.sh`pnpm alchemy deploy --stage prod`
        const version = yield* Step.run("tag", {
          input: { app: inputs.app, sha: event.sha },
          success: Schema.String,
          execute: Effect.fn(function* ({ app, sha }) {
            const job = yield* JobContext            // deployment id, log group, summary, annotations
            const gh = yield* HttpClient.HttpClient  // installation token is injected on the way out
            const tag = `${app}@${sha.slice(0, 7)}`
            yield* createTag(gh, job.repository, tag, sha)
            yield* job.summary(`Released ${tag}`)
            return tag
          }),
        })
        return { version }
      }),
    )

    yield* Job.make("smoke", { needs: [ship], checkout: false }, Step.sh`curl -fsS https://acme.dev/health`)
  }),
)
```

Reviewers, wait timer, branch policy and prevent-self-review are **not** in this file. They are read
from the GitHub Environment `production` and enforced by the control plane before a launch. Approve
from the check's button, the console, or `pnpm ci approve <run> ship`. The operator token approves
only what has no GitHub required reviewers (forks); an environment with required reviewers needs a
reviewer click (user, or an active team member; self-review rules hold). A GitHub error retries with
backoff and never counts as allowed; an environment that does not exist denies (GitHub would
auto-create; we do not).

`Job.once` runs only from protected code: definition and code provenance must both be `protected`,
and a job with secrets needs `environment`. Restartable jobs never get secrets. A `checkout.ref` on
Once resolves to a sha; code is `protected` only when that commit is the head of, or an ancestor of,
a protected branch head. An `Injected` secret needs exact hostnames, a legal header, and a `Hosts`
network that allows those hosts; `Injected` with `Open` is denied until interception with internet
enabled is proven live.

Locks are fair: the hub grants now or enqueues; release grants the oldest waiter and retries until
that Run answers. A cancelled waiter releases its place. The grant is recorded before the Run hears;
re-grant to the same holder is a no-op; a lock is never granted twice and stays held through Unknown.

If the machine dies before the job claims its work, it is relaunched: no code of yours had run. After
the claim it becomes **unknown**, the lock stays held, the GitHub deployment stays `in_progress` with
the reason, and it waits:

```bash
pnpm ci show 8f3a              # ship: unknown since 14:02, reason, deployment id
pnpm ci resolve 8f3a ship --as success   # or failure; records you, releases the lock
```

A deployment is created once per instance after lock+gate and before Launch (`required_contexts`
from `requires`, payload `{run, job, key}`); a lost reply reuses ours via `listDeployments`. 409/422
fails the instance with GitHub's message. Statuses post best-effort: `queued`, `in_progress` on claim
(log URL is the run page), `in_progress` with `unknown: needs a person` while unknown, and
`success`/`failure`/`error` at Finished with `environment_url` only when `url` evaluates to https.
No deployment is created when the run was fired by `Trigger.deployment` for the same environment;
that firing id is reused.

Secrets:

```bash
echo -n "$VALUE" | pnpm ci secrets set CLOUDFLARE_API_TOKEN --env production --repo acme/shop   # sealed locally, never in argv
pnpm ci secrets list --env production --repo acme/shop        # names, versions, dates, never values
pnpm ci secrets rm CLOUDFLARE_API_TOKEN --env production --repo acme/shop
pnpm ci secrets audit --repo acme/shop
pnpm ci secrets diff --env production --repo acme/shop       # names GitHub has that the vault lacks or that are newer
```

`Secret.env` arrives only in the claim reply (`env` + `redact`), never in `prepared` or DO storage; a
repeated claim with the same nonce answers them again. `Injected` never enters the sandbox: the
egress entrypoint asks the Attempt for the header value and sets it, https only, while claimed and
not ended; redirects return to the sandbox unfollowed so the header cannot leak. Logs redact values
again in the Attempt (raw, base64, URL-encoded, >= 6 chars).

## 4. A non-GitHub trigger, an arbitrary non-JS image

```ts
// ci/nightly.ts
export const nightly = Pipeline.make(
  "reindex",
  {
    on: [
      Trigger.schedule("0 3 * * *", { timeZone: "Asia/Kolkata" }),
      Trigger.webhook("erp", { body: Schema.Struct({ tenant: Schema.String }) }),
    ],
    inputs: { tenant: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("all"))) },
  },
  Effect.fn(function* ({ inputs }) {
    yield* Job.make(
      "etl",
      {
        image: Image.oci("ghcr.io/acme/etl-rust:2.4"), // no Node, no shell assumptions
        checkout: false,
        machine: { cpu: 4, memoryMiB: 8192 },
        services: [Service.oci("redis", { image: "redis:7", ready: Service.tcp(6379) })],
        timeout: "2 hours",
      },
      Step.exec(["/usr/local/bin/etl", "--tenant", inputs.tenant]),
    )
  }),
)
```

`POST https://ci.acme.dev/hooks/acme/shop/erp` with an HMAC made from `pnpm ci hooks secret erp`. A
webhook body is data for `inputs`; it cannot name an image, a secret or a ref.

## 5. Swapping the sandbox platform

```ts
// src/ci.ts: the only file that changes. Pipelines do not.
  pools: {
-   default: CloudflareSandboxes.pool({ maxInstances: 40 }),
+   default: ModalSandboxes.pool({ app: CiApp }),
+   gpu:     ModalSandboxes.pool({ app: CiApp, gpu: "A10G" }),
  },
```

```ts
Job.make("train", { pool: "gpu", image: Image.oci("pytorch/pytorch:2.9") }, Step.sh`python train.py`)
```

A pool states what it can do. A job that needs something its pool lacks is rejected at admission, on
the pull request, with the reason and the line, before a machine starts:

```
ci / check  x  job "ship": secret CLOUDFLARE_API_TOKEN must be injected on requests, and pool
               "default" (boat) cannot change outgoing requests. Use another pool, or let the policy
               return { secretFallback: "env" } for this job.        ci/deploy.ts:34
```
