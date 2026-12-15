import * as Context from "effect/Context"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import type * as FileSystem from "effect/FileSystem"
import type * as HttpClient from "effect/http/HttpClient"
import * as Option from "effect/Option"
import type * as Path from "effect/Path"
import type * as Process from "effect/process"
import type * as Redacted from "effect/Redacted"
import type * as Scope from "effect/Scope"
import { PlanInvalid } from "@cf-ci/plan"
import type { BundleDigest, ExprNode, NodeId, Plan, PlanJob, PlanStep, PlanTrigger } from "@cf-ci/plan"

type PlanJobType = typeof PlanJob.Type
type PlanStepType = typeof PlanStep.Type
type PlanTriggerType = typeof PlanTrigger.Type
type PlanPipelineType = typeof import("@cf-ci/plan").PlanPipeline.Type

/**
 * Authoring API: pipelines describe. They are inert until `describe` runs
 * them. `describe` and `decodePlan` agree on every derived field (`needs`
 * especially): the round-trip test proves it.
 *
 * Deviations from `docs/design/reference/sketch.ts`, all load-bearing for real
 * implementation:
 * - `ExprType` is a real module-local symbol (the sketch's `declare const`
 *   has no runtime value, but the `ExprOf` Proxy must compare keys at run
 *   time). Types are unchanged.
 * - `JobScope` also carries the current job id, a deterministic step-name
 *   allocator, the parallel-group allocator, and the program registry. `PipelineScope` also carries the
 *   pipeline name and the program registry. Both are still provided only by
 *   `describe` and the in-sandbox program host.
 * - `Step.run` input values and `ArtifactGet.from` are included in `needs`
 *   derivation like every other Expr.
 * - `Artifact.upload(..., { when: "always" })` is encoded as
 *   `Literal "always"` (a truthy string) rather than `Literal true`. The
 *   runner must treat a truthy non-boolean `when` as "run even after a
 *   failure" and `Literal true` as the success-path default. There is no
 *   other bit in the frozen plan schema to carry this.
 * - `Expr.failed` is `Event "failed"`: the reducer must set `event.failed`
 *   to true when any dependency finished unsuccessfully before evaluating a
 *   job `when`. Absent (field missing) reads as false.
 * - `JobOptions.environment` on a non-`Once` job fails `describe` with
 *   `PlanInvalid`: plan v1 has no field for it (only `Once` carries an
 *   environment). This needs a plan change; failing loudly beats dropping it.
 */

// ════════════════════════════════════════════════════════════════════════════
// Expressions
// ════════════════════════════════════════════════════════════════════════════

const ExprType: unique symbol = Symbol("@cf-ci/pipeline/Expr")

/** A value that exists at run time. At plan time it is a description, so it has no JS operators. */
export interface Expr<out A> {
  readonly [ExprType]: () => A
  readonly node: ExprNode
}
/** Structs get typed property access that builds `Get` nodes (a Proxy, as Alchemy's Output does). */
export type ExprOf<A> = [A] extends [string | number | boolean | null | ReadonlyArray<unknown>] ? Expr<A>
  : Expr<A> & { readonly [K in keyof A]: ExprOf<A[K]> }
/** A plain value is accepted wherever an expression is. */
export type In<A> = A | Expr<A>
export type ValueOf<I> = I extends Expr<infer A> ? A : I

export type JobStatus = "success" | "failure" | "cancelled" | "skipped" | "unknown"
type Text = string | number | Expr<string> | Expr<number> | Expr<boolean> | Expr<JobStatus>

const phantom: () => never = () => {
  throw new Error("Expr is a description and cannot be called")
}

const makeExpr = <A>(node: ExprNode): Expr<A> => ({ [ExprType]: phantom, node })

const isExpr = (value: unknown): value is Expr<never> => {
  if (typeof value !== "object" || value === null) return false
  const node = (value as { readonly node?: unknown }).node
  if (typeof node !== "object" || node === null) return false
  return typeof (value as Record<symbol, unknown>)[ExprType] === "function"
}

const toNode = (value: unknown): ExprNode => (isExpr(value) ? value.node : { _tag: "Literal", value: value as Schema.Json })

const trueNode: ExprNode = { _tag: "Literal", value: true }

/** Property access builds `Get` nodes. `node` and the brand read through; `then` is absent so Exprs never look like promises. */
const toExprOf = <A>(node: ExprNode): ExprOf<A> => {
  const target = { node }
  return new Proxy(target, {
    get(t, prop) {
      if (prop === "node") return t.node
      if (prop === ExprType) return phantom
      if (typeof prop !== "string") return undefined
      if (prop === "then") return undefined
      return toExprOf({ _tag: "Get", of: t.node, key: prop })
    },
    has(t, prop) {
      return prop === "node" || prop === ExprType || prop in t
    },
  }) as never
}

const opNode = (op: typeof import("@cf-ci/plan").ExprOp.Type, args: ReadonlyArray<ExprNode>): ExprNode => ({
  _tag: "Op",
  op,
  args: [...args],
})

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
  filesChanged(globs: ReadonlyArray<string>, o?: { readonly except?: ReadonlyArray<string> }): Expr<boolean>
  startsWith(a: In<string>, prefix: string): Expr<boolean>
  has<A>(list: Expr<ReadonlyArray<A>>, value: In<NoInfer<A>>): Expr<boolean>
} = {
  // Not a bare `Literal true`: that is how an absent `when` is written, and it means "all needs succeeded".
  always: makeExpr({ _tag: "Op", op: "or", args: [trueNode] }),
  failed: makeExpr({ _tag: "Event", field: "failed" }),
  text: (parts, ...values) => {
    const args: Array<ExprNode> = []
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i] as string
      if (part !== "") args.push({ _tag: "Literal", value: part })
      if (i < values.length) args.push(toNode(values[i]))
    }
    return makeExpr(opNode("concat", args))
  },
  eq: (a, b) => makeExpr(opNode("eq", [toNode(a), toNode(b)])),
  gt: (a, b) => makeExpr(opNode("gt", [toNode(a), toNode(b)])),
  and: (...all) => makeExpr(opNode("and", all.map(toNode))),
  or: (...any) => makeExpr(opNode("or", any.map(toNode))),
  not: (a) => makeExpr(opNode("not", [toNode(a)])),
  in: (a, values) => makeExpr(opNode("in", [a.node, { _tag: "Literal", value: values as Schema.Json }])),
  length: (a) => makeExpr(opNode("length", [a.node])),
  orElse: (a, fallback) => makeExpr(opNode("orElse", [a.node, toNode(fallback)])),
  filesHash: (...globs) => makeExpr({ _tag: "FilesHash", globs: [...globs] }),
  filesChanged: (globs, o) => makeExpr({ _tag: "FilesChanged", globs: [...globs], except: [...(o?.except ?? [])] }),
  startsWith: (a, prefix) => makeExpr(opNode("startsWith", [toNode(a), { _tag: "Literal", value: prefix }])),
  has: (list, value) => makeExpr(opNode("in", [toNode(value), list.node])),
}

// ════════════════════════════════════════════════════════════════════════════
// Services and shared types
// ════════════════════════════════════════════════════════════════════════════

/** Where jobs register. Provided only by the evaluator and the in-sandbox program host. */
export class PipelineScope extends Context.Service<PipelineScope, {
  readonly add: (job: PlanJobType) => Effect.Effect<void>
  readonly pipeline: string
  readonly programs: Map<string, ProgramRecord>
}>()("@ci/PipelineScope") {}
/** Where steps register. A step used outside a job is a type error. */
export class JobScope extends Context.Service<JobScope, {
  readonly add: (step: PlanStepType) => Effect.Effect<void>
  readonly name: (hint: string) => string
  readonly job: NodeId
  readonly programs: Map<string, ProgramRecord>
  /** Fresh-group allocation for `Step.parallel`: one group per call, unique within the job. */
  readonly groups: { next: number; depth: number; current: number | undefined }
}>()("@ci/JobScope") {}
/** Reads files named by `Repository.make({ reads })`. Other files are not on the evaluator's disk. */
export class PlanFiles extends Context.Service<PlanFiles, {
  readonly readText: (path: string) => Effect.Effect<string, PlanInvalid>
}>()("@ci/PlanFiles") {}

/** What a step body may use: the sandbox it runs in, as ordinary Effect services. */
export interface JobContextService {
  readonly repository: string
  readonly sha: string
  readonly attempt: number
  readonly deploymentId: Option.Option<number>
  readonly secret: (name: string) => Effect.Effect<Redacted.Redacted<string>, SecretUnavailable>
  readonly oidcToken: (audience: string) => Effect.Effect<string, OidcUnavailable>
  readonly annotate: (a: {
    readonly level: "notice" | "warning" | "failure"
    readonly file: string
    readonly line: number
    readonly message: string
  }) => Effect.Effect<void>
  readonly summary: (markdown: string) => Effect.Effect<void>
}
export class JobContext extends Context.Service<JobContext, JobContextService>()("@ci/JobContext") {}
export class SecretUnavailable extends Schema.TaggedError<SecretUnavailable>()("SecretUnavailable", { name: Schema.String }) {}
export class OidcUnavailable extends Schema.TaggedError<OidcUnavailable>()("OidcUnavailable", { reason: Schema.String }) {
  override get message(): string {
    return this.reason
  }
}

export type StepServices =
  | JobContext
  | FileSystem.FileSystem
  | Path.Path
  | Process.ChildProcessSpawner.ChildProcessSpawner
  | HttpClient.HttpClient
  | Scope.Scope

/**
 * What a Job.compute body may use. No disk, no processes: a body that needs them does not compile, because
 * its requirements are not a subset of this. That is the whole rule for what may run in an isolate.
 */
export type ComputeServices = JobContext | HttpClient.HttpClient | Scope.Scope

type Steps<A = void> = Effect.Effect<A, PlanInvalid, JobScope | PlanFiles>
interface StepOptions {
  readonly name?: string
  readonly when?: Expr<boolean>
  readonly cwd?: string
}

/**
 * A registered step program: everything the program host needs beyond the plan. The kind is what the host may
 * provide: a `run` gets the sandbox's services, a `compute` only `ComputeServices` (no disk, no processes).
 */
export type ProgramRecord =
  | {
    readonly kind: "run"
    readonly execute: (input: { readonly [key: string]: unknown }) => Effect.Effect<unknown, unknown, StepServices>
    readonly successSchema: Schema.Constraint
    readonly errorSchema: Schema.Constraint
  }
  | {
    readonly kind: "compute"
    readonly execute: (input: { readonly [key: string]: unknown }) => Effect.Effect<unknown, unknown, ComputeServices>
    readonly successSchema: Schema.Constraint
    readonly errorSchema: Schema.Constraint
  }

const sanitizeLocal = (hint: string): string => {
  const cleaned = hint.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48)
  return cleaned.length === 0 ? "step" : cleaned
}

const shHint = (script: TemplateStringsArray): string => {
  const words = (script[0] ?? "").split(/[^A-Za-z0-9]+/).filter((w) => w.length > 0).slice(0, 3)
  return words.length === 0 ? "run" : words.join("-").slice(0, 32)
}

const buildScript = (parts: TemplateStringsArray, count: number): string => {
  let out = parts[0] ?? ""
  for (let i = 0; i < count; i++) out += `$${i + 1}${parts[i + 1] ?? ""}`
  return out
}

const whenNode = (when: Expr<boolean> | undefined): ExprNode => (when === undefined ? trueNode : when.node)

export const Step: {
  /** Literals are the script; every interpolation becomes a quoted positional argument. */
  sh(script: TemplateStringsArray, ...args: ReadonlyArray<Text>): Steps
  exec(argv: ReadonlyArray<Text>, options?: StepOptions): Steps
  summary(markdown: In<string>): Steps
  /**
   * Steps that run at once on the same machine. Each keeps its own step id, log and outcome;
   * `when` is judged at the group's start, and outputs of a step in the group are usable only
   * after the group. No nesting.
   */
  parallel(...steps: ReadonlyArray<Steps<unknown>>): Steps<void>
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
} = {
  sh: (script, ...args) =>
    Effect.gen(function* () {
      const scope = yield* JobScope
      const id = `${scope.job}/${scope.name(shHint(script))}` as NodeId
      yield* scope.add({ _tag: "Shell", id, script: buildScript(script, args.length), args: args.map(toNode), when: trueNode })
    }),
  exec: (argv, options) =>
    Effect.gen(function* () {
      const scope = yield* JobScope
      const hint = options?.name ?? (typeof argv[0] === "string" ? argv[0] : "exec")
      const id = `${scope.job}/${scope.name(hint)}` as NodeId
      yield* scope.add({
        _tag: "Exec",
        id,
        argv: argv.map(toNode),
        when: whenNode(options?.when),
        ...(options?.cwd !== undefined ? { cwd: options.cwd } : {}),
      })
    }),
  summary: (markdown) =>
    Effect.gen(function* () {
      const scope = yield* JobScope
      const id = `${scope.job}/${scope.name("summary")}` as NodeId
      yield* scope.add({ _tag: "Summary", id, markdown: toNode(markdown), when: trueNode })
    }),
  parallel: (...steps) =>
    Effect.gen(function* () {
      const scope = yield* JobScope
      if (scope.groups.depth > 0) {
        return yield* Effect.fail(
          new PlanInvalid({ problems: [{ file: "plan", line: 0, message: "Step.parallel cannot be nested" }] }),
        )
      }
      const group = scope.groups.next
      scope.groups.next = group + 1
      scope.groups.depth += 1
      const previous = scope.groups.current
      scope.groups.current = group
      try {
        for (const child of steps) {
          yield* child
        }
      } finally {
        scope.groups.depth -= 1
        scope.groups.current = previous
      }
    }),
  run: <const I extends Record<string, unknown>, S extends Schema.Constraint = typeof Schema.Void, E extends Schema.Constraint = typeof Schema.Never>(
    name: string,
    options: {
      readonly input?: I
      readonly success?: S
      readonly error?: E
      readonly when?: Expr<boolean>
      readonly execute: (input: { readonly [K in keyof I]: ValueOf<I[K]> }) => Effect.Effect<S["Type"], E["Type"], StepServices>
    },
  ): Steps<ExprOf<S["Type"]>> =>
    Effect.gen(function* () {
      const scope = yield* JobScope
      const id = `${scope.job}/${scope.name(name)}` as NodeId
      const input: Record<string, ExprNode> = {}
      for (const key of Object.keys(options.input ?? {})) {
        input[key] = toNode((options.input as Record<string, unknown>)[key])
      }
      const success = yield* jsonSchemaOf(options.success ?? Schema.Void, `step "${name}" success schema`)
      yield* scope.add({ _tag: "Program", id, input, success, when: whenNode(options.when) })
      const execute = (input: { readonly [key: string]: unknown }): Effect.Effect<unknown, unknown, StepServices> =>
        options.execute(input as { readonly [K in keyof I]: ValueOf<I[K]> })
      scope.programs.set(id, {
        kind: "run",
        execute,
        successSchema: options.success ?? Schema.Void,
        errorSchema: options.error ?? Schema.Never,
      })
      return toExprOf<S["Type"]>({ _tag: "Output", step: id })
    }),
}

declare const ArtifactType: unique symbol
export type ArtifactRef = Expr<{ readonly [ArtifactType]: true; readonly name: string }>
export const Artifact: {
  upload(name: string, o: { readonly path: In<string>; readonly when?: "success" | "always"; readonly report?: "junit" | "sarif" }): Steps<ArtifactRef>
  download(ref: ArtifactRef, o: { readonly to: string }): Steps
} = {
  upload: (name, o) =>
    Effect.gen(function* () {
      const scope = yield* JobScope
      const id = `${scope.job}/${scope.name(`artifact-${name}`)}` as NodeId
      yield* scope.add({
        _tag: "ArtifactPut",
        id,
        name,
        path: toNode(o.path),
        when: o.when === "always" ? { _tag: "Literal", value: "always" } : trueNode,
        ...(o.report !== undefined ? { report: o.report } : {}),
      })
      return toExprOf({ _tag: "Output", step: id }) as ArtifactRef
    }),
  download: (ref, o) =>
    Effect.gen(function* () {
      const scope = yield* JobScope
      const id = `${scope.job}/${scope.name("artifact-get")}` as NodeId
      yield* scope.add({ _tag: "ArtifactGet", id, from: ref.node, to: o.to, when: trueNode })
    }),
}

export interface CacheSpec {
  readonly name: string
  readonly key: Expr<string>
  readonly restore: ReadonlyArray<string>
  readonly paths: ReadonlyArray<string>
}
export const Cache = {
  make: (name: string, o: Omit<CacheSpec, "name">): CacheSpec => ({ name, key: o.key, restore: [...o.restore], paths: [...o.paths] }),
}

export interface DiskSpec {
  readonly name: string
  readonly path: string
}
export const Disk = {
  make: (name: string, o: { readonly path: string }): DiskSpec => ({ name, path: o.path }),
}

export type ImageSpec = PlanJobType["image"]
export const Image: {
  readonly host: ImageSpec
  oci(ref: string, o?: { readonly registrySecret?: string }): ImageSpec
} = {
  host: { _tag: "Host" },
  oci: (ref, o) => ({ _tag: "Oci", ref, ...(o?.registrySecret !== undefined ? { registrySecret: o.registrySecret } : {}) }),
}

export type ServiceSpec = PlanJobType["services"][number]
export const Service: {
  tcp(port: number): { readonly port: number }
  oci(
    name: string,
    o: { readonly image: string; readonly env?: Record<string, string>; readonly command?: ReadonlyArray<string>; readonly ready?: { readonly port: number } },
  ): ServiceSpec
} = {
  tcp: (port) => ({ port }),
  oci: (name, o) => ({
    name,
    ref: o.image,
    env: { ...(o.env ?? {}) },
    command: [...(o.command ?? [])],
    ...(o.ready !== undefined ? { readyPort: o.ready.port } : {}),
    readyMillis: 30_000,
  }),
}

export type SecretSpec = typeof import("@cf-ci/plan").PlanSecret.Type
export const Secret: {
  bearer(name: string, o: { readonly hosts: ReadonlyArray<string> }): SecretSpec
  header(name: string, o: { readonly hosts: ReadonlyArray<string>; readonly header: string; readonly prefix?: string }): SecretSpec
  env(name: string): SecretSpec
} = {
  bearer: (name, o) => ({ _tag: "Injected", name, hosts: [...o.hosts], header: "Authorization", prefix: "Bearer " }),
  header: (name, o) => ({ _tag: "Injected", name, hosts: [...o.hosts], header: o.header, prefix: o.prefix ?? "" }),
  env: (name) => ({ _tag: "Env", name, as: name }),
}

export type NetworkSpec = typeof import("@cf-ci/plan").PlanNetwork.Type
export const Network: {
  readonly none: NetworkSpec
  readonly open: NetworkSpec
  readonly registries: NetworkSpec
  hosts(...h: ReadonlyArray<string>): NetworkSpec
} = {
  none: { _tag: "None" },
  open: { _tag: "Open" },
  registries: { _tag: "Hosts", hosts: ["registry.npmjs.org"] },
  hosts: (...h) => ({ _tag: "Hosts", hosts: [...h] }),
}

/** A claim on another job's files. Opaque: snapshot or tarball is the control plane's choice. */
export interface Workspace {
  readonly job: NodeId
}

interface AnyJobRef {
  readonly id: NodeId
  readonly status: Expr<JobStatus>
}
export interface JobRef<out Out> extends AnyJobRef {
  readonly out: Out
  readonly workspace: Workspace
}
export interface MatrixRef<out Out> extends AnyJobRef {
  readonly all: { readonly [K in keyof Out]: Expr<ReadonlyArray<ValueOf<Out[K]>>> }
}

export interface BaseSpec {
  readonly name: string
  readonly key: In<string>
  readonly steps: Steps<unknown>
}
export const Base = {
  make: (name: string, o: { readonly key: In<string>; readonly steps: Steps<unknown> }): BaseSpec => ({ name, key: o.key, steps: o.steps }),
}

interface JobBase {
  readonly image?: ImageSpec
  readonly pool?: string
  readonly machine?: Partial<PlanJobType["machine"]>
  readonly needs?: ReadonlyArray<AnyJobRef>
  readonly when?: Expr<boolean>
  readonly from?: Workspace
  /** `ref` is the CODE that runs. It is judged separately from where the definition came from. */
  readonly checkout?: false | { readonly depth?: number; readonly ref?: In<string> }
  readonly services?: ReadonlyArray<ServiceSpec>
  readonly caches?: ReadonlyArray<CacheSpec>
  readonly disks?: ReadonlyArray<DiskSpec>
  /** JUnit report globs the runner reads after the job to time the suite. */
  readonly junit?: ReadonlyArray<string>
  readonly secrets?: Readonly<Record<string, SecretSpec>>
  readonly env?: Readonly<Record<string, In<string>>>
  readonly network?: NetworkSpec
  readonly github?: PlanJobType["github"]
  readonly privileged?: boolean
  readonly nestedContainers?: boolean
  readonly continueOnError?: boolean
  /**
   * Steps keep fsync. By default they skip it: the machine's disk is thrown away after the job, and skipping it made
   * 2,000 SQLite commits 9x faster. Set this when a step tests what survives a crash.
   */
  readonly durableWrites?: boolean
  readonly workspaceInMemory?: boolean
  readonly tmpInMemory?: boolean
  readonly previewPort?: number
  /** Publish a commit status for this job's final state under `context`. */
  readonly commitStatus?: {
    readonly context: string
    readonly successDescription?: string
    readonly failureDescription?: string
  }
  readonly timeout?: Duration.Input
  readonly remoteCache?: ReadonlyArray<"turbo">
  readonly cache?: "read-write" | "read" | "write" | "none"
}
export interface JobOptions extends JobBase {
  /** Grants this environment's secrets and gates, without making a GitHub deployment. */
  readonly environment?: string
  readonly reuse?: Expr<string>
  readonly base?: BaseSpec
  readonly holdOnFailure?: Duration.Input
  readonly retry?: {
    readonly times: number
    readonly on?: ReadonlyArray<"infrastructure" | "failure" | (string & {})>
    readonly backoff?: Duration.Input
  }
}
/** No `retry`, and a lock is required: run-once is a constructor, not a flag. */
export interface OnceOptions extends JobBase {
  readonly lock: In<string>
  readonly environment?: string
  readonly requires?: ReadonlyArray<string>
  readonly url?: In<string>
  readonly retry?: never
  readonly reuse?: never
  readonly base?: never
}
export interface MatrixOptions<A> extends Omit<JobOptions, "retry"> {
  readonly retry?: JobOptions["retry"]
  readonly over: Expr<ReadonlyArray<A>>
  readonly key: (element: ExprOf<A>) => Expr<string>
  /** Upper bound. More elements fail the job: the plan's worst case is reviewable. */
  readonly max: number
  /** How many run at once. Default: all of them. */
  readonly concurrency?: number
  readonly failFast?: boolean
}
/** A matrix over file shards, without writing `over`/`key` by hand. `max` defaults to `shards`: never more shards than asked for. */
export interface SplitOptions extends Omit<MatrixOptions<{ readonly index: number; readonly files: ReadonlyArray<string> }>, "over" | "key" | "max"> {
  /** Upper bound. Default: `shards`. More shards fail the job: the plan's worst case is reviewable. */
  readonly max?: number
  /** How many shards to split into, 1..256. */
  readonly shards: number
  /** Test files to shard, as commit paths. */
  readonly files: ReadonlyArray<string>
  /** JUnit report globs, read after the job to time the suite. */
  readonly junit: ReadonlyArray<string>
  /**
   * Every shard asks for the next batch of files until the queue is empty, instead of running a fixed slice: a
   * machine that starts late or runs fast takes the work a slow one has not reached. Batches hold about 15 s of
   * tests (longest first), so the tail is short. The job's steps run once per batch, so setup belongs in `base`.
   */
  readonly dynamic?: boolean
}
type Jobs<A> = Effect.Effect<A, PlanInvalid, PipelineScope | PlanFiles>

// ════════════════════════════════════════════════════════════════════════════
// Job assembly
// ════════════════════════════════════════════════════════════════════════════

const jobOfStep = (stepId: string): string => stepId.split("/").slice(0, -1).join("/")

const referencedJobs = (exprs: ReadonlyArray<ExprNode>, self: string): Set<string> => {
  const found = new Set<string>()
  const stack: Array<ExprNode> = [...exprs]
  while (stack.length > 0) {
    const node = stack.pop() as ExprNode
    switch (node._tag) {
      case "Output": {
        const job = jobOfStep(node.step)
        if (job !== self) found.add(job)
        break
      }
      case "Status":
        if (node.job !== self) found.add(node.job)
        break
      case "Get":
        stack.push(node.of)
        break
      case "Op":
        stack.push(...node.args)
        break
      default:
        break
    }
  }
  return found
}

const stepExprsOf = (step: PlanStepType): Array<ExprNode> => {
  const exprs: Array<ExprNode> = [step.when]
  switch (step._tag) {
    case "Exec":
      exprs.push(...step.argv)
      break
    case "Shell":
      exprs.push(...step.args)
      break
    case "Program":
      exprs.push(...Object.values(step.input))
      break
    case "ArtifactPut":
      exprs.push(step.path)
      break
    case "ArtifactGet":
      exprs.push(step.from)
      break
    case "Summary":
      exprs.push(step.markdown)
      break
  }
  return exprs
}

/**
 * The user's call site: the innermost frame that is neither this package, nor a dependency (`node_modules/`, which
 * includes Effect's runtime that runs the user's generator), nor the in-bundle host (`cf-ci-entry.ts`). Inside a bundle
 * the runner maps frames to `ci/…` names, so the file is tree-relative and the same in every directory.
 */
const captureSource = (): { readonly file: string; readonly line: number } => {
  const stack = new Error().stack?.split("\n").slice(1) ?? []
  for (const line of stack) {
    const trimmed = line.trim()
    const match = /\((.*):(\d+):(\d+)\)$/.exec(trimmed) ?? /at (.*):(\d+):(\d+)$/.exec(trimmed)
    if (match === null) continue
    let file = match[1] as string
    if (file.startsWith("file://")) file = file.slice("file://".length)
    if (file.includes("packages/pipeline/src") || file.includes("@cf-ci/pipeline")) continue
    if (file.includes("node_modules/") || file.startsWith("node:") || file === "cf-ci-entry.ts" || file.endsWith("/cf-ci-entry.ts")) continue
    const lineNumber = Number.parseInt(match[2] as string, 10)
    if (!Number.isSafeInteger(lineNumber)) continue
    return { file, line: lineNumber }
  }
  return { file: "unknown", line: 0 }
}

const millisOf = (input: Duration.Input, what: string): Effect.Effect<number, PlanInvalid> =>
  Effect.try({
    try: () => {
      const ms = Duration.toMillis(input)
      if (!Number.isFinite(ms) || ms < 0) throw new Error(`${what} must be a non-negative duration`)
      return Math.floor(ms)
    },
    catch: (cause) => new PlanInvalid({ problems: [{ file: "plan", line: 0, message: String(cause).slice(0, 300) }] }),
  })

const jsonSchemaOf = (schema: Schema.Constraint, what: string): Effect.Effect<Schema.JsonObject, PlanInvalid> =>
  Effect.try({
    try: (): Schema.JsonObject => {
      const doc = Schema.toJsonSchemaDocument(schema) as unknown as {
        readonly schema: unknown
        readonly definitions: Record<string, unknown>
      }
      if (typeof doc.schema !== "object" || doc.schema === null || Array.isArray(doc.schema)) {
        throw new Error(`${what} did not produce a JSON object schema`)
      }
      const merged: Record<string, Schema.Json> = { ...(doc.schema as Record<string, Schema.Json>) }
      if (Object.keys(doc.definitions).length > 0) {
        merged["definitions"] = doc.definitions as Schema.Json
      }
      return merged as Schema.JsonObject
    },
    catch: () => new PlanInvalid({ problems: [{ file: "plan", line: 0, message: `${what} is not representable as JSON Schema` }] }),
  })

const restartableOf = (retry: JobOptions["retry"], backoffMillis: number): PlanJobType["effect"] => {
  if (retry === undefined) {
    return { _tag: "Restartable", infrastructureRetries: 2, failureRetries: 0, retryTags: [], backoffMillis }
  }
  const on = new Set(retry.on ?? [])
  const tags = [...on].filter((t) => t !== "infrastructure" && t !== "failure")
  return {
    _tag: "Restartable",
    infrastructureRetries: on.size === 0 || on.has("infrastructure") ? Math.max(2, retry.times) : 0,
    failureRetries: on.size === 0 || on.has("failure") || tags.length > 0 ? retry.times : 0,
    retryTags: tags,
    backoffMillis,
  }
}

const DISK_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/

const isDiskPath = (path: string): boolean => {
  if (!path.startsWith("/") || path === "/" || path.endsWith("/")) return false
  return path.split("/").slice(1).every((part) => part !== "" && part !== "." && part !== "..")
}

/**
 * Two jobs must never write each other's folder, and a job must never write
 * its own folder twice: names are unique, and no path is equal to, inside,
 * or above another's.
 */
const checkDisks = (
  jobId: string,
  disks: ReadonlyArray<DiskSpec> | undefined,
  source: { readonly file: string; readonly line: number },
): Effect.Effect<void, PlanInvalid> => {
  const list = disks ?? []
  const problems: Array<string> = []
  const seen = new Set<string>()
  for (const disk of list) {
    if (!DISK_NAME.test(disk.name)) {
      problems.push(`job "${jobId}" disk name "${disk.name}" must match [a-z0-9-], up to 63 characters`)
    } else if (seen.has(disk.name)) {
      problems.push(`job "${jobId}" has duplicate disk "${disk.name}"`)
    } else {
      seen.add(disk.name)
    }
    if (!isDiskPath(disk.path)) {
      problems.push(`job "${jobId}" disk "${disk.name}" path "${disk.path}" must be absolute and normalized (no "..", no trailing "/", not "/")`)
    }
  }
  for (const [i, first] of list.entries()) {
    for (const second of list.slice(i + 1)) {
      if (first.path === second.path || second.path.startsWith(`${first.path}/`) || first.path.startsWith(`${second.path}/`)) {
        problems.push(`job "${jobId}" disks "${first.name}" and "${second.name}" overlap at "${first.path}" and "${second.path}"`)
      }
    }
  }
  if (problems.length === 0) return Effect.void
  return Effect.fail(new PlanInvalid({ problems: problems.map((message) => ({ ...source, message })) }))
}

interface AssembledParts {
  readonly jobId: NodeId
  readonly when: ExprNode
  readonly image: ImageSpec
  readonly pool: string
  readonly machine: PlanJobType["machine"]
  readonly needs: ReadonlyArray<AnyJobRef>
  readonly from: Workspace | undefined
  readonly checkout: PlanJobType["checkout"]
  readonly services: Array<PlanJobType["services"][number]>
  readonly caches: Array<PlanJobType["caches"][number]>
  readonly disks: Array<PlanJobType["disks"][number]>
  readonly junit: Array<string>
  readonly secrets: Array<SecretSpec>
  readonly env: Record<string, ExprNode>
  readonly reuse: Expr<string> | undefined
  readonly baseName: string | undefined
  readonly baseKey: ExprNode | undefined
  readonly baseSteps: Array<PlanStepType>
  readonly remoteCache: Array<"turbo">
  readonly cache: "read-write" | "read" | "write" | "none"
  readonly network: NetworkSpec
  readonly github: PlanJobType["github"]
  readonly privileged: boolean
  readonly nestedContainers: boolean
  readonly continueOnError: boolean
  readonly durableWrites: boolean
  readonly workspaceInMemory: boolean
  readonly tmpInMemory: boolean | undefined
  readonly previewPort: number | undefined
  readonly commitStatus: PlanJobType["commitStatus"]
  readonly timeoutMillis: number
  readonly steps: Array<PlanStepType>
  readonly matrix: PlanJobType["matrix"]
  readonly lock: ExprNode | undefined
  readonly environment: string | undefined
  readonly requires: Array<string>
  readonly url: ExprNode | undefined
}

const collectParts = (
  jobId: NodeId,
  base: JobBase,
  opts: {
    readonly when?: Expr<boolean> | undefined
    readonly reuse?: Expr<string> | undefined
    readonly base?: BaseSpec | undefined
    readonly baseSteps: Array<PlanStepType>
    readonly steps: Array<PlanStepType>
    readonly matrix?: { readonly over: ExprNode; readonly key: ExprNode } | undefined
    readonly lock?: In<string> | undefined
    readonly environment?: string | undefined
    readonly requires?: ReadonlyArray<string> | undefined
    readonly url?: In<string> | undefined
  },
  timeoutMillis: number,
): { readonly parts: AssembledParts; readonly needs: Array<NodeId> } => {
  const reuse = opts.reuse
  const baseKey = opts.base === undefined ? undefined : toNode(opts.base.key)
  const env: Record<string, ExprNode> = {}
  for (const key of Object.keys(base.env ?? {})) {
    env[key] = toNode((base.env as Record<string, In<string>>)[key])
  }
  const exprs: Array<ExprNode> = [whenNode(opts.when)]
  if (opts.matrix !== undefined) exprs.push(opts.matrix.over, opts.matrix.key)
  if (base.checkout !== undefined && base.checkout !== false && base.checkout.ref !== undefined) {
    exprs.push(toNode(base.checkout.ref))
  }
  if (opts.lock !== undefined) exprs.push(toNode(opts.lock))
  if (opts.url !== undefined) exprs.push(toNode(opts.url))
  for (const cache of base.caches ?? []) exprs.push(cache.key.node)
  exprs.push(...Object.values(env))
  if (reuse !== undefined) exprs.push(reuse.node)
  if (baseKey !== undefined) exprs.push(baseKey)
  for (const step of opts.baseSteps) exprs.push(...stepExprsOf(step))
  for (const step of opts.steps) exprs.push(...stepExprsOf(step))

  const needs = new Set<string>()
  for (const need of base.needs ?? []) needs.add(need.id)
  if (base.from !== undefined) needs.add(base.from.job)
  for (const job of referencedJobs(exprs, jobId)) needs.add(job)
  needs.delete(jobId)

  const machineBase = base.machine ?? {}
  return {
    parts: {
      jobId,
      when: whenNode(opts.when),
      image: base.image ?? Image.host,
      pool: base.pool ?? "default",
      machine: {
        cpu: machineBase.cpu ?? 2,
        memoryMiB: machineBase.memoryMiB ?? 4096,
        diskMiB: machineBase.diskMiB ?? 10240,
        ...(machineBase.gpu !== undefined ? { gpu: machineBase.gpu } : {}),
      },
      needs: base.needs ?? [],
      from: base.from,
      checkout: base.checkout === false
        ? { _tag: "None" }
        : {
          _tag: "Commit",
          depth: base.checkout?.depth ?? 1,
          ...(base.checkout?.ref !== undefined ? { ref: toNode(base.checkout.ref) } : {}),
        },
      services: (base.services ?? []).map((s) => ({ ...s, env: { ...s.env }, command: [...s.command] })),
      caches: (base.caches ?? []).map((c) => ({ name: c.name, key: c.key.node, restore: [...c.restore], paths: [...c.paths] })),
      disks: (base.disks ?? []).map((d) => ({ name: d.name, path: d.path })),
      junit: [...(base.junit ?? [])],
      secrets: Object.values(base.secrets ?? {}),
      env,
      reuse,
      baseName: opts.base?.name,
      baseKey,
      baseSteps: opts.baseSteps,
      remoteCache: [...(base.remoteCache ?? [])],
      cache: base.cache ?? "read-write",
      network: base.network ?? Network.none,
      github: { ...(base.github ?? {}) },
      privileged: base.privileged ?? false,
      nestedContainers: base.nestedContainers ?? false,
      continueOnError: base.continueOnError ?? false,
      durableWrites: base.durableWrites ?? false,
      workspaceInMemory: base.workspaceInMemory ?? false,
      tmpInMemory: base.tmpInMemory,
      previewPort: base.previewPort,
      commitStatus: base.commitStatus,
      timeoutMillis,
      steps: opts.steps,
      matrix: opts.matrix === undefined
        ? undefined
        : { over: opts.matrix.over, key: opts.matrix.key, max: 0, concurrency: 1, failFast: true },
      lock: opts.lock === undefined ? undefined : toNode(opts.lock),
      environment: opts.environment,
      requires: [...(opts.requires ?? [])],
      url: opts.url === undefined ? undefined : toNode(opts.url),
    },
    needs: [...needs].sort() as Array<NodeId>,
  }
}

const makeJobScope = (
  jobId: NodeId,
  used: Set<string>,
  programs: Map<string, ProgramRecord>,
  steps: Array<PlanStepType>,
  prefix: string,
  groups: { next: number; depth: number; current: number | undefined },
) => {
  const service = {
    job: jobId,
    programs,
    groups,
    name: (hint: string): string => {
      const base = sanitizeLocal(`${prefix}${hint}`)
      let candidate = base
      let n = 2
      while (used.has(candidate)) {
        candidate = `${base}-${n}`
        n += 1
      }
      used.add(candidate)
      return candidate
    },
    add: (step: PlanStepType): Effect.Effect<void> => Effect.sync(() => {
      // Every step added while a `Step.parallel` runs joins that group.
      steps.push(groups.current === undefined ? step : { ...step, group: groups.current })
    }),
  }
  return service
}

const runStepsWith = <A>(
  steps: Steps<A>,
  jobId: NodeId,
  used: Set<string>,
  programs: Map<string, ProgramRecord>,
  prefix: string,
  into: Array<PlanStepType>,
  groups: { next: number; depth: number; current: number | undefined },
): Effect.Effect<A, PlanInvalid, PlanFiles> =>
  Effect.gen(function* () {
    const files = yield* PlanFiles
    return yield* steps.pipe(
      Effect.provideService(JobScope, makeJobScope(jobId, used, programs, into, prefix, groups)),
      Effect.provideService(PlanFiles, files),
    )
  })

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
      readonly github?: PlanJobType["github"]
      readonly timeout?: Duration.Input
      readonly execute: (input: { readonly [K in keyof I]: ValueOf<I[K]> }) => Effect.Effect<S["Type"], E["Type"], ComputeServices>
    },
  ): Jobs<JobRef<ExprOf<S["Type"]>>>
  /** Only for dynamic lists. For a static list use `Effect.forEach` over `Job.make`. */
  matrix<A, Out = void>(name: string, options: MatrixOptions<A>, steps: (element: ExprOf<A>) => Steps<Out>): Jobs<MatrixRef<Out>>
  /**
   * Sharded tests: a matrix over `Split(FilesList(files), shards, jobId)`, one shard per job, keyed by
   * shard index. `shard.files` is the shard's files joined by single spaces, for a shell. The `junit`
   * reports are read after the job (pass or fail) to time the files for the next run. With `dynamic`,
   * shards take the files in batches from one queue until it is empty.
   */
  split<Out = void>(
    name: string,
    options: SplitOptions,
    steps: (shard: { readonly index: ExprOf<number>; readonly files: ExprOf<string> }) => Steps<Out>,
  ): Jobs<MatrixRef<Out>>
} = {
  make: <Out = void>(name: string, options: JobOptions, steps: Steps<Out>): Jobs<JobRef<Out>> => {
    const source = captureSource()
    return Effect.gen(function* () {
      const scope = yield* PipelineScope
      if (options.environment !== undefined) {
        return yield* Effect.fail(
          new PlanInvalid({
            problems: [{
              file: "plan",
              line: 0,
              message: `job "${name}" sets environment on a sandbox job: plan v1 has no field for it`,
            }],
          }),
        )
      }
      const jobId = `${scope.pipeline}/${name}` as NodeId
      const used = new Set<string>()
      const groups = { next: 1, depth: 0, current: undefined as number | undefined }
      const timeoutMillis = yield* millisOf(options.timeout ?? "10 minutes", `job "${jobId}" timeout`)
      const backoffMillis = yield* millisOf(options.retry?.backoff ?? "30 seconds", `job "${jobId}" backoff`)
      const holdOnFailureMillis = options.holdOnFailure === undefined
        ? undefined
        : yield* millisOf(options.holdOnFailure, `job "${jobId}" holdOnFailure`)
      yield* checkDisks(jobId, options.disks, source)
      const baseSteps: Array<PlanStepType> = []
      if (options.base !== undefined) {
        yield* runStepsWith(options.base.steps, jobId, used, scope.programs, "base-", baseSteps, groups)
      }
      const mainSteps: Array<PlanStepType> = []
      const out = yield* runStepsWith(steps, jobId, used, scope.programs, "", mainSteps, groups)
      const { parts, needs } = collectParts(jobId, options, {
        when: options.when,
        reuse: options.reuse,
        base: options.base,
        baseSteps,
        steps: mainSteps,
      }, timeoutMillis)
      const job: PlanJobType = {
        id: jobId,
        effect: restartableOf(options.retry, backoffMillis),
        needs,
        when: parts.when,
        ...(baseSteps.length > 0 || parts.baseKey !== undefined
          ? {
            base: {
              name: parts.baseName as string,
              key: parts.baseKey as ExprNode,
              steps: baseSteps,
            },
          }
          : {}),
        ...(parts.reuse !== undefined ? { reuse: { key: parts.reuse.node } } : {}),
        remoteCache: parts.remoteCache,
        cache: parts.cache,
        host: "sandbox",
        nestedContainers: parts.nestedContainers,
        pool: parts.pool,
        image: parts.image,
        machine: parts.machine,
        ...(parts.from !== undefined ? { from: parts.from.job } : {}),
        checkout: parts.checkout,
        services: parts.services,
        caches: parts.caches,
        disks: parts.disks,
        junit: parts.junit,
        secrets: parts.secrets,
        env: parts.env,
        network: parts.network,
        github: parts.github,
        privileged: parts.privileged,
        continueOnError: parts.continueOnError,
        // Only when set, so a plan without it keeps its digest.
        ...(parts.durableWrites ? { durableWrites: true } : {}),
        ...(parts.workspaceInMemory ? { workspaceInMemory: true } : {}),
        ...(parts.tmpInMemory !== undefined ? { tmpInMemory: parts.tmpInMemory } : {}),
        ...(holdOnFailureMillis !== undefined ? { holdOnFailureMillis } : {}),
        ...(parts.previewPort !== undefined ? { previewPort: parts.previewPort } : {}),
        ...(parts.commitStatus !== undefined ? { commitStatus: parts.commitStatus } : {}),
        timeoutMillis: parts.timeoutMillis,
        steps: mainSteps,
        source,
      }
      yield* scope.add(job)
      return { id: jobId, status: makeExpr<JobStatus>({ _tag: "Status", job: jobId }), out, workspace: { job: jobId } }
    })
  },
  once: <Out = void>(name: string, options: OnceOptions, steps: Steps<Out>): Jobs<JobRef<Out>> => {
    const source = captureSource()
    return Effect.gen(function* () {
      const scope = yield* PipelineScope
      const jobId = `${scope.pipeline}/${name}` as NodeId
      const used = new Set<string>()
      const groups = { next: 1, depth: 0, current: undefined as number | undefined }
      const timeoutMillis = yield* millisOf(options.timeout ?? "10 minutes", `job "${jobId}" timeout`)
      yield* checkDisks(jobId, options.disks, source)
      const mainSteps: Array<PlanStepType> = []
      const out = yield* runStepsWith(steps, jobId, used, scope.programs, "", mainSteps, groups)
      const { parts, needs } = collectParts(jobId, options, {
        when: options.when,
        steps: mainSteps,
        baseSteps: [],
        lock: options.lock,
        environment: options.environment,
        requires: options.requires,
        url: options.url,
      }, timeoutMillis)
      const job: PlanJobType = {
        id: jobId,
        effect: {
          _tag: "Once",
          lock: parts.lock as ExprNode,
          ...(parts.environment !== undefined ? { environment: parts.environment } : {}),
          requires: parts.requires,
          ...(parts.url !== undefined ? { url: parts.url } : {}),
        },
        needs,
        when: parts.when,
        remoteCache: parts.remoteCache,
        cache: parts.cache,
        host: "sandbox",
        nestedContainers: parts.nestedContainers,
        pool: parts.pool,
        image: parts.image,
        machine: parts.machine,
        ...(parts.from !== undefined ? { from: parts.from.job } : {}),
        checkout: parts.checkout,
        services: parts.services,
        caches: parts.caches,
        disks: parts.disks,
        junit: parts.junit,
        secrets: parts.secrets,
        env: parts.env,
        network: parts.network,
        github: parts.github,
        privileged: parts.privileged,
        continueOnError: parts.continueOnError,
        // Only when set, so a plan without it keeps its digest.
        ...(parts.durableWrites ? { durableWrites: true } : {}),
        ...(parts.workspaceInMemory ? { workspaceInMemory: true } : {}),
        ...(parts.tmpInMemory !== undefined ? { tmpInMemory: parts.tmpInMemory } : {}),
        ...(parts.previewPort !== undefined ? { previewPort: parts.previewPort } : {}),
        ...(parts.commitStatus !== undefined ? { commitStatus: parts.commitStatus } : {}),
        timeoutMillis: parts.timeoutMillis,
        steps: mainSteps,
        source,
      }
      yield* scope.add(job)
      return { id: jobId, status: makeExpr<JobStatus>({ _tag: "Status", job: jobId }), out, workspace: { job: jobId } }
    })
  },
  compute: <const I extends Record<string, unknown>, S extends Schema.Constraint = typeof Schema.Void, E extends Schema.Constraint = typeof Schema.Never>(
    name: string,
    options: {
      readonly input?: I
      readonly success?: S
      readonly error?: E
      readonly needs?: ReadonlyArray<AnyJobRef>
      readonly when?: Expr<boolean>
      readonly network?: NetworkSpec
      readonly github?: PlanJobType["github"]
      readonly commitStatus?: JobOptions["commitStatus"]
      readonly timeout?: Duration.Input
      readonly execute: (input: { readonly [K in keyof I]: ValueOf<I[K]> }) => Effect.Effect<S["Type"], E["Type"], ComputeServices>
    },
  ): Jobs<JobRef<ExprOf<S["Type"]>>> => {
    const source = captureSource()
    return Effect.gen(function* () {
      const scope = yield* PipelineScope
      const jobId = `${scope.pipeline}/${name}` as NodeId
      const timeoutMillis = yield* millisOf(options.timeout ?? "1 minute", `job "${jobId}" timeout`)
      const stepId = `${jobId}/main` as NodeId
      const input: Record<string, ExprNode> = {}
      for (const key of Object.keys(options.input ?? {})) {
        input[key] = toNode((options.input as Record<string, unknown>)[key])
      }
      const success = yield* jsonSchemaOf(options.success ?? Schema.Void, `job "${jobId}" success schema`)
      const inputRefs = referencedJobs(Object.values(input), jobId)
      const whenRefs = options.when === undefined ? new Set<string>() : referencedJobs([options.when.node], jobId)
      const needs = new Set<string>()
      for (const need of options.needs ?? []) needs.add(need.id)
      for (const ref of [...inputRefs, ...whenRefs]) needs.add(ref)
      needs.delete(jobId)
      const job: PlanJobType = {
        id: jobId,
        effect: { _tag: "Restartable", infrastructureRetries: 2, failureRetries: 0, retryTags: [], backoffMillis: 0 },
        needs: [...needs].sort() as Array<NodeId>,
        when: whenNode(options.when),
        host: "isolate",
        nestedContainers: false,
        pool: "default",
        image: Image.host,
        machine: { cpu: 0.5, memoryMiB: 256, diskMiB: 0 },
        checkout: { _tag: "None" },
        services: [],
        remoteCache: [],
        cache: "none",
        caches: [],
        disks: [],
        junit: [],
        secrets: [],
        env: {},
        network: options.network ?? Network.none,
        github: { ...(options.github ?? {}) },
        privileged: false,
        continueOnError: false,
        ...(options.commitStatus !== undefined ? { commitStatus: options.commitStatus } : {}),
        timeoutMillis,
        steps: [{ _tag: "Program", id: stepId, input, success, when: trueNode }],
        source,
      }
      yield* scope.add(job)
      const execute = (
        input: { readonly [key: string]: unknown },
      ): Effect.Effect<unknown, unknown, ComputeServices> =>
        options.execute(input as { readonly [K in keyof I]: ValueOf<I[K]> })
      scope.programs.set(stepId, {
        kind: "compute",
        execute,
        successSchema: options.success ?? Schema.Void,
        errorSchema: options.error ?? Schema.Never,
      })
      return {
        id: jobId,
        status: makeExpr<JobStatus>({ _tag: "Status", job: jobId }),
        out: toExprOf<S["Type"]>({ _tag: "Output", step: stepId }),
        workspace: { job: jobId },
      }
    })
  },
  matrix: <A, Out = void>(
    name: string,
    options: MatrixOptions<A>,
    steps: (element: ExprOf<A>) => Steps<Out>,
  ): Jobs<MatrixRef<Out>> => {
    const source = captureSource()
    return Effect.gen(function* () {
      const scope = yield* PipelineScope
      const jobId = `${scope.pipeline}/${name}` as NodeId
      const used = new Set<string>()
      const groups = { next: 1, depth: 0, current: undefined as number | undefined }
      const timeoutMillis = yield* millisOf(options.timeout ?? "10 minutes", `job "${jobId}" timeout`)
      const backoffMillis = yield* millisOf(options.retry?.backoff ?? "30 seconds", `job "${jobId}" backoff`)
      const holdOnFailureMillis = options.holdOnFailure === undefined
        ? undefined
        : yield* millisOf(options.holdOnFailure, `job "${jobId}" holdOnFailure`)
      yield* checkDisks(jobId, options.disks, source)
      const element = toExprOf<A>({ _tag: "Element" })
      const keyNode = options.key(element).node
      if (!containsElement(keyNode)) {
        return yield* Effect.fail(
          new PlanInvalid({ problems: [{ ...source, message: `job "${jobId}" matrix key must reference the matrix element` }] }),
        )
      }
      const overRefs = referencedJobs([options.over.node], jobId)
      for (const ref of overRefs) {
        if (ref === jobId) {
          return yield* Effect.fail(
            new PlanInvalid({ problems: [{ ...source, message: `job "${jobId}" matrix over references its own job` }] }),
          )
        }
      }
      const baseSteps: Array<PlanStepType> = []
      if (options.base !== undefined) {
        yield* runStepsWith(options.base.steps, jobId, used, scope.programs, "base-", baseSteps, groups)
      }
      const mainSteps: Array<PlanStepType> = []
      const out = yield* runStepsWith(steps(element), jobId, used, scope.programs, "", mainSteps, groups)
      const { parts, needs } = collectParts(jobId, options, {
        when: options.when,
        reuse: options.reuse,
        base: options.base,
        baseSteps,
        steps: mainSteps,
        matrix: { over: options.over.node, key: keyNode },
      }, timeoutMillis)
      const job: PlanJobType = {
        id: jobId,
        effect: restartableOf(options.retry, backoffMillis),
        needs,
        when: parts.when,
        matrix: {
          over: options.over.node,
          key: keyNode,
          max: options.max,
          concurrency: options.concurrency ?? options.max,
          failFast: options.failFast ?? true,
        },
        ...(baseSteps.length > 0 || parts.baseKey !== undefined
          ? { base: { name: parts.baseName as string, key: parts.baseKey as ExprNode, steps: baseSteps } }
          : {}),
        ...(parts.reuse !== undefined ? { reuse: { key: parts.reuse.node } } : {}),
        remoteCache: parts.remoteCache,
        cache: parts.cache,
        host: "sandbox",
        nestedContainers: parts.nestedContainers,
        pool: parts.pool,
        image: parts.image,
        machine: parts.machine,
        ...(parts.from !== undefined ? { from: parts.from.job } : {}),
        checkout: parts.checkout,
        services: parts.services,
        caches: parts.caches,
        disks: parts.disks,
        junit: parts.junit,
        secrets: parts.secrets,
        env: parts.env,
        network: parts.network,
        github: parts.github,
        privileged: parts.privileged,
        continueOnError: parts.continueOnError,
        // Only when set, so a plan without it keeps its digest.
        ...(parts.durableWrites ? { durableWrites: true } : {}),
        ...(parts.workspaceInMemory ? { workspaceInMemory: true } : {}),
        ...(parts.tmpInMemory !== undefined ? { tmpInMemory: parts.tmpInMemory } : {}),
        ...(holdOnFailureMillis !== undefined ? { holdOnFailureMillis } : {}),
        ...(parts.previewPort !== undefined ? { previewPort: parts.previewPort } : {}),
        ...(parts.commitStatus !== undefined ? { commitStatus: parts.commitStatus } : {}),
        timeoutMillis: parts.timeoutMillis,
        steps: mainSteps,
        source,
      }
      yield* scope.add(job)
      const all = {} as MatrixRef<Out>["all"]
      const editable = all as unknown as Record<string, Expr<ReadonlyArray<unknown>>>
      const outRecord = out as unknown as Record<string, unknown> | null | undefined
      if (typeof outRecord === "object" && outRecord !== null) {
        for (const key of Object.keys(outRecord)) {
          const v = outRecord[key]
          editable[key] = makeExpr(opNode("collect", [isExpr(v) ? v.node : { _tag: "Literal", value: v as Schema.Json }]))
        }
      }
      return { id: jobId, status: makeExpr<JobStatus>({ _tag: "Status", job: jobId }), all }
    })
  },
  split: <Out = void>(
    name: string,
    options: SplitOptions,
    steps: (shard: { readonly index: ExprOf<number>; readonly files: ExprOf<string> }) => Steps<Out>,
  ): Jobs<MatrixRef<Out>> => {
    const source = captureSource()
    return Effect.gen(function* () {
      const scope = yield* PipelineScope
      const jobId = `${scope.pipeline}/${name}` as NodeId
      if (!Number.isInteger(options.shards) || options.shards < 1 || options.shards > 256) {
        return yield* Effect.fail(
          new PlanInvalid({ problems: [{ ...source, message: `job "${jobId}" split shards ${options.shards} is outside 1..256` }] }),
        )
      }
      const over: ExprNode = {
        _tag: "Split",
        files: { _tag: "FilesList", globs: [...options.files] },
        shards: options.shards,
        suite: jobId,
        ...(options.dynamic === true ? { dynamic: true } : {}),
      }
      const element = toExprOf<{ readonly index: number; readonly files: ReadonlyArray<string> }>({ _tag: "Element" })
      // The shard index is a number; the key is its text. The files join with single spaces, for a shell.
      const keyNode = Expr.text`${element.index}`.node
      const shard = {
        index: element.index,
        files: makeExpr<string>(opNode("join", [element.files.node, { _tag: "Literal", value: " " }])),
      }
      const matrixOptions: MatrixOptions<{ readonly index: number; readonly files: ReadonlyArray<string> }> = {
        ...options,
        over: makeExpr<ReadonlyArray<{ readonly index: number; readonly files: ReadonlyArray<string> }>>(over),
        key: () => makeExpr<string>(keyNode),
        max: options.max ?? options.shards,
        // A queue is drained by whoever is free: one failing batch must not cancel the shards still reporting the rest.
        ...(options.dynamic === true && options.failFast === undefined ? { failFast: false } : {}),
      }
      return yield* Job.matrix(name, matrixOptions, () => steps(shard))
    })
  },
}

const containsElement = (root: ExprNode): boolean => {
  const stack: Array<ExprNode> = [root]
  while (stack.length > 0) {
    const node = stack.pop() as ExprNode
    if (node._tag === "Element") return true
    if (node._tag === "Get") stack.push(node.of)
    else if (node._tag === "Op") stack.push(...node.args)
  }
  return false
}

// ════════════════════════════════════════════════════════════════════════════
// Events, triggers, pipelines, repositories
// ════════════════════════════════════════════════════════════════════════════

export interface Event {
  readonly kind: Expr<"pull_request" | "push" | "schedule" | "manual" | "deployment" | "webhook" | "pipeline" | "merge_group">
  readonly sha: Expr<string>
  readonly baseSha: Expr<string>
  readonly ref: Expr<string>
  readonly actor: Expr<string>
  /** `Absent` unless the event is a pull request, so a condition over it is false elsewhere. */
  readonly pullRequest: {
    readonly number: Expr<number>
    readonly title: Expr<string>
    readonly draft: Expr<boolean>
    readonly labels: Expr<ReadonlyArray<string>>
  }
  /** `Absent` unless a GitHub Deployment fired the run. Its record is used; no second one is created. */
  readonly deployment: { readonly id: Expr<number>; readonly environment: Expr<string> }
}

const makeEvent = (): Event => ({
  kind: makeExpr({ _tag: "Event", field: "kind" }),
  sha: makeExpr({ _tag: "Event", field: "sha" }),
  baseSha: makeExpr({ _tag: "Event", field: "baseSha" }),
  ref: makeExpr({ _tag: "Event", field: "ref" }),
  actor: makeExpr({ _tag: "Event", field: "actor" }),
  pullRequest: {
    number: makeExpr({ _tag: "Event", field: "pullRequest.number" }),
    title: makeExpr({ _tag: "Event", field: "pullRequest.title" }),
    draft: makeExpr({ _tag: "Event", field: "pullRequest.draft" }),
    labels: makeExpr({ _tag: "Event", field: "pullRequest.labels" }),
  },
  deployment: {
    id: makeExpr({ _tag: "Event", field: "deployment.id" }),
    environment: makeExpr({ _tag: "Event", field: "deployment.environment" }),
  },
})

export const Trigger: {
  pullRequest(o?: { readonly branches?: ReadonlyArray<string>; readonly paths?: ReadonlyArray<string>; readonly types?: ReadonlyArray<string>; readonly drafts?: boolean }): PlanTriggerType
  push(o?: { readonly branches?: ReadonlyArray<string>; readonly tags?: ReadonlyArray<string>; readonly paths?: ReadonlyArray<string> }): PlanTriggerType
  schedule(cron: string, o?: { readonly timeZone?: string }): PlanTriggerType
  manual(): PlanTriggerType
  deployment(o: { readonly environments: ReadonlyArray<string> }): PlanTriggerType
  webhook(name: string, o: { readonly body: Schema.Constraint }): PlanTriggerType
  pipeline(p: Pipeline, o?: { readonly conclusions?: ReadonlyArray<string> }): PlanTriggerType
  mergeGroup(o?: { readonly branches?: ReadonlyArray<string> }): PlanTriggerType
} = {
  pullRequest: (o) => ({
    _tag: "PullRequest",
    branches: [...(o?.branches ?? [])],
    paths: [...(o?.paths ?? [])],
    types: [...(o?.types ?? [])],
    // Absent in the plan means true, so only an explicit choice is written.
    ...(o?.drafts === undefined ? {} : { drafts: o.drafts }),
  }),
  push: (o) => ({
    _tag: "Push",
    branches: [...(o?.branches ?? [])],
    tags: [...(o?.tags ?? [])],
    paths: [...(o?.paths ?? [])],
  }),
  schedule: (cron, o) => ({ _tag: "Schedule", cron, timeZone: o?.timeZone ?? "UTC" }),
  manual: () => ({ _tag: "Manual" }),
  deployment: (o) => ({ _tag: "Deployment", environments: [...o.environments] }),
  webhook: (name) => ({ _tag: "Webhook", name }),
  pipeline: (p, o) => ({ _tag: "Pipeline", name: p.name, conclusions: [...(o?.conclusions ?? [])] }),
  mergeGroup: (o) => ({ _tag: "MergeGroup", branches: [...(o?.branches ?? [])] }),
}

type InputExprs<F extends Schema.Struct.Fields> = { readonly [K in keyof F]: Expr<F[K]["Type"]> }
export interface Pipeline {
  readonly name: string
  readonly options: PipelineOptions & { readonly inputs?: Schema.Struct.Fields }
  readonly body: (
    context: { readonly event: Event; readonly inputs: Record<string, Expr<Schema.Json>> },
  ) => Effect.Effect<unknown, PlanInvalid, PipelineScope | PlanFiles>
}
interface PipelineOptions {
  readonly on: ReadonlyArray<PlanTriggerType>
  readonly checks?: "pipeline" | "job"
  readonly statusContext?: string
  readonly statusDescriptions?: {
    readonly pending?: string
    readonly success?: string
    readonly failure?: string
  }
  readonly whenNothingRuns?: "fail" | "pass"
  readonly concurrency?: {
    readonly group: (e: Event) => Expr<string>
    readonly whenBusy: "queue" | "replace-queued" | "cancel-running"
  }
}
type PipelineBody<Context> = (context: Context) => Effect.Effect<unknown, PlanInvalid, PipelineScope | PlanFiles>

interface PipelineFactory {
  make(
    name: string,
    options: PipelineOptions & { readonly inputs?: never },
    body: PipelineBody<{ readonly event: Event }>,
  ): Pipeline
  make<const F extends Schema.Struct.Fields>(
    name: string,
    options: PipelineOptions & { readonly inputs: F },
    body: PipelineBody<{ readonly event: Event; readonly inputs: InputExprs<F> }>,
  ): Pipeline
}

const makePipeline = (
  name: string,
  options: PipelineOptions & { readonly inputs?: Schema.Struct.Fields },
  body: (
    context: { readonly event: Event; readonly inputs: Record<string, Expr<Schema.Json>> },
  ) => Effect.Effect<unknown, PlanInvalid, PipelineScope | PlanFiles>,
): Pipeline => ({ name, options, body })

/**
 * One body argument on purpose: with two, `Effect.fn` over a one-parameter generator infers `any`.
 * Two overloads on purpose: an inferred empty `inputs` collapses to `never` through `Effect.fn`.
 */
export const Pipeline: PipelineFactory = { make: makePipeline as PipelineFactory["make"] }

export interface Repository {
  readonly pipelines: ReadonlyArray<Pipeline>
  readonly reads: ReadonlyArray<string>
}

export const Repository = {
  make: (o: { readonly pipelines: ReadonlyArray<Pipeline>; readonly reads?: ReadonlyArray<string> }): Repository => ({
    pipelines: [...o.pipelines],
    reads: [...(o.reads ?? [])],
  }),
}

// ════════════════════════════════════════════════════════════════════════════
// describe
// ════════════════════════════════════════════════════════════════════════════

/** JSON Schema does not record a decoding default, and the control plane cannot run one: it is computed here, once. */
const withDefaults = (schema: Schema.JsonObject, fields: Schema.Struct.Fields): Schema.JsonObject => {
  const properties = { ...(schema["properties"] as Record<string, Schema.JsonObject> | undefined) }
  for (const [name, field] of Object.entries(fields)) {
    const one = Schema.Struct({ [name]: field }) as unknown as Schema.Codec<Record<string, unknown>, unknown>
    const decoded = Schema.decodeUnknownOption(one)({})
    if (Option.isNone(decoded) || decoded.value[name] === undefined) continue
    const encoded = Schema.encodeUnknownOption(one)(decoded.value)
    const value = Option.isSome(encoded) ? (encoded.value as Record<string, Schema.Json>)[name] : undefined
    if (value !== undefined && properties[name] !== undefined) properties[name] = { ...properties[name], default: value }
  }
  return { ...schema, properties }
}

const describePipeline = (
  pipeline: Pipeline,
  reads: ReadonlyArray<string>,
  files: Readonly<Record<string, string>>,
  programs: Map<string, ProgramRecord>,
): Effect.Effect<PlanPipelineType, PlanInvalid> =>
  Effect.gen(function* () {
    const jobs: Array<PlanJobType> = []
    const scopeImpl = {
      pipeline: pipeline.name,
      programs,
      add: (job: PlanJobType): Effect.Effect<void> =>
        Effect.sync(() => {
          jobs.push(job)
        }),
    }
    const filesImpl = {
      readText: (path: string): Effect.Effect<string, PlanInvalid> => {
        if (!reads.includes(path)) {
          return Effect.fail(
            new PlanInvalid({
              problems: [{ file: "plan", line: 0, message: `pipeline "${pipeline.name}" may not read "${path}"; add it to reads` }],
            }),
          )
        }
        const content = files[path]
        if (content === undefined) {
          return Effect.fail(
            new PlanInvalid({ problems: [{ file: "plan", line: 0, message: `file "${path}" was not provided` }] }),
          )
        }
        return Effect.succeed(content)
      },
    }
    const event = makeEvent()
    const inputs: Record<string, Expr<Schema.Json>> = {}
    for (const key of Object.keys(pipeline.options.inputs ?? {})) {
      inputs[key] = makeExpr({ _tag: "Input", name: key })
    }
    yield* pipeline.body({ event, inputs }).pipe(
      Effect.provideService(PipelineScope, scopeImpl),
      Effect.provideService(PlanFiles, filesImpl),
    )
    const seen = new Set<string>()
    for (const job of jobs) {
      if (seen.has(job.id)) {
        return yield* Effect.fail(
          new PlanInvalid({ problems: [{ ...job.source, message: `duplicate job id "${job.id}"` }] }),
        )
      }
      seen.add(job.id)
    }
    const inputsSchema = pipeline.options.inputs === undefined
      ? {}
      : withDefaults(yield* jsonSchemaOf(Schema.Struct(pipeline.options.inputs), `pipeline "${pipeline.name}" inputs`), pipeline.options.inputs)
    return {
      name: pipeline.name,
      on: [...pipeline.options.on],
      inputs: inputsSchema,
      ...(pipeline.options.concurrency !== undefined
        ? {
          concurrency: {
            group: pipeline.options.concurrency.group(event).node,
            whenBusy: pipeline.options.concurrency.whenBusy,
          },
        }
        : {}),
      checks: pipeline.options.checks ?? "pipeline",
      ...(pipeline.options.statusContext !== undefined ? { statusContext: pipeline.options.statusContext } : {}),
      ...(pipeline.options.statusDescriptions !== undefined ? { statusDescriptions: pipeline.options.statusDescriptions } : {}),
      whenNothingRuns: pipeline.options.whenNothingRuns ?? "fail",
      jobs,
    }
  })

/**
 * Run every pipeline body and assemble the plan. The caller supplies the
 * `Clock` and `Random` the bodies see (provide a frozen clock and a seeded
 * random for byte-identical output) and the bundle digest the plan pins.
 * `PlanFiles` answers come from `files`, gated by the repository's `reads`.
 */
export const describe = (
  repository: Repository,
  o: { readonly files: Readonly<Record<string, string>>; readonly bundle: BundleDigest },
): Effect.Effect<{ readonly plan: Plan; readonly programs: ReadonlyMap<string, ProgramRecord> }, PlanInvalid> =>
  Effect.gen(function* () {
    const programs = new Map<string, ProgramRecord>()
    const pipelines: Array<PlanPipelineType> = []
    for (const pipeline of repository.pipelines) {
      pipelines.push(yield* describePipeline(pipeline, repository.reads, o.files, programs))
    }
    return { plan: { version: 1, bundle: o.bundle, pipelines }, programs }
  })
