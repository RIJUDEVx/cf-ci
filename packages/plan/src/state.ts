import type * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { AttemptId, NodeId, PlanDigest, RunId } from "./ids.ts"
import type { PlanInvalid } from "./plan.ts"
import type { Denied } from "./policy.ts"
import { Grant } from "./policy.ts"
import type { LaunchError, Liveness } from "./sandbox.ts"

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
  Schema.TaggedStruct("LookingUp", { key: Schema.String }), // asking whether this exact work already succeeded
  Schema.TaggedStruct("AwaitingLock", { lock: Schema.String }),
  Schema.TaggedStruct("Attempting", { attempt: AttemptId, number: Schema.Int, state: AttemptState }),
  Schema.TaggedStruct("Unknown", { attempt: AttemptId, since: Schema.Int, lateReport: Schema.optionalKey(Schema.Json) }),
  Schema.TaggedStruct("Finished", { status: Schema.Literals(["success", "failure", "cancelled", "skipped"]), attempt: Schema.optionalKey(AttemptId), outputs: Schema.Record(Schema.String, Schema.Json), reusedFrom: Schema.optionalKey(Schema.String) }),
])

export type InstanceState = typeof InstanceState.Type

export const RunState = Schema.Struct({
  id: RunId,
  plan: PlanDigest,
  phase: Schema.Literals(["planning", "rejected", "active", "waiting-for-person", "done"]),
  grants: Schema.Record(Schema.String, Grant), // by job id; fixed at admission
  images: Schema.Record(Schema.String, Schema.String), // ref -> digest, pinned once per run
  instances: Schema.Array(Schema.Struct({ key: InstanceKey, state: InstanceState })),
  event: Schema.Record(Schema.String, Schema.Json), // Expr `Event` fields; absent keys are Absent
  inputs: Schema.Record(Schema.String, Schema.Json),
  pipeline: Schema.String,
  seq: Schema.Int, // last applied event; makes `step` idempotent
})
export type RunState = typeof RunState.Type

export type RunEvent =
  | { readonly _tag: "Planned"; readonly digest: PlanDigest; readonly grants: Readonly<Record<string, Grant>> }
  | { readonly _tag: "PlanFailed"; readonly error: PlanInvalid | Denied }
  | { readonly _tag: "Approved"; readonly instance: InstanceKey; readonly by: string; readonly plan: PlanDigest }
  | { readonly _tag: "LookedUp"; readonly instance: InstanceKey; readonly key: string; readonly hit: Option.Option<{ readonly run: string; readonly outputs: Readonly<Record<string, Schema.Json>> }> }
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
  | { readonly _tag: "AcquireLock" | "ReleaseLock"; readonly lock: string; readonly holder: string; readonly instance: InstanceKey }
  | { readonly _tag: "Lookup"; readonly instance: InstanceKey; readonly key: string }
  | { readonly _tag: "Remember"; readonly instance: InstanceKey; readonly key: string; readonly outputs: Readonly<Record<string, Schema.Json>> }
  | { readonly _tag: "Launch"; readonly attempt: AttemptId; readonly instance: InstanceKey }
  | { readonly _tag: "Cancel"; readonly attempt: AttemptId }
  | { readonly _tag: "Destroy"; readonly attempt: AttemptId }
  | { readonly _tag: "WakeAt"; readonly at: number }
  | { readonly _tag: "Publish"; readonly view: RunView } // GitHub checks + deployment; projection, last-writer-wins by seq

export interface RunView { readonly seq: number; readonly run: RunId }
export interface JobReport { readonly status: "success" | "failure" | "cancelled" | "timed-out"; readonly outputs: Readonly<Record<string, Schema.Json>>; readonly failure?: { readonly step: NodeId; readonly tag: string; readonly message: string } }

/** Facts about the commit the control plane got from git before stepping; no I/O inside `evaluate`. */
export interface FilesOracle { readonly hash: (globs: ReadonlyArray<string>) => string; readonly changed: (globs: ReadonlyArray<string>, except: ReadonlyArray<string>) => boolean; readonly list: (globs: ReadonlyArray<string>) => ReadonlyArray<string> | null }

