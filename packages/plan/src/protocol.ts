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
  /**
   * `url` is ours and answers with the lease token; the sandbox holds no GitHub credential. `pack` is the
   * `depth: 1` pack for `sha`, made by the control plane while the machine booted and stored in R2: a presigned
   * GET the runner imports instead of fetching the commit from GitHub. Absent when it was not ready in time,
   * too large, or could not be made; the runner then fetches.
   */
  checkout: Schema.optionalKey(Schema.Struct({
    url: Schema.String, sha: Schema.String, depth: Schema.Int,
    pack: Schema.optionalKey(Schema.Struct({ url: Schema.String, sha256: Schema.String, bytes: Schema.Int })),
  })),
  /** Set when this job's disk is snapshotted for a later job (`from` names it). */
  workspace: Schema.optionalKey(Schema.Boolean),
  /**
   * Set when this job starts on a later job's archived workspace (`from` names it): a presigned GET
   * for the producer's workspace archive, which the runner restores instead of a checkout.
   */
  fromArchive: Schema.optionalKey(Schema.Struct({ url: Schema.String, sha256: Schema.String, bytes: Schema.Int })),
  /** In plan order. `url` is a presigned GET; absent means a miss. `save`: upload after success under `key`. */
  caches: Schema.Array(Schema.Struct({
    name: Schema.String,
    key: Schema.String,
    paths: Schema.Array(Schema.String),
    hit: Schema.optionalKey(Schema.Struct({
      key: Schema.String,
      url: Schema.String,
      sha256: Schema.String,
      bytes: Schema.optionalKey(Schema.Int),
      chainDepth: Schema.optionalKey(Schema.Int),
      layers: Schema.optionalKey(Schema.Array(Schema.Struct({
        url: Schema.String,
        sha256: Schema.String,
        bytes: Schema.optionalKey(Schema.Int),
        deleted: Schema.optionalKey(Schema.Array(Schema.String)),
      }))),
    })),
    save: Schema.Boolean,
  })),
  /**
   * Disks the job starts on. `gen` is the generation it starts on, 0 = empty. `hit`: download and unpack it
   * (absent means nothing to fetch). `baked`: already on the start snapshot, skip the download. `save`:
   * upload a new generation after a passing verdict on protected code.
   */
  disks: Schema.optionalKey(Schema.Array(Schema.Struct({
    name: Schema.String, path: Schema.String, gen: Schema.Int,
    hit: Schema.optionalKey(Schema.Struct({ url: Schema.String, sha256: Schema.String, bytes: Schema.Int })),
    baked: Schema.Boolean, save: Schema.Boolean,
  }))),
  turbo: Schema.optionalKey(Schema.Struct({ api: Schema.String, token: Schema.String, team: Schema.String, readOnly: Schema.Boolean })),
  /** The attempt number, the repository (`owner/name`) and the deployment the job belongs to, when it has one. */
  attempt: Schema.optionalKey(Schema.Int),
  repository: Schema.optionalKey(Schema.String),
  deploymentId: Schema.optionalKey(Schema.Int),
  /**
   * One entry per ArtifactGet step whose `from` resolved inside this run: a presigned GET for exactly that
   * run's R2 object, plus the checksum, name and size the runner must verify. Absent for a step means its
   * `from` did not resolve, and the step fails instead of fetching anything. Never read from `values`.
   */
  artifacts: Schema.optionalKey(Schema.Record(Schema.String, Schema.Struct({ url: Schema.String, sha256: Schema.String, name: Schema.String, bytes: Schema.Int }))),
  /**
   * Set for a dynamic `Job.split`: the job's steps run once per batch, and the machine asks for the next batch over
   * `/sync` until the run's queue answers `done`. Absent for a static shard (one fixed file list) and for every
   * other job, and absent on the flaky retry of a dynamic shard, which arrives with its files already narrowed.
   */
  dynamic: Schema.optionalKey(Schema.Boolean),
  oidc: Schema.optionalKey(Schema.Struct({ url: Schema.String })),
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
    // `offset` is the byte offset within one stream. A step that runs once per batch (a dynamic split) starts a new
    // stream each pass, so a reader joins by seq, not by offset.
    Schema.TaggedStruct("Log", { step: NodeId, fd: Schema.Literals(["stdout", "stderr"]), offset: Schema.Int, data: Schema.String }),
    Schema.TaggedStruct("StepStarted", { step: NodeId, at: Schema.Int }),
    Schema.TaggedStruct("StepEnded", { step: NodeId, at: Schema.Int, outcome: Schema.Json }),
    Schema.TaggedStruct("Annotation", { level: Schema.String, file: Schema.String, line: Schema.Int, message: Schema.String }),
    Schema.TaggedStruct("Summary", { markdown: Schema.String }),
    /** Only from a builder (`base.build`). */
    Schema.TaggedStruct("BaseReady", { key: Schema.String }),
    /** A producer's disk is ready to snapshot (success only, services and Docker already stopped). */
    Schema.TaggedStruct("WorkspaceReady", {}),
    /** A producer's archived workspace (success only): the archive the consumer restores. */
    Schema.TaggedStruct("WorkspaceArchived", { sha256: Schema.String, bytes: Schema.Int }),
    Schema.TaggedStruct("CacheSaved", {
      name: Schema.String,
      key: Schema.String,
      sha256: Schema.String,
      bytes: Schema.Int,
      baseSha256: Schema.optionalKey(Schema.String),
      chainDepth: Schema.optionalKey(Schema.Int),
      deleted: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
    Schema.TaggedStruct("CacheUnchanged", { name: Schema.String, key: Schema.String }),
    Schema.TaggedStruct("DiskSaved", { name: Schema.String, fromGen: Schema.Int, sha256: Schema.String, bytes: Schema.Int }),
    Schema.TaggedStruct("JobStats", {
      cpuMs: Schema.Number,
      userMs: Schema.Number,
      systemMs: Schema.Number,
      peakMemoryBytes: Schema.Int,
      wallMs: Schema.Int,
    }),
    Schema.TaggedStruct("JobHeld", { previewPort: Schema.optionalKey(Schema.Int), until: Schema.Int }),
    Schema.TaggedStruct("JobEnded", { report: Schema.Json }),
    Schema.TaggedStruct("TestTimes", {
      suite: Schema.String,
      files: Schema.Record(Schema.String, Schema.Number),
      cases: Schema.Array(Schema.Struct({
        id: Schema.String,
        file: Schema.optionalKey(Schema.String),
        status: Schema.Literals(["passed", "failed", "skipped"]),
        ms: Schema.Number,
      })),
    }),
  ])),
  presign: Schema.Array(Schema.Struct({
    kind: Schema.Literals(["cache", "artifact", "workspace", "disk"]),
    name: Schema.String,
    sha256: Schema.String,
    bytes: Schema.Int,
    baseSha256: Schema.optionalKey(Schema.String),
    chainDepth: Schema.optionalKey(Schema.Int),
    deleted: Schema.optionalKey(Schema.Array(Schema.String)),
  })),
  /**
   * A dynamic split's next batch. `request` identifies this ask: the same id always answers the same batch, so a
   * reply lost on the way costs nothing. Absent on every other sync.
   */
  batch: Schema.optionalKey(Schema.Struct({ request: Schema.String })),
})
/** One batch: its files, and every Expr the job's steps mention evaluated with these files as the shard's. */
export const BatchReply = Schema.Union([
  Schema.Struct({ done: Schema.Literal(true) }),
  Schema.Struct({ id: Schema.Int, files: Schema.Array(Schema.String), values: Schema.Record(Schema.String, Schema.Json) }),
])
export type BatchReply = typeof BatchReply.Type
export const SyncReply = Schema.Struct({
  acked: Schema.Int,
  leaseMillis: Schema.Int,
  uploads: Schema.Record(Schema.String, Schema.String),
  cancel: Schema.Boolean,
  baseSaved: Schema.optionalKey(Schema.Boolean),
  workspaceSaved: Schema.optionalKey(Schema.Boolean),
  batch: Schema.optionalKey(BatchReply),
  release: Schema.optionalKey(Schema.Boolean),
})

export class AlreadyClaimed extends Schema.TaggedError<AlreadyClaimed>()("AlreadyClaimed", {}) {}
export class LeaseLost extends Schema.TaggedError<LeaseLost>()("LeaseLost", {}) {}

