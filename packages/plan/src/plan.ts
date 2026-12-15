import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { ExprNode } from "./expr.ts"
import { BundleDigest, NodeId } from "./ids.ts"

export const PlanExpr = ExprNode

export const PlanStep = Schema.Union([
  /** argv; `Expr` parts are whole arguments, so nothing is ever spliced into a shell line */
  Schema.TaggedStruct("Exec", { id: NodeId, argv: Schema.Array(PlanExpr), when: PlanExpr, cwd: Schema.optionalKey(Schema.String), group: Schema.optionalKey(Schema.Int) }),
  Schema.TaggedStruct("Shell", { id: NodeId, script: Schema.String, args: Schema.Array(PlanExpr), when: PlanExpr, group: Schema.optionalKey(Schema.Int) }),
  /** An Effect program. The control plane knows its name and wire schemas, never its code. */
  Schema.TaggedStruct("Program", {
    id: NodeId,
    input: Schema.Record(Schema.String, PlanExpr),
    success: Schema.JsonObject, // JSON Schema; the reducer validates reported outputs against it
    when: PlanExpr,
    group: Schema.optionalKey(Schema.Int),
  }),
  Schema.TaggedStruct("ArtifactPut", { id: NodeId, name: Schema.String, path: PlanExpr, when: PlanExpr, report: Schema.optionalKey(Schema.Literals(["junit", "sarif"])), group: Schema.optionalKey(Schema.Int) }),
  Schema.TaggedStruct("ArtifactGet", { id: NodeId, from: PlanExpr, to: Schema.String, when: PlanExpr, group: Schema.optionalKey(Schema.Int) }),
  Schema.TaggedStruct("Summary", { id: NodeId, markdown: PlanExpr, when: PlanExpr, group: Schema.optionalKey(Schema.Int) }),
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
  /**
   * A warm disk. The steps run once per key; the disk after them is snapshotted, and every later job with the
   * same key starts on it. A missing or expired snapshot means the steps run again: slower, never wrong.
   */
  base: Schema.optionalKey(Schema.Struct({ name: Schema.String, key: PlanExpr, steps: Schema.Array(PlanStep) })),
  /**
   * Skip the job when the same work already succeeded. The control plane adds the job's own definition, image
   * digest and machine to the key, and reads only scopes the grant allows. Never on `Once`.
   */
  reuse: Schema.optionalKey(Schema.Struct({ key: PlanExpr })),
  /** Build-tool caches served by the control plane over the lease: Turborepo's HTTP protocol first. */
  remoteCache: Schema.Array(Schema.Literals(["turbo"])),
  caches: Schema.Array(Schema.Struct({ name: Schema.String, key: PlanExpr, restore: Schema.Array(Schema.String), paths: Schema.Array(Schema.String) })),
  /** Absent in plans saved before disks existed: those decode with none. */
  disks: Schema.Array(Schema.Struct({ name: Schema.String, path: Schema.String })).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  /** JUnit report globs the runner reads after the job (pass or fail) to time the suite. Absent in older plans: those send nothing. */
  junit: Schema.Array(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  /** Narrows what trust allows, never widens it. Absent in older plans: those decode as read-write. */
  cache: Schema.Literals(["read-write", "read", "write", "none"]).pipe(Schema.withDecodingDefaultKey(Effect.succeed("read-write" as const))),
  secrets: Schema.Array(PlanSecret),
  env: Schema.Record(Schema.String, PlanExpr),
  network: PlanNetwork,
  github: Schema.Record(Schema.String, Schema.Literals(["read", "write"])), // installation token ask
  privileged: Schema.Boolean,
  continueOnError: Schema.Boolean,
  /** Present and true: steps keep fsync. Absent: the runner turns fsync into nothing (the disk is thrown away). */
  durableWrites: Schema.optionalKey(Schema.Boolean),
  workspaceInMemory: Schema.optionalKey(Schema.Boolean),
  tmpInMemory: Schema.optionalKey(Schema.Boolean),
  holdOnFailureMillis: Schema.optionalKey(Schema.Int),
  previewPort: Schema.optionalKey(Schema.Int),
  /** Publish a commit status for this job's final state under `context`. */
  commitStatus: Schema.optionalKey(Schema.Struct({
    context: Schema.String,
    successDescription: Schema.optionalKey(Schema.String),
    failureDescription: Schema.optionalKey(Schema.String),
  })),
  timeoutMillis: Schema.Int,
  steps: Schema.Array(PlanStep),
  source: Schema.Struct({ file: Schema.String, line: Schema.Int }), // for annotations
})
export type PlanJob = typeof PlanJob.Type

export const PlanTrigger = Schema.Union([
  Schema.TaggedStruct("PullRequest", {
    branches: Schema.Array(Schema.String), paths: Schema.Array(Schema.String), types: Schema.Array(Schema.String),
    /** Absent means true: draft pull requests run too. `false` skips them. */
    drafts: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.TaggedStruct("Push", { branches: Schema.Array(Schema.String), tags: Schema.Array(Schema.String), paths: Schema.Array(Schema.String) }),
  Schema.TaggedStruct("Schedule", { cron: Schema.String, timeZone: Schema.String }),
  Schema.TaggedStruct("Manual", {}),
  Schema.TaggedStruct("Deployment", { environments: Schema.Array(Schema.String) }),
  Schema.TaggedStruct("Webhook", { name: Schema.String }),
  Schema.TaggedStruct("Pipeline", { name: Schema.String, conclusions: Schema.Array(Schema.String) }),
  Schema.TaggedStruct("MergeGroup", { branches: Schema.Array(Schema.String) }),
])

export const PlanPipeline = Schema.Struct({
  name: Schema.String,
  on: Schema.Array(PlanTrigger),
  inputs: Schema.JsonObject, // JSON Schema; renders the dispatch form
  concurrency: Schema.optionalKey(Schema.Struct({ group: PlanExpr, whenBusy: Schema.Literals(["queue", "replace-queued", "cancel-running"]) })),
  /** "job": every job is its own check run, created before a machine starts. The pipeline check always exists. */
  checks: Schema.Literals(["pipeline", "job"]),
  /** Commit status context for the run verdict. Default: `cf-ci / <name>`. */
  statusContext: Schema.optionalKey(Schema.String),
  /** Commit status descriptions for the run verdict. */
  statusDescriptions: Schema.optionalKey(Schema.Struct({
    pending: Schema.optionalKey(Schema.String),
    success: Schema.optionalKey(Schema.String),
    failure: Schema.optionalKey(Schema.String),
  })),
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

