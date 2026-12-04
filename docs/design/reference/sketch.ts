/**
 * Design sketch. Types and signatures; bodies are `not implemented`.
 * Derived from usage.md. Checked against effect@4.1.5 typings.
 *
 * Trace: ci/*.ts --[evaluator sandbox]--> Plan (data) --decode--> admit(policy) --> Run.step() --> Command
 *        --> SandboxPlatform.launch --> runner claims --> runner sync()s events --> Run.step()
 *
 * Alchemy names used by the implementation, not re-exported here (file:line under packages/ of Alchemy's repository):
 *   Cloudflare.Worker / DurableObject          cloudflare/src/Workflows/DurableObjectEngine.ts:49-66,120-147 (DOs declared inside Worker init)
 *   makeCallback + Cloudflare.DurableObjectCallbacks   alchemy/src/Callback.ts:326, cloudflare/src/Workers/AlarmCallback.ts:75
 *   ContainerClient.start / interceptOutboundHttps     cloudflare/src/Containers/ContainerClient.ts:125,171
 *   R2.PresignPutObject / PresignGetObject     cloudflare/src/R2/PresignPutObject.ts
 *   SecretsStore.ReadSecret                    cloudflare/src/SecretsStore/ReadSecret.ts:34
 *   GitHub.Credentials.fromApp                 github/src/Credentials.ts:101
 */
import type * as Duration from "effect/Duration"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import type * as FileSystem from "effect/FileSystem"
import type * as Path from "effect/Path"
import type { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import type * as HttpClient from "effect/http/HttpClient"
import type * as Option from "effect/Option"
import type * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import type * as Stream from "effect/Stream"

const todo = (what: string): never => {
  throw new Error(`not implemented: ${what}`)
}

// ════════════════════════════════════════════════════════════════════════════
// 1. PLAN: the only thing the control plane executes. Module `@ci/plan` (shared).
// ════════════════════════════════════════════════════════════════════════════

export const PlanDigest = Schema.String.pipe(Schema.brand("PlanDigest")) // sha256 of canonical JSON
export type PlanDigest = typeof PlanDigest.Type
export const BundleDigest = Schema.String.pipe(Schema.brand("BundleDigest"))
export const NodeId = Schema.String.pipe(Schema.brand("NodeId")) // "check/install/affected"
export type NodeId = typeof NodeId.Type
export const AttemptId = Schema.String.pipe(Schema.brand("AttemptId"))
export type AttemptId = typeof AttemptId.Type
export const RunId = Schema.String.pipe(Schema.brand("RunId"))
export type RunId = typeof RunId.Type

/**
 * Expressions. Total: no recursion, no loops, no user functions; cost is the node count. Evaluating one
 * gives a value or `Absent` (its producer was skipped, failed, or is gone). `Absent` is contagious;
 * only `orElse` and `status` absorb it. A `when` that is `Absent` is false.
 */
export type ExprNode =
  | { readonly _tag: "Literal"; readonly value: Schema.Json }
  | { readonly _tag: "Output"; readonly step: string } // a Step.run success value
  | { readonly _tag: "Status"; readonly job: string }
  | { readonly _tag: "Event"; readonly field: string }
  | { readonly _tag: "Input"; readonly name: string }
  | { readonly _tag: "Element" } // current matrix element
  | { readonly _tag: "FilesHash"; readonly globs: ReadonlyArray<string> } // git tree ids, GitHub API
  | { readonly _tag: "FilesChanged"; readonly globs: ReadonlyArray<string>; readonly except: ReadonlyArray<string> } // compare API; GitHub caps the list, and a truncated list reads as "changed"
  | { readonly _tag: "Get"; readonly of: ExprNode; readonly key: string }
  | { readonly _tag: "Op"; readonly op: typeof ExprOp.Type; readonly args: ReadonlyArray<ExprNode> }

export const ExprOp = Schema.Literals([
  "eq", "lt", "gt", "and", "or", "not", "in", "length", "concat", "orElse", "collect", "startsWith",
])
export const ExprNode: Schema.Codec<ExprNode, unknown> = Schema.suspend(() =>
  // TODO: Schema.Union of the ten tagged structs above
  todo("ExprNode schema"),
)

const PlanExpr = ExprNode

export const PlanStep = Schema.Union([
  /** argv; `Expr` parts are whole arguments, so nothing is ever spliced into a shell line */
  Schema.TaggedStruct("Exec", { id: NodeId, argv: Schema.Array(PlanExpr), when: PlanExpr, cwd: Schema.optionalKey(Schema.String) }),
  Schema.TaggedStruct("Shell", { id: NodeId, script: Schema.String, args: Schema.Array(PlanExpr), when: PlanExpr }),
  /** An Effect program. The control plane knows its name and wire schemas, never its code. */
  Schema.TaggedStruct("Program", {
    id: NodeId,
    input: Schema.Record(Schema.String, PlanExpr),
    success: Schema.JsonObject, // JSON Schema; the reducer validates reported outputs against it
    when: PlanExpr,
  }),
  Schema.TaggedStruct("ArtifactPut", { id: NodeId, name: Schema.String, path: PlanExpr, when: PlanExpr, report: Schema.optionalKey(Schema.Literals(["junit", "sarif"])) }),
  Schema.TaggedStruct("ArtifactGet", { id: NodeId, from: PlanExpr, to: Schema.String, when: PlanExpr }),
  Schema.TaggedStruct("Summary", { id: NodeId, markdown: PlanExpr, when: PlanExpr }),
])

export const PlanSecret = Schema.Union([
  Schema.TaggedStruct("Injected", {
    name: Schema.String, hosts: Schema.Array(Schema.String), header: Schema.String, prefix: Schema.String,
  }),
  Schema.TaggedStruct("Env", { name: Schema.String, as: Schema.String }),
])

/** The one difference that decides crash behaviour, as data. `Once` has no retry field. */
export const PlanEffect = Schema.Union([
  Schema.TaggedStruct("Restartable", {
    infrastructureRetries: Schema.Int, // control plane lost the attempt; default 2
    failureRetries: Schema.Int, // user code failed; default 0
    retryTags: Schema.Array(Schema.String), // typed error tags; empty = any
    backoffMillis: Schema.Int,
  }),
  Schema.TaggedStruct("Once", {
    lock: PlanExpr,
    environment: Schema.optionalKey(Schema.String),
    requires: Schema.Array(Schema.String),
    url: Schema.optionalKey(PlanExpr),
  }),
])

export const PlanNetwork = Schema.Union([
  Schema.TaggedStruct("None", {}),
  Schema.TaggedStruct("Hosts", { hosts: Schema.Array(Schema.String) }),
  Schema.TaggedStruct("Open", {}),
])

export const PlanJob = Schema.Struct({
  id: NodeId,
  effect: PlanEffect,
  /** edges from `needs` plus every Expr this job mentions. Derived by the evaluator, re-derived on decode. */
  needs: Schema.Array(NodeId),
  when: PlanExpr,
  matrix: Schema.optionalKey(Schema.Struct({
    over: PlanExpr, key: PlanExpr, max: Schema.Int, concurrency: Schema.Int, failFast: Schema.Boolean,
  })),
  /** "isolate": a Job.compute, in a Worker isolate apart from the control plane. "sandbox": everything else. */
  host: Schema.Literals(["sandbox", "isolate"]),
  nestedContainers: Schema.Boolean, // needs a Docker daemon; matched against Capabilities
  pool: Schema.String,
  image: Schema.Union([
    Schema.TaggedStruct("Host", {}),
    Schema.TaggedStruct("Oci", { ref: Schema.String, registrySecret: Schema.optionalKey(Schema.String) }),
  ]),
  machine: Schema.Struct({ cpu: Schema.Number, memoryMiB: Schema.Int, diskMiB: Schema.Int, gpu: Schema.optionalKey(Schema.String) }),
  from: Schema.optionalKey(NodeId), // start from that job's workspace
  checkout: Schema.Union([Schema.TaggedStruct("None", {}), Schema.TaggedStruct("Commit", { depth: Schema.Int, ref: Schema.optionalKey(PlanExpr) })]),
  services: Schema.Array(Schema.Struct({
    name: Schema.String, ref: Schema.String, env: Schema.Record(Schema.String, Schema.String),
    command: Schema.Array(Schema.String), readyPort: Schema.optionalKey(Schema.Int), readyMillis: Schema.Int,
  })),
  caches: Schema.Array(Schema.Struct({ name: Schema.String, key: PlanExpr, restore: Schema.Array(Schema.String), paths: Schema.Array(Schema.String) })),
  secrets: Schema.Array(PlanSecret),
  env: Schema.Record(Schema.String, PlanExpr),
  network: PlanNetwork,
  github: Schema.Record(Schema.String, Schema.Literals(["read", "write"])), // installation token ask
  privileged: Schema.Boolean,
  continueOnError: Schema.Boolean,
  timeoutMillis: Schema.Int,
  steps: Schema.Array(PlanStep),
  source: Schema.Struct({ file: Schema.String, line: Schema.Int }), // for annotations
})
export type PlanJob = typeof PlanJob.Type

export const PlanTrigger = Schema.Union([
  Schema.TaggedStruct("PullRequest", { branches: Schema.Array(Schema.String), paths: Schema.Array(Schema.String), types: Schema.Array(Schema.String) }),
  Schema.TaggedStruct("Push", { branches: Schema.Array(Schema.String), tags: Schema.Array(Schema.String), paths: Schema.Array(Schema.String) }),
  Schema.TaggedStruct("Schedule", { cron: Schema.String, timeZone: Schema.String }),
  Schema.TaggedStruct("Manual", {}),
  Schema.TaggedStruct("Deployment", { environments: Schema.Array(Schema.String) }),
  Schema.TaggedStruct("Webhook", { name: Schema.String }),
  Schema.TaggedStruct("Pipeline", { name: Schema.String, conclusions: Schema.Array(Schema.String) }),
])

export const PlanPipeline = Schema.Struct({
  name: Schema.String,
  on: Schema.Array(PlanTrigger),
  inputs: Schema.JsonObject, // JSON Schema; renders the dispatch form
  concurrency: Schema.optionalKey(Schema.Struct({ group: PlanExpr, whenBusy: Schema.Literals(["queue", "replace-queued", "cancel-running"]) })),
  /** "job": every job is its own check run, created before a machine starts. The pipeline check always exists. */
  checks: Schema.Literals(["pipeline", "job"]),
  /** Verdict when every job was skipped. Default "fail": nothing having run is not a pass. */
  whenNothingRuns: Schema.Literals(["fail", "pass"]),
  jobs: Schema.Array(PlanJob),
})

/**
 * Every pipeline of one commit. Immutable, content-addressed, stored in R2 under its digest.
 * Triggers are data in it, so an event never re-evaluates anything.
 */
export const Plan = Schema.Struct({
  version: Schema.Literal(1),
  bundle: BundleDigest, // the JS that holds Program bodies; same bytes the evaluator ran
  pipelines: Schema.Array(PlanPipeline),
})
export type Plan = typeof Plan.Type

export class PlanInvalid extends Schema.TaggedError<PlanInvalid>()("PlanInvalid", {
  problems: Schema.Array(Schema.Struct({ file: Schema.String, line: Schema.Int, message: Schema.String })),
}) {}

/**
 * The only door in. Untrusted bytes -> `Plan`: schema, size (4 MiB), acyclic, refs resolve and were
 * produced by an ancestor, matrix bounds, recomputed `needs`, digest. Pure.
 */
export const decodePlan = (bytes: Uint8Array): Effect.Effect<{ readonly plan: Plan; readonly digest: PlanDigest }, PlanInvalid> =>
  todo("decodePlan")

// ════════════════════════════════════════════════════════════════════════════
// 2. AUTHORING: `@ci/pipeline`. Builds a plan; inert until evaluated.
// ════════════════════════════════════════════════════════════════════════════

declare const ExprType: unique symbol
/** A value that exists at run time. At plan time it is a description, so it has no JS operators. */
export interface Expr<out A> {
  readonly [ExprType]: () => A
  readonly node: ExprNode
}
/** Structs get typed property access that builds `Get` nodes (a Proxy, as Alchemy's Output does). */
export type ExprOf<A> = [A] extends [string | number | boolean | null | ReadonlyArray<unknown>]
  ? Expr<A>
  : Expr<A> & { readonly [K in keyof A]: ExprOf<A[K]> }
/** A plain value is accepted wherever an expression is. */
export type In<A> = A | Expr<A>
export type ValueOf<I> = I extends Expr<infer A> ? A : I

export type JobStatus = "success" | "failure" | "cancelled" | "skipped" | "unknown"
type Text = string | number | Expr<string> | Expr<number> | Expr<boolean> | Expr<JobStatus>

export const Expr: {
  readonly always: Expr<boolean>
  readonly failed: Expr<boolean>
  text(parts: TemplateStringsArray, ...values: ReadonlyArray<Text>): Expr<string>
  eq<A>(a: In<A>, b: In<NoInfer<A>>): Expr<boolean>
  gt(a: In<number>, b: In<number>): Expr<boolean>
  and(...all: ReadonlyArray<In<boolean>>): Expr<boolean>
  or(...any: ReadonlyArray<In<boolean>>): Expr<boolean>
  not(a: In<boolean>): Expr<boolean>
  in<A>(a: Expr<A>, values: ReadonlyArray<A>): Expr<boolean>
  length(a: Expr<ReadonlyArray<unknown>>): Expr<number>
  orElse<A>(a: Expr<A>, fallback: In<A>): Expr<A>
  filesHash(...globs: ReadonlyArray<string>): Expr<string>
  // True when a changed file matches `globs` and not `except`. Docs-only: not(filesChanged(["**"], { except: ["**/*.md"] })).
  filesChanged(globs: ReadonlyArray<string>, o?: { readonly except?: ReadonlyArray<string> }): Expr<boolean>
  startsWith(a: In<string>, prefix: string): Expr<boolean>
  has<A>(list: Expr<ReadonlyArray<A>>, value: In<NoInfer<A>>): Expr<boolean>
} = { } as never // TODO: thin constructors over ExprNode

/** Where jobs register. Provided only by the evaluator and the in-sandbox program host. */
export class PipelineScope extends Context.Service<PipelineScope, { readonly add: (job: PlanJob) => Effect.Effect<void> }>()("@ci/PipelineScope") {}
/** Where steps register. A step used outside a job is a type error. */
export class JobScope extends Context.Service<JobScope, { readonly add: (step: typeof PlanStep.Type) => Effect.Effect<void> }>()("@ci/JobScope") {}
/** Reads files named by `Repository.make({ reads })`. Other files are not on the evaluator's disk. */
export class PlanFiles extends Context.Service<PlanFiles, { readonly readText: (path: string) => Effect.Effect<string, PlanInvalid> }>()("@ci/PlanFiles") {}

/** What a step body may use: the sandbox it runs in, as ordinary Effect services. */
export interface JobContextService {
  readonly repository: string
  readonly sha: string
  readonly attempt: number
  readonly deploymentId: Option.Option<number>
  readonly secret: (name: string) => Effect.Effect<Redacted.Redacted<string>, SecretUnavailable>
  readonly annotate: (a: { readonly level: "notice" | "warning" | "failure"; readonly file: string; readonly line: number; readonly message: string }) => Effect.Effect<void>
  readonly summary: (markdown: string) => Effect.Effect<void>
}
export class JobContext extends Context.Service<JobContext, JobContextService>()("@ci/JobContext") {}
export class SecretUnavailable extends Schema.TaggedError<SecretUnavailable>()("SecretUnavailable", { name: Schema.String }) {}

export type StepServices =
  | JobContext | FileSystem.FileSystem | Path.Path | ChildProcessSpawner | HttpClient.HttpClient | Scope.Scope

/**
 * What a Job.compute body may use. No disk, no processes: a body that needs them does not compile, because
 * its requirements are not a subset of this. That is the whole rule for what may run in an isolate.
 */
export type ComputeServices = JobContext | HttpClient.HttpClient | Scope.Scope

type Steps<A = void> = Effect.Effect<A, never, JobScope | PlanFiles>
type StepOptions = { readonly name?: string; readonly when?: Expr<boolean>; readonly cwd?: string }

export const Step: {
  /** Literals are the script; every interpolation becomes a quoted positional argument. */
  sh(script: TemplateStringsArray, ...args: ReadonlyArray<Text>): Steps
  exec(argv: ReadonlyArray<Text>, options?: StepOptions): Steps
  summary(markdown: In<string>): Steps
  /**
   * An Effect program, run inside the job's sandbox by the program host. Everything it needs from
   * earlier steps comes through `input`; closures over plan-time constants are fine because the host
   * re-evaluates the same bundle and refuses to run if the plan digest differs (`PlanDrift`).
   * Typed failures are encoded with `error`; a defect is reported as a redacted string.
   */
  run<const I extends Record<string, unknown>, S extends Schema.Constraint = typeof Schema.Void, E extends Schema.Constraint = typeof Schema.Never>(
    name: string,
    options: {
      readonly input?: I
      readonly success?: S
      readonly error?: E
      readonly when?: Expr<boolean>
      readonly execute: (input: { readonly [K in keyof I]: ValueOf<I[K]> }) => Effect.Effect<S["Type"], E["Type"], StepServices>
    },
  ): Steps<ExprOf<S["Type"]>>
} = { } as never

declare const ArtifactType: unique symbol
export type ArtifactRef = Expr<{ readonly [ArtifactType]: true; readonly name: string }>
export const Artifact: {
  upload(name: string, o: { readonly path: In<string>; readonly when?: "success" | "always"; readonly report?: "junit" | "sarif" }): Steps<ArtifactRef>
  download(ref: ArtifactRef, o: { readonly to: string }): Steps
} = { } as never

export interface CacheSpec { readonly name: string; readonly key: Expr<string>; readonly restore: ReadonlyArray<string>; readonly paths: ReadonlyArray<string> }
export const Cache = { make: (_name: string, _o: Omit<CacheSpec, "name">): CacheSpec => todo("Cache.make") }

export type ImageSpec = PlanJob["image"]
export const Image: { readonly host: ImageSpec; oci(ref: string, o?: { readonly registrySecret?: string }): ImageSpec } = { } as never

export type ServiceSpec = PlanJob["services"][number]
export const Service: {
  tcp(port: number): { readonly port: number }
  oci(name: string, o: { readonly image: string; readonly env?: Record<string, string>; readonly command?: ReadonlyArray<string>; readonly ready?: { readonly port: number } }): ServiceSpec
} = { } as never

export type SecretSpec = typeof PlanSecret.Type
export const Secret: {
  bearer(name: string, o: { readonly hosts: ReadonlyArray<string> }): SecretSpec
  header(name: string, o: { readonly hosts: ReadonlyArray<string>; readonly header: string; readonly prefix?: string }): SecretSpec
  env(name: string): SecretSpec
} = { } as never

export type NetworkSpec = typeof PlanNetwork.Type
export const Network: { readonly none: NetworkSpec; readonly open: NetworkSpec; readonly registries: NetworkSpec; hosts(...h: ReadonlyArray<string>): NetworkSpec } = { } as never

/** A claim on another job's files. Opaque: snapshot or tarball is the control plane's choice. */
export interface Workspace { readonly job: NodeId }

interface AnyJobRef { readonly id: NodeId; readonly status: Expr<JobStatus> }
export interface JobRef<out Out> extends AnyJobRef { readonly out: Out; readonly workspace: Workspace }
export interface MatrixRef<out Out> extends AnyJobRef { readonly all: { readonly [K in keyof Out]: Expr<ReadonlyArray<ValueOf<Out[K]>>> } }

interface JobBase {
  readonly image?: ImageSpec
  readonly pool?: string
  readonly machine?: Partial<PlanJob["machine"]>
  readonly needs?: ReadonlyArray<AnyJobRef>
  readonly when?: Expr<boolean>
  readonly from?: Workspace
  /** `ref` is the CODE that runs. It is judged separately from where the definition came from. */
  readonly checkout?: false | { readonly depth?: number; readonly ref?: In<string> }
  readonly services?: ReadonlyArray<ServiceSpec>
  readonly caches?: ReadonlyArray<CacheSpec>
  readonly secrets?: Readonly<Record<string, SecretSpec>>
  readonly env?: Readonly<Record<string, In<string>>>
  readonly network?: NetworkSpec
  readonly github?: PlanJob["github"]
  readonly privileged?: boolean
  readonly nestedContainers?: boolean
  readonly continueOnError?: boolean
  readonly timeout?: Duration.Input
}
export interface JobOptions extends JobBase {
  /** Grants this environment's secrets and gates, without making a GitHub deployment. */
  readonly environment?: string
  readonly retry?: { readonly times: number; readonly on?: ReadonlyArray<"infrastructure" | "failure" | (string & {})>; readonly backoff?: Duration.Input }
}
/** No `retry`, and a lock is required: run-once is a constructor, not a flag. */
export interface OnceOptions extends JobBase {
  readonly lock: In<string>
  readonly environment?: string
  readonly requires?: ReadonlyArray<string>
  readonly url?: Expr<string>
  readonly retry?: never
}
export interface MatrixOptions<A> extends Omit<JobOptions, "retry"> {
  readonly retry?: JobOptions["retry"]
  readonly over: Expr<ReadonlyArray<A>>
  readonly key: (element: ExprOf<A>) => Expr<string>
  /** Upper bound. More elements fail the job: the plan's worst case is reviewable. */
  readonly max: number
  readonly concurrency?: number
  readonly failFast?: boolean
}
type Jobs<A> = Effect.Effect<A, never, PipelineScope | PlanFiles>

export const Job: {
  make<Out = void>(name: string, options: JobOptions, steps: Steps<Out>): Jobs<JobRef<Out>>
  once<Out = void>(name: string, options: OnceOptions, steps: Steps<Out>): Jobs<JobRef<Out>>
  /**
   * A small Effect program in a Worker isolate (128 MB, CPU-limited), for decisions: read the GitHub API,
   * choose what to run, post a result. Saves starting a machine to compute one boolean. It gets no secrets,
   * and network only as granted. It is a job: it has a grant, a claim, a log and a check like any other.
   */
  compute<const I extends Record<string, unknown>, S extends Schema.Constraint = typeof Schema.Void, E extends Schema.Constraint = typeof Schema.Never>(
    name: string,
    options: {
      readonly input?: I
      readonly success?: S
      readonly error?: E
      readonly needs?: ReadonlyArray<AnyJobRef>
      readonly when?: Expr<boolean>
      readonly network?: NetworkSpec
      readonly github?: PlanJob["github"]
      readonly timeout?: Duration.Input
      readonly execute: (input: { readonly [K in keyof I]: ValueOf<I[K]> }) => Effect.Effect<S["Type"], E["Type"], ComputeServices>
    },
  ): Jobs<JobRef<ExprOf<S["Type"]>>>
  /** Only for dynamic lists. For a static list use `Effect.forEach` over `Job.make`. */
  matrix<A, Out = void>(name: string, options: MatrixOptions<A>, steps: (element: ExprOf<A>) => Steps<Out>): Jobs<MatrixRef<Out>>
} = { } as never

export interface Event {
  readonly kind: Expr<"pull_request" | "push" | "schedule" | "manual" | "deployment" | "webhook" | "pipeline">
  readonly sha: Expr<string>; readonly baseSha: Expr<string>; readonly ref: Expr<string>; readonly actor: Expr<string>
  /** `Absent` unless the event is a pull request, so a condition over it is false elsewhere. */
  readonly pullRequest: { readonly number: Expr<number>; readonly title: Expr<string>; readonly draft: Expr<boolean>; readonly labels: Expr<ReadonlyArray<string>> }
  /** `Absent` unless a GitHub Deployment fired the run. Its record is used; no second one is created. */
  readonly deployment: { readonly id: Expr<number>; readonly environment: Expr<string> }
}
export type TriggerSpec = typeof PlanTrigger.Type
export const Trigger: {
  pullRequest(o?: { readonly branches?: ReadonlyArray<string>; readonly paths?: ReadonlyArray<string>; readonly types?: ReadonlyArray<string> }): TriggerSpec
  push(o?: { readonly branches?: ReadonlyArray<string>; readonly tags?: ReadonlyArray<string>; readonly paths?: ReadonlyArray<string> }): TriggerSpec
  schedule(cron: string, o?: { readonly timeZone?: string }): TriggerSpec
  manual(): TriggerSpec
  deployment(o: { readonly environments: ReadonlyArray<string> }): TriggerSpec
  webhook(name: string, o: { readonly body: Schema.Constraint }): TriggerSpec
  pipeline(p: Pipeline, o?: { readonly conclusions?: ReadonlyArray<string> }): TriggerSpec
} = { } as never

type InputExprs<F extends Schema.Struct.Fields> = { readonly [K in keyof F]: Expr<F[K]["Type"]> }
export interface Pipeline { readonly name: string }
interface PipelineOptions {
  readonly on: ReadonlyArray<TriggerSpec>
  readonly checks?: "pipeline" | "job"
  readonly whenNothingRuns?: "fail" | "pass"
  readonly concurrency?: { readonly group: (e: Event) => Expr<string>; readonly whenBusy: "queue" | "replace-queued" | "cancel-running" }
}
type PipelineBody<Context> = (context: Context) => Effect.Effect<unknown, never, PipelineScope | PlanFiles>
/**
 * One body argument on purpose: with two, `Effect.fn` over a one-parameter generator infers `any`.
 * Two overloads on purpose: an inferred empty `inputs` collapses to `never` through `Effect.fn`.
 */
export const Pipeline: {
  make(name: string, options: PipelineOptions & { readonly inputs?: never }, body: PipelineBody<{ readonly event: Event }>): Pipeline
  make<const F extends Schema.Struct.Fields>(
    name: string,
    options: PipelineOptions & { readonly inputs: F },
    body: PipelineBody<{ readonly event: Event; readonly inputs: InputExprs<F> }>,
  ): Pipeline
} = { } as never

export const Repository = {
  make: (_o: { readonly pipelines: ReadonlyArray<Pipeline>; readonly reads?: ReadonlyArray<string> }): { readonly pipelines: ReadonlyArray<Pipeline> } => todo("Repository.make"),
}

// ════════════════════════════════════════════════════════════════════════════
// 3. EVALUATOR + PROGRAM HOST: one module, `@ci/host`, shipped in the runner. Never in the Worker.
// ════════════════════════════════════════════════════════════════════════════

export class PlanDrift extends Schema.TaggedError<PlanDrift>()("PlanDrift", { expected: PlanDigest, actual: PlanDigest }) {}

export interface Host {
  /**
   * Bundle `ci/index.ts` and evaluate it. Clock is the commit time, Random is seeded from the tree id,
   * no network, no env, only `ci/**` and `reads` on disk. Same tree in, same bytes out.
   */
  readonly evaluate: Effect.Effect<{ readonly plan: Uint8Array; readonly bundle: Uint8Array }, PlanInvalid>
  /**
   * Re-evaluate the bundle under the same frozen services, check the digest, find `step`, decode
   * `input`, provide StepServices, run, encode the Exit. Runs as a child process inside the job's
   * root filesystem with the runner's own JS runtime, so the image needs no Node.
   */
  readonly runProgram: (o: { readonly bundle: string; readonly expect: PlanDigest; readonly step: NodeId; readonly input: Schema.Json }) =>
    Effect.Effect<Schema.Json, PlanDrift | StepFailed>
}
export class StepFailed extends Schema.TaggedError<StepFailed>()("StepFailed", {
  tag: Schema.String, message: Schema.String, data: Schema.optionalKey(Schema.Json), exitCode: Schema.optionalKey(Schema.Int),
}) {}

// ════════════════════════════════════════════════════════════════════════════
// 4. POLICY: operator code over plan data.
// ════════════════════════════════════════════════════════════════════════════

/** Where the DEFINITION came from. Not who pressed the button. */
export type Provenance = "protected" | "member" | "fork"

export interface AdmissionRequest {
  readonly repository: string
  readonly pipeline: string
  readonly provenance: Provenance
  /** Where the CODE a job checks out came from. Secrets need this AND `provenance` to be allowed. */
  readonly code: { readonly provenance: Provenance; readonly ref: string; readonly sha: string }
  readonly actor: { readonly kind: "github" | "access" | "webhook" | "schedule"; readonly id: string }
  readonly event: typeof PlanTrigger.Type["_tag"]
  readonly job: PlanJob
}
/** Everything a job may do. The executor can only do what is in here; nothing consults the plan again. */
export const Grant = Schema.Struct({
  environments: Schema.Array(Schema.String),
  secrets: Schema.Array(PlanSecret),
  secretFallback: Schema.Literals(["reject", "env"]),
  network: PlanNetwork,
  cacheRead: Schema.Array(Schema.String), // scopes, ordered
  cacheWrite: Schema.Option(Schema.String),
  github: Schema.Record(Schema.String, Schema.Literals(["read", "write"])),
  privileged: Schema.Boolean,
  start: Schema.Literals(["automatic", "needs-approval"]),
  maxMillis: Schema.Int,
})
export type Grant = typeof Grant.Type
export class Denied extends Schema.TaggedError<Denied>()("Denied", { reason: Schema.String }) {}
export interface Policy {
  readonly grant: (request: AdmissionRequest) => Effect.Effect<Grant, Denied>
  /** Which commit's plan governs a pull request. Default: head for member, base for fork. */
  readonly definition?: (p: Provenance, pipeline: string) => "head" | "base"
}
export const Policy: { readonly safe: Policy; make(grant: Policy["grant"], o?: Pick<Policy, "definition">): Policy; readonly Denied: typeof Denied } = { } as never

// ════════════════════════════════════════════════════════════════════════════
// 5. RUN: the state machine. Pure. `@ci/server/run`.
// ════════════════════════════════════════════════════════════════════════════

/** Instance of a job: `key` is "" unless it came from a matrix. */
export const InstanceKey = Schema.Struct({ job: NodeId, key: Schema.String })
export type InstanceKey = typeof InstanceKey.Type

export const AttemptState = Schema.Union([
  Schema.TaggedStruct("Intended", {}), // recorded before any provider call
  Schema.TaggedStruct("Launched", { sandbox: Schema.Json }), // provider's id
  Schema.TaggedStruct("Claimed", { at: Schema.Int, leaseUntil: Schema.Int }), // user code may have run from here on
  Schema.TaggedStruct("Reported", { at: Schema.Int }),
  Schema.TaggedStruct("Lost", { reason: Schema.String, afterClaim: Schema.Boolean }),
])
export const InstanceState = Schema.Union([
  Schema.TaggedStruct("Blocked", {}),
  Schema.TaggedStruct("AwaitingApproval", { since: Schema.Int, environment: Schema.optionalKey(Schema.String) }),
  Schema.TaggedStruct("AwaitingLock", { lock: Schema.String }),
  Schema.TaggedStruct("Attempting", { attempt: AttemptId, number: Schema.Int, state: AttemptState }),
  Schema.TaggedStruct("Unknown", { attempt: AttemptId, since: Schema.Int, lateReport: Schema.optionalKey(Schema.Json) }),
  Schema.TaggedStruct("Finished", { status: Schema.Literals(["success", "failure", "cancelled", "skipped"]), attempt: Schema.optionalKey(AttemptId), outputs: Schema.Record(Schema.String, Schema.Json) }),
])

export const RunState = Schema.Struct({
  id: RunId,
  plan: PlanDigest,
  phase: Schema.Literals(["planning", "rejected", "active", "waiting-for-person", "done"]),
  grants: Schema.Record(Schema.String, Grant), // by job id; fixed at admission
  images: Schema.Record(Schema.String, Schema.String), // ref -> digest, pinned once per run
  instances: Schema.Array(Schema.Struct({ key: InstanceKey, state: InstanceState })),
  seq: Schema.Int, // last applied event; makes `step` idempotent
})
export type RunState = typeof RunState.Type

export type RunEvent =
  | { readonly _tag: "Planned"; readonly digest: PlanDigest; readonly grants: Readonly<Record<string, Grant>> }
  | { readonly _tag: "PlanFailed"; readonly error: PlanInvalid | Denied }
  | { readonly _tag: "Approved"; readonly instance: InstanceKey; readonly by: string; readonly plan: PlanDigest }
  | { readonly _tag: "LockGranted"; readonly instance: InstanceKey }
  | { readonly _tag: "Launched"; readonly attempt: AttemptId; readonly sandbox: Schema.Json }
  | { readonly _tag: "LaunchFailed"; readonly attempt: AttemptId; readonly error: LaunchError }
  | { readonly _tag: "Claimed"; readonly attempt: AttemptId; readonly leaseUntil: number }
  | { readonly _tag: "Reported"; readonly attempt: AttemptId; readonly report: JobReport }
  | { readonly _tag: "LeaseExpired"; readonly attempt: AttemptId; readonly liveness: Liveness }
  | { readonly _tag: "CancelRequested"; readonly by: string; readonly instance?: InstanceKey }
  | { readonly _tag: "Resolved"; readonly instance: InstanceKey; readonly as: "success" | "failure"; readonly by: string }

/** Intentions. Written to the outbox in the same SQLite transaction as the state; each is idempotent by key. */
export type Command =
  | { readonly _tag: "Evaluate"; readonly tree: string }
  | { readonly _tag: "AcquireLock" | "ReleaseLock"; readonly lock: string; readonly holder: string }
  | { readonly _tag: "Launch"; readonly attempt: AttemptId; readonly instance: InstanceKey }
  | { readonly _tag: "Cancel"; readonly attempt: AttemptId }
  | { readonly _tag: "Destroy"; readonly attempt: AttemptId }
  | { readonly _tag: "WakeAt"; readonly at: number }
  | { readonly _tag: "Publish"; readonly view: RunView } // GitHub checks + deployment; projection, last-writer-wins by seq

export interface RunView { readonly seq: number; readonly run: RunId }
export interface JobReport { readonly status: "success" | "failure" | "cancelled" | "timed-out"; readonly outputs: Readonly<Record<string, Schema.Json>>; readonly failure?: { readonly step: NodeId; readonly tag: string; readonly message: string } }

/**
 * The whole scheduler: readiness, conditions, matrix expansion, retries, lost/unknown, cancellation.
 * Pure and total, so every row of the crash table in rationale.md is a table test on this function.
 * Events for an attempt that is not current are ignored (or kept as `lateReport` evidence).
 */
export const step = (_plan: Plan, _state: RunState, _event: RunEvent, _now: number): { readonly state: RunState; readonly commands: ReadonlyArray<Command> } =>
  todo("step")

export type Evaluated = { readonly _tag: "Value"; readonly value: Schema.Json } | { readonly _tag: "Absent"; readonly because: string }
export const evaluate = (_node: ExprNode, _env: { readonly state: RunState; readonly element?: Schema.Json; readonly files: FilesOracle }): Evaluated => todo("evaluate")
/** Facts about the commit the control plane got from git before stepping; no I/O inside `evaluate`. */
export interface FilesOracle { readonly hash: (globs: ReadonlyArray<string>) => string; readonly changed: (globs: ReadonlyArray<string>) => boolean }

// ════════════════════════════════════════════════════════════════════════════
// 6. SANDBOX SEAM. Four calls. No exec, files, ports or output: the runner inside owns the job.
// ════════════════════════════════════════════════════════════════════════════

export type Liveness = "running" | "stopped" | "absent"
export interface Capabilities {
  /** "linux" runs the runner and any OCI image. "wasm" (Rivet agentOS) runs JS steps on `Image.host` only. */
  readonly kernel: "linux" | "wasm"
  readonly arch: ReadonlyArray<"amd64" | "arm64">
  readonly chroot: boolean // root + mount namespace: OCI images and services as root filesystems
  readonly egress: "deny" | "hosts" | "open-only" // strongest rule the platform enforces
  readonly injection: boolean // can set headers on outgoing HTTPS outside the sandbox
  readonly snapshot: boolean
  readonly maxMillis: number
  readonly maxMachine: PlanJob["machine"]
  readonly nestedContainers: boolean
}
export interface LaunchSpec {
  readonly attempt: AttemptId // idempotency key and label; launching twice yields at most one claim
  readonly machine: PlanJob["machine"]
  readonly from: Option.Option<SnapshotRef>
  readonly egress: typeof PlanNetwork.Type // control-plane host is always allowed
  readonly injections: ReadonlyArray<{ readonly host: string; readonly header: string; readonly value: Effect.Effect<Redacted.Redacted<string>, SecretUnavailable> }>
  readonly deadlineMillis: number // enforced by the platform as well
  /** Only these two reach the sandbox's environment. Everything else arrives by `claim`. */
  readonly boot: { readonly url: string; readonly claimToken: Redacted.Redacted<string> }
}
export interface SnapshotRef { readonly platform: string; readonly value: Schema.Json; readonly expiresAt: number }
export class LaunchError extends Schema.TaggedError<LaunchError>()("LaunchError", {
  kind: Schema.Literals(["capacity", "rate-limited", "rejected", "ambiguous", "snapshot-gone"]), message: Schema.String,
}) {}
export class PlatformError extends Schema.TaggedError<PlatformError>()("PlatformError", { message: Schema.String }) {}

export interface SandboxPlatform {
  readonly name: string
  readonly capabilities: Capabilities
  readonly launch: (spec: LaunchSpec) => Effect.Effect<Schema.Json, LaunchError>
  /** Also re-arms whatever the platform forgets (Cloudflare: inactivity timeout, interception). Called every 30 s. */
  readonly touch: (sandbox: Schema.Json) => Effect.Effect<Liveness, PlatformError>
  /** Idempotent by attempt, so it also covers a launch whose reply was lost. */
  readonly destroy: (attempt: AttemptId) => Effect.Effect<void, PlatformError>
  /** Everything this install started. The sweeper destroys what no live attempt owns. */
  readonly list: Stream.Stream<{ readonly attempt: AttemptId; readonly startedAt: number }, PlatformError>
  readonly snapshot?: (sandbox: Schema.Json) => Effect.Effect<SnapshotRef, PlatformError>
}
/** A pool is built in the Worker's init, so it can bind containers, tokens and DO classes. */
export type Pool<R = never> = Effect.Effect<SandboxPlatform, never, R>

// ════════════════════════════════════════════════════════════════════════════
// 7. RUNNER PROTOCOL: sandbox dials out. Two calls.
// ════════════════════════════════════════════════════════════════════════════

/** First caller with the attempt's claim token wins and may repeat with its nonce (lost reply); others get `AlreadyClaimed` and exit. */
export const ClaimReply = Schema.Struct({
  leaseToken: Schema.String, leaseMillis: Schema.Int,
  plan: PlanDigest, bundle: BundleDigest, job: PlanJob, element: Schema.optionalKey(Schema.Json),
  values: Schema.Record(Schema.String, Schema.Json), // every Expr the job's steps mention, already evaluated
  env: Schema.Record(Schema.String, Schema.String), // includes Secret.env values; never in a process argv or the launch env
  redact: Schema.Array(Schema.String),
})
export const SyncRequest = Schema.Struct({
  seq: Schema.Int, // first event not yet acknowledged; resend is harmless
  events: Schema.Array(Schema.Union([
    Schema.TaggedStruct("Log", { step: NodeId, fd: Schema.Literals(["stdout", "stderr"]), offset: Schema.Int, data: Schema.String }),
    Schema.TaggedStruct("StepStarted", { step: NodeId, at: Schema.Int }),
    Schema.TaggedStruct("StepEnded", { step: NodeId, at: Schema.Int, outcome: Schema.Json }),
    Schema.TaggedStruct("Annotation", { level: Schema.String, file: Schema.String, line: Schema.Int, message: Schema.String }),
    Schema.TaggedStruct("Summary", { markdown: Schema.String }),
    Schema.TaggedStruct("JobEnded", { report: Schema.Json }),
  ])),
  presign: Schema.Array(Schema.Struct({ kind: Schema.Literals(["cache", "artifact", "workspace"]), name: Schema.String, sha256: Schema.String, bytes: Schema.Int })),
})
export const SyncReply = Schema.Struct({ acked: Schema.Int, leaseMillis: Schema.Int, uploads: Schema.Record(Schema.String, Schema.String), cancel: Schema.Boolean })

/**
 * One per attempt, in its own Durable Object: claim, lease, log, live tail. The Run object only ever
 * hears Claimed / Reported / LeaseExpired, so log volume cannot slow scheduling.
 */
export interface Attempt {
  readonly claim: (token: string, nonce: string) => Effect.Effect<typeof ClaimReply.Type, AlreadyClaimed>
  readonly sync: (lease: string, request: typeof SyncRequest.Type) => Effect.Effect<typeof SyncReply.Type, LeaseLost>
  readonly tail: (from: number) => Stream.Stream<{ readonly offset: number; readonly data: string }>
}
export class AlreadyClaimed extends Schema.TaggedError<AlreadyClaimed>()("AlreadyClaimed", {}) {}
export class LeaseLost extends Schema.TaggedError<LeaseLost>()("LeaseLost", {}) {}

// ════════════════════════════════════════════════════════════════════════════
// 8. SERVER: what an adopter mounts.
// ════════════════════════════════════════════════════════════════════════════

export interface GitHubApp { readonly appId: string }
export const GitHubApp: { fromSecretsStore(store: unknown, o: { readonly appId: string }): GitHubApp } = { } as never

/**
 * Mount in a Cloudflare Worker's init. Declares four DO classes on that Worker (RepoHub, Run, Attempt,
 * Vault) and returns its `fetch`: /github, /hooks/*, /claim, /sync, /git/*, /oci/*, /import.
 */
export const ControlPlane: {
  make<R = never>(o: {
    readonly github: GitHubApp
    readonly repositories: ReadonlyArray<string>
    readonly pools: { readonly default: Pool<R> } & Readonly<Record<string, Pool<R>>>
    readonly policy: Policy
    readonly limits?: { readonly concurrentJobs?: number; readonly logBytesPerJob?: number; readonly artifactDays?: number }
  }): Effect.Effect<{ readonly fetch: unknown }, never, R>
} = { } as never

/** What the console and CLI call. Reads are projections; every write is one RunEvent or a Vault change. */
export interface Operator {
  readonly dispatch: (o: { readonly repository: string; readonly pipeline: string; readonly ref: string; readonly inputs: Schema.Json; readonly key: string }) => Effect.Effect<RunId, Denied | PlanInvalid>
  readonly act: (run: RunId, action:
    | { readonly _tag: "Approve"; readonly instance: InstanceKey }
    | { readonly _tag: "Cancel"; readonly instance?: InstanceKey }
    | { readonly _tag: "Rerun"; readonly only: "failed" | "all" | InstanceKey } // a new run linked to this one
    | { readonly _tag: "Resolve"; readonly instance: InstanceKey; readonly as: "success" | "failure" },
  ) => Effect.Effect<RunId, Denied>
  readonly run: (run: RunId) => Effect.Effect<{ readonly state: RunState; readonly plan: Plan }>
  readonly logs: (attempt: AttemptId, from: number) => Stream.Stream<string>
}

/** Per environment, one DO. Sealed values in, `Redacted` out, only against a live attempt's grant. */
export interface Vault {
  readonly publicKey: Effect.Effect<string>
  readonly put: (name: string, sealed: string, by: string) => Effect.Effect<void>
  readonly open: (name: string, attempt: AttemptId, grant: Grant) => Effect.Effect<Redacted.Redacted<string>, SecretUnavailable>
  readonly names: Effect.Effect<ReadonlyArray<{ readonly name: string; readonly updatedAt: number }>>
}
