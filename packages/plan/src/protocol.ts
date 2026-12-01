import * as Schema from "effect/Schema"
import { BundleDigest, NodeId, PlanDigest } from "./ids.ts"
import { PlanJob } from "./plan.ts"

/** Runner wire protocol. Old and new control planes coexist for minutes (Spike 0): only add optional keys. */

export const ClaimRequest = Schema.Struct({ nonce: Schema.String, bootMillis: Schema.Int })

/** First caller with the attempt's claim token wins and may repeat with its nonce (lost reply); others get `AlreadyClaimed` and exit. */
export const ClaimReply = Schema.Struct({
  leaseToken: Schema.String, leaseMillis: Schema.Int,
  plan: PlanDigest, bundle: BundleDigest, job: PlanJob, element: Schema.optionalKey(Schema.Json),
  values: Schema.Record(Schema.String, Schema.Json), // every Expr the job's steps mention, already evaluated
  env: Schema.Record(Schema.String, Schema.String), // includes Secret.env values; never in a process argv or the launch env
  redact: Schema.Array(Schema.String),
  /**
   * Present when the job has a base. `restored`: the disk already holds this exact key, so its steps are skipped.
   * Otherwise the steps run, possibly on an older base's disk. `build`: this machine only exists to make the
   * snapshot: run the base steps, report BaseReady, wait for `baseSaved`, end. A normal job never waits.
   */
  base: Schema.optionalKey(Schema.Struct({ key: Schema.String, restored: Schema.Boolean, build: Schema.Boolean })),
  /** Frozen services for re-evaluating the bundle: commit time and a seed from the tree id. */
  commitMillis: Schema.optionalKey(Schema.Int),
  seed: Schema.optionalKey(Schema.String),
  /** `url` is ours and answers with the lease token; the sandbox holds no GitHub credential. */
  checkout: Schema.optionalKey(Schema.Struct({ url: Schema.String, sha: Schema.String, depth: Schema.Int })),
  /** In plan order. `url` is a presigned GET; absent means a miss. `save`: upload after success under `key`. */
  caches: Schema.Array(Schema.Struct({ name: Schema.String, key: Schema.String, paths: Schema.Array(Schema.String), hit: Schema.optionalKey(Schema.Struct({ key: Schema.String, url: Schema.String, sha256: Schema.String })), save: Schema.Boolean })),
  turbo: Schema.optionalKey(Schema.Struct({ api: Schema.String, token: Schema.String, team: Schema.String, readOnly: Schema.Boolean })),
  /** The attempt number, the repository (`owner/name`) and the deployment the job belongs to, when it has one. */
  attempt: Schema.optionalKey(Schema.Int),
  repository: Schema.optionalKey(Schema.String),
  deploymentId: Schema.optionalKey(Schema.Int),
})
export type ClaimReply = typeof ClaimReply.Type

/** `POST {url}/evaluate/claim`: the lease for one evaluation. The checkout is required; there is nothing to evaluate without it. */
export const EvaluateClaim = Schema.Struct({
  leaseToken: Schema.String,
  checkout: Schema.Struct({ url: Schema.String, sha: Schema.String, depth: Schema.Int }),
  commitMillis: Schema.Int,
  seed: Schema.String,
})
export type EvaluateClaim = typeof EvaluateClaim.Type

/**
 * `POST {url}/evaluate/result`, under the lease: the plan and bundle with the `reads` the bundle embeds (sorted), or the
 * problems that stopped the evaluation.
 */
export const EvaluateResult = Schema.Union([
  Schema.Struct({ planBase64: Schema.String, bundleBase64: Schema.String, reads: Schema.Array(Schema.String) }),
  Schema.Struct({ problems: Schema.Array(Schema.Struct({ file: Schema.String, line: Schema.Int, message: Schema.String })) }),
])
export type EvaluateResult = typeof EvaluateResult.Type
export const SyncRequest = Schema.Struct({
  seq: Schema.Int, // first event not yet acknowledged; resend is harmless
  events: Schema.Array(Schema.Union([
    Schema.TaggedStruct("Log", { step: NodeId, fd: Schema.Literals(["stdout", "stderr"]), offset: Schema.Int, data: Schema.String }),
    Schema.TaggedStruct("StepStarted", { step: NodeId, at: Schema.Int }),
    Schema.TaggedStruct("StepEnded", { step: NodeId, at: Schema.Int, outcome: Schema.Json }),
    Schema.TaggedStruct("Annotation", { level: Schema.String, file: Schema.String, line: Schema.Int, message: Schema.String }),
    Schema.TaggedStruct("Summary", { markdown: Schema.String }),
    /** Only from a builder (`base.build`). */
    Schema.TaggedStruct("BaseReady", { key: Schema.String }),
    Schema.TaggedStruct("CacheSaved", { name: Schema.String, key: Schema.String, sha256: Schema.String, bytes: Schema.Int }),
    Schema.TaggedStruct("JobEnded", { report: Schema.Json }),
  ])),
  presign: Schema.Array(Schema.Struct({ kind: Schema.Literals(["cache", "artifact", "workspace"]), name: Schema.String, sha256: Schema.String, bytes: Schema.Int })),
})
export const SyncReply = Schema.Struct({ acked: Schema.Int, leaseMillis: Schema.Int, uploads: Schema.Record(Schema.String, Schema.String), cancel: Schema.Boolean, baseSaved: Schema.optionalKey(Schema.Boolean) })

export class AlreadyClaimed extends Schema.TaggedError<AlreadyClaimed>()("AlreadyClaimed", {}) {}
export class LeaseLost extends Schema.TaggedError<LeaseLost>()("LeaseLost", {}) {}

