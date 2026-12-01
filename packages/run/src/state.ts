import type * as Schema from "effect/Schema"
import type {
  Evaluated,
  EvaluateEnv,
  ExprNode,
  FilesOracle,
  InstanceKey,
  RunState,
} from "@cf-ci/plan"

/**
 * Extended run state. The contract in `@cf-ci/plan` (`state.ts`) cannot express
 * several things the reducer needs, so this package extends it. The extension is
 * plain JSON next to the contract state; the server persists both together.
 *
 * Added and why (every field maps to a behaviour this reducer implements):
 * - `InstanceMeta.nextAttempt`: per-instance attempt counter. Attempting.number is
 *   lost when an instance moves to Unknown (contract keeps only the attempt id),
 *   so without this the next attempt number after Unknown/relauch is unknowable.
 * - `InstanceMeta.launchedAt` (mirrored in `RunExtra.launchedAt` per attempt):
 *   contract `Launched` carries no timestamp, so the 3-minute unclaimed window
 *   cannot be measured without this.
 * - `InstanceMeta.lookupSince` / `lookupKey`: contract `LookingUp` carries the key
 *   but no start time, so the 10-second "treat a silent Lookup as a miss" rule
 *   needs this. `lookupKey` pins the key the reply must match.
 * - `InstanceMeta.retryAt`: there is no contract state for "failed, retrying after
 *   backoff", so the pending retry time lives here.
 * - `InstanceMeta.launchFailSince`: capacity/rate-limited
 *   launch failures retry with backoff bounded by 10 minutes total. The
 *   window start does not exist in the contract.
 * - `InstanceMeta.cancelAt`: the 60-second no-ack cancel rule needs the moment
 *   Cancel was requested; no contract state records it.
 * - `InstanceMeta.element`: matrix element values. `InstanceKey.key` is the derived
 *   string key, not the element; claim-time evaluation with `Element` needs this.
 * - `InstanceMeta.failuresUsed` / `infraUsed`: consumed failure/infrastructure
 *   retry counts. Not in the contract.
 * - `InstanceMeta.destroyed`: attempt ids already emitted as `Destroy`, so every
 *   ended attempt emits `Destroy` exactly once per transition (replays may repeat,
 *   commands are idempotent by key).
 * - `InstanceMeta.resolvedBy` / `approvedBy`: audit trail for Resolved/Approved.
 *   The contract records neither.
 */

export interface InstanceMeta {
  readonly nextAttempt: number
  readonly failuresUsed: number
  readonly infraUsed: number
  readonly retryAt?: number | undefined
  readonly launchFailSince?: number | undefined
  readonly cancelAt?: number | undefined
  readonly lookupSince?: number | undefined
  readonly lookupKey?: string | undefined
  readonly element?: Schema.Json | undefined
  /** Lock string fixed when AcquireLock was emitted, for the later ReleaseLock. */
  readonly lockValue?: string | undefined
  /** True once a reuse lookup answered miss (or timed out): the job runs
   *  instead of looking up again. The key is deterministic, so one lookup
   *  per instance is enough. */
  readonly lookupDone: boolean
  /** True between LockGranted and the matching ReleaseLock. */
  readonly lockHeld: boolean
  /** Last report outputs while a failure retry is pending (fail-fastevidence). */
  readonly pendingOutputs?: Record<string, Schema.Json> | undefined
  readonly destroyed: Readonly<Record<string, true>>
  readonly resolvedBy?: string | undefined
  readonly approvedBy?: string | undefined
}

export interface RunExtra {
  /** Keyed by `metaKey({job, key})`: stable, collision-free instance identity. */
  readonly instances: Readonly<Record<string, InstanceMeta>>
  /** Attempt id -> wall-clock millis when `Launched` was applied. */
  readonly launchedAt: Readonly<Record<string, number>>
}

export type ExtendedRunState = RunState & { readonly extra: RunExtra }

/** Stable map key for an instance. Job ids look like paths and keys are free
 *  strings, so plain concatenation could collide; a JSON pair cannot. */
export const metaKey = (key: InstanceKey): string => JSON.stringify([key.job, key.key])

export const emptyMeta = (): InstanceMeta => ({
  nextAttempt: 1,
  failuresUsed: 0,
  infraUsed: 0,
  lookupDone: false,
  lockHeld: false,
  destroyed: {},
})

export const emptyExtra = (): RunExtra => ({ instances: {}, launchedAt: {} })

/** The reducer also accepts this synthetic event, fired by the server when a
 *  `WakeAt` time arrives. It drives time-based transitions only (unclaimed
 *  attempts, lookup timeouts, retry/backoff due, cancel ack windows, deadlines).
 *  Contract events carry no such tick, and without it time could never advance a
 *  run that receives no other events. */
export type TickEvent = { readonly _tag: "Tick" }

/** Results a re-run keeps from the run it repeats, by `metaKey`. Matrix elements are not kept: they expand again. */
export type KeptPlanned = Extract<import("@cf-ci/plan").RunEvent, { _tag: "Planned" }> & {
  readonly keep?: Readonly<Record<string, Readonly<Record<string, Schema.Json>>>>
  readonly keptFrom?: string
}

export type RunInput =
  | import("@cf-ci/plan").RunEvent
  | KeptPlanned
  | TickEvent

/** Total expression result, mirroring `@cf-ci/plan`. Imported from the frozen
 *  contract rather than redefined: the reducer never interprets expressions
 *  itself, it only builds the environment. Kept injected (never imported as a
 *  value) so the reducer stays pure, total, and unit-testable. */
export type { Evaluated, EvaluateEnv } from "@cf-ci/plan"

export type EvaluateFn = (node: ExprNode, env: EvaluateEnv) => Evaluated

/** Reducer context. `evaluate` stays injected (never imported) so the reducer
 *  is pure, total, and unit-testable without the evaluator. */
export interface StepCtx {
  readonly files: FilesOracle
  readonly evaluate: EvaluateFn
}

/** Milliseconds. Tunable in one place; all are behaviour, not policy. */
export const UNCLAIMED_MILLIS = 180_000
export const LOOKUP_MILLIS = 10_000
export const LAUNCH_RETRY_WINDOW_MILLIS = 600_000
export const CANCEL_ACK_MILLIS = 60_000
/** Least wait between launches after a failed one. */
export const LAUNCH_BACKOFF_MILLIS = 2_000
