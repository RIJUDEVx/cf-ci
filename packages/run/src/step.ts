import type * as Schema from "effect/Schema"
import { InstanceState as InstanceStateSchema } from "@cf-ci/plan"
import type {
  Command,
  Evaluated,
  EvaluateEnv,
  ExprNode,
  Grant,
  InstanceKey,
  JobReport,
  Plan,
  PlanJob,
  RunState,
} from "@cf-ci/plan"
import type { AttemptId, PlanDigest, RunId } from "@cf-ci/plan"
import { sha256Hex, stableStringify } from "./hash.ts"
import {
  CANCEL_ACK_MILLIS,
  LAUNCH_RETRY_WINDOW_MILLIS,
  LOOKUP_MILLIS,
  LAUNCH_BACKOFF_MILLIS,
  UNCLAIMED_MILLIS,
  emptyExtra,
  emptyMeta,
  metaKey,
} from "./state.ts"
import type {
  ExtendedRunState,
  InstanceMeta,
  RunInput,
  StepCtx,
} from "./state.ts"

type InstanceState = typeof InstanceStateSchema.Type
type InstanceEntry = { readonly key: InstanceKey; state: InstanceState }
type FinishedStatus = "success" | "failure" | "cancelled" | "skipped"

// ─── Small pure helpers ──────────────────────────────────────────────────────

const isRestartable = (job: PlanJob): boolean => job.effect._tag === "Restartable"

/** The authoring layer always emits a `when`; the default (no condition given)
 *  is a bare `Literal true`. Anything else is an explicit condition that
 *  replaces the default "all needs succeeded" rule. */
const isDefaultWhen = (node: ExprNode): boolean =>
  node._tag === "Literal" && node.value === true

const asBool = (ev: Evaluated): boolean | undefined =>
  ev._tag === "Value" && typeof ev.value === "boolean" ? ev.value : undefined

const asString = (ev: Evaluated): string | undefined =>
  ev._tag === "Value" && typeof ev.value === "string" ? ev.value : undefined

const asArray = (ev: Evaluated): ReadonlyArray<Schema.Json> | undefined =>
  ev._tag === "Value" && Array.isArray(ev.value) ? ev.value : undefined

/** The reducer is total over its domain, and that includes a misbehaving
 *  `evaluate`: a throw or a malformed result degrades to Absent (fail closed
 *  downstream) instead of crashing the Run object. */
const safeEvaluate = (ctx: StepCtx, node: ExprNode, env: EvaluateEnv): Evaluated => {
  try {
    const result: unknown = ctx.evaluate(node, env)
    if (
      result !== null &&
      typeof result === "object" &&
      ((result as { readonly _tag?: unknown })._tag === "Value" ||
        (result as { readonly _tag?: unknown })._tag === "Absent")
    ) {
      return result as Evaluated
    }
  } catch {
    // fall through to Absent
  }
  return { _tag: "Absent", because: "invalid-evaluate" }
}

const findPipeline = (plan: Plan, name: string): Plan["pipelines"][number] | undefined =>
  plan.pipelines.find((p) => p.name === name)

const findJob = (plan: Plan, state: RunState, jobId: string): PlanJob | undefined =>
  findPipeline(plan, state.pipeline)?.jobs.find((j) => j.id === jobId)

const grantFor = (state: RunState, jobId: string): Grant | undefined =>
  state.grants[jobId]

const attemptIdFor = (run: RunId, job: string, key: string, n: number): AttemptId =>
  `${run}.${job}.${key}.${n}` as AttemptId

const holderFor = (run: RunId, key: InstanceKey): string =>
  `${run}/${key.job}/${key.key}`

const sameKey = (a: InstanceKey, b: InstanceKey): boolean =>
  a.job === b.job && a.key === b.key

const runsPrograms = (job: PlanJob): boolean =>
  [...job.steps, ...(job.base?.steps ?? [])].some((s) => s._tag === "Program")

/** Lookup key: the reuse expression's value plus the job definition. `source` is only a position, so moving
 *  code keeps the key. A Program step's body is not in the plan, so its key carries the bundle digest:
 *  without it a changed body would reuse the old body's pass. */
export const reuseKeyFor = (job: PlanJob, reuseValue: Schema.Json, bundle: string): string => {
  const { source: _source, ...definition } = job
  return `v2.${sha256Hex(`${stableStringify(reuseValue)}\n${runsPrograms(job) ? bundle : ""}\n${stableStringify(definition)}`)}`
}

/** Absolute deadline of a claimed attempt: claimed-at plus the job timeout
 *  capped by the grant. The platform enforces the same bound. */
export const deadlineOf = (job: PlanJob, grant: Grant | undefined, claimedAt: number): number =>
  claimedAt + Math.min(job.timeoutMillis, grant?.maxMillis ?? job.timeoutMillis)

/** Earliest pending server wake-up strictly after `now`, or null when the run
 *  needs nothing time-driven. Lease renewal itself is the Attempt object's
 *  alarm; the run wakes for unclaimed attempts, lookup timeouts, retry and
 *  launch backoffs, cancel ack windows, and job deadlines. */
export const nextWake = (plan: Plan, state: ExtendedRunState, now: number): number | null => {
  const times: Array<number> = []
  for (const entry of state.instances) {
    const meta = state.extra.instances[metaKey(entry.key)]
    if (entry.state._tag === "LookingUp" && meta?.lookupSince !== undefined) {
      times.push(meta.lookupSince + LOOKUP_MILLIS)
    } else if (entry.state._tag === "Attempting") {
      if (meta?.retryAt !== undefined) times.push(meta.retryAt)
      if (meta?.cancelAt !== undefined) times.push(meta.cancelAt + CANCEL_ACK_MILLIS)
      const a = entry.state.state
      if (a._tag === "Launched") {
        const at = state.extra.launchedAt[entry.state.attempt]
        if (at !== undefined) times.push(at + UNCLAIMED_MILLIS)
      } else if (a._tag === "Claimed") {
        const job = findJob(plan, state, entry.key.job)
        if (job !== undefined) times.push(deadlineOf(job, grantFor(state, entry.key.job), a.at))
      }
    } else if (entry.state._tag === "Unknown") {
      if (meta?.cancelAt !== undefined) times.push(meta.cancelAt + CANCEL_ACK_MILLIS)
    }
  }
  let best: number | null = null
  for (const t of times) {
    if (t > now && (best === null || t < best)) best = t
  }
  return best
}

/** Readiness of one (element of a) job. `wait` means the needs are not all
 *  terminal yet (Unknown is never terminal); otherwise the job either proceeds
 *  or is skipped. */
type Readiness = { readonly proceed: true } | { readonly proceed: false; readonly wait: boolean }

const instancesOf = (instances: ReadonlyArray<InstanceEntry>, jobId: string): Array<InstanceEntry> =>
  instances.filter((e) => e.key.job === jobId)

const allFinished = (entries: ReadonlyArray<InstanceEntry>): boolean =>
  entries.length > 0 && entries.every((e) => e.state._tag === "Finished")

/** Default rule: every need Finished, and every need a success. A need that
 *  failed or was cancelled but has continueOnError counts as success (its
 *  conclusion is success, as on GitHub Actions). A skipped need does NOT: the
 *  rule says "Finished success", so the dependent is skipped. */
const needsSucceeded = (
  plan: Plan,
  state: RunState,
  instances: ReadonlyArray<InstanceEntry>,
  job: PlanJob,
): boolean => {
  for (const need of job.needs) {
    const needJob = findJob(plan, state, need as string)
    const entries = instancesOf(instances, need as string)
    if (!allFinished(entries)) return false
    for (const e of entries) {
      if (e.state._tag !== "Finished") return false
      if (e.state.status === "success") continue
      if (
        (e.state.status === "failure" || e.state.status === "cancelled") &&
        needJob !== undefined &&
        needJob.continueOnError
      ) {
        continue
      }
      return false
    }
  }
  return true
}

const needsTerminal = (instances: ReadonlyArray<InstanceEntry>, job: PlanJob): boolean => {
  for (const need of job.needs) {
    if (!allFinished(instancesOf(instances, need as string))) return false
  }
  return true
}

const readinessOf = (
  ctx: StepCtx,
  view: RunState,
  plan: Plan,
  state: ExtendedRunState,
  instances: ReadonlyArray<InstanceEntry>,
  job: PlanJob,
  element: Schema.Json | undefined,
): Readiness => {
  if (isDefaultWhen(job.when)) {
    if (!needsTerminal(instances, job)) return { proceed: false, wait: true }
    // Decision: a skipped/cancelled need fails the default rule, so the
    // dependent is skipped (not stuck). Only Unknown blocks.
    return needsSucceeded(plan, state, instances, job)
      ? { proceed: true }
      : { proceed: false, wait: false }
  }
  if (!needsTerminal(instances, job)) return { proceed: false, wait: true }
  // Decision: explicit `when` replaces the default rule entirely, so it is
  // evaluated once all needs are terminal regardless of their statuses.
  // Absent (or a non-boolean) is false, hence skipped. Fail closed.
  const verdict = asBool(safeEvaluate(ctx, job.when, toEvaluateEnv(plan, view, element, ctx.files, job, ctx.timings)))
  return verdict === true ? { proceed: true } : { proceed: false, wait: false }
}

/** Build the evaluator environment from the current run view. Outputs resolve
 *  through Finished-success instances only (a failed, cancelled, or skipped
 *  producer is Absent, per "its producer was skipped, failed, or is gone");
 *  several distinct values for one step read as not-ready — fan-in uses
 *  `collect`. Statuses follow the same conclusion rules as the verdict. */
export const toEvaluateEnv = (
  plan: Plan,
  view: RunState,
  element: Schema.Json | undefined,
  files: StepCtx["files"],
  job?: PlanJob,
  timings: (suite: string) => Readonly<Record<string, number>> = () => ({}),
): EvaluateEnv => {
  const successes = (stepId: string): Array<Schema.Json> => {
    const vals: Array<Schema.Json> = []
    for (const e of view.instances) {
      if (e.state._tag === "Finished" && e.state.status === "success" && stepId in e.state.outputs) {
        vals.push(e.state.outputs[stepId] as Schema.Json)
      }
    }
    return vals
  }
  const failed = job !== undefined && job.needs.some((need) => {
    const needJob = findJob(plan, view, need as string)
    return needJob?.continueOnError !== true && view.instances.some((e) =>
      e.key.job === need && e.state._tag === "Finished" && (e.state.status === "failure" || e.state.status === "cancelled"))
  })
  return {
    event: { ...view.event, failed },
    inputs: view.inputs,
    outputs: (stepId) => {
      const distinct = successes(stepId).filter(
        (v, i, all) => all.findIndex((w) => stableStringify(w) === stableStringify(v)) === i,
      )
      return distinct.length === 1 ? distinct[0] : undefined
    },
    statuses: (jobId) => {
      const entries = view.instances.filter((e) => e.key.job === jobId)
      if (entries.length === 0 || entries.some((e) => e.state._tag !== "Finished")) {
        return undefined
      }
      const job = plan.pipelines.flatMap((p) => p.jobs).find((j) => j.id === jobId)
      const bad = entries.some(
        (e) =>
          e.state._tag === "Finished" &&
          (e.state.status === "failure" || e.state.status === "cancelled") &&
          !(job !== undefined && job.continueOnError),
      )
      if (bad) return "failure"
      if (entries.some((e) => e.state._tag === "Finished" && e.state.status === "cancelled")) {
        return "cancelled"
      }
      if (entries.every((e) => e.state._tag === "Finished" && e.state.status === "skipped")) {
        return "skipped"
      }
      return "success"
    },
    collect: (stepId) => successes(stepId),
    ...(element !== undefined ? { element } : {}),
    files,
    timings,
  }
}

// ─── Draft (mutable clone; inputs are never mutated) ─────────────────────────

interface Draft {
  instances: Array<InstanceEntry>
  phase: RunState["phase"]
  grants: RunState["grants"]
  planDigest: PlanDigest
  runCancelled: boolean
  metas: Record<string, InstanceMeta>
  launchedAt: Record<string, number>
  commands: Array<Command>
  changed: boolean
}

const toDraft = (state: ExtendedRunState): Draft => ({
  instances: state.instances.map((e) => ({ key: { ...e.key }, state: { ...e.state } })),
  phase: state.phase,
  grants: state.grants,
  planDigest: state.plan,
  runCancelled: state.extra.runCancelled ?? false,
  metas: Object.fromEntries(
    Object.entries(state.extra.instances).map(([k, m]) => [k, { ...m, destroyed: { ...m.destroyed } }]),
  ),
  launchedAt: { ...state.extra.launchedAt },
  commands: [],
  changed: false,
})

const metaOf = (draft: Draft, key: InstanceKey): InstanceMeta =>
  draft.metas[metaKey(key)] ?? emptyMeta()

const setMeta = (draft: Draft, key: InstanceKey, meta: InstanceMeta): void => {
  draft.metas[metaKey(key)] = meta
}

const viewOf = (state: ExtendedRunState, draft: Draft): RunState => ({
  ...state,
  instances: draft.instances.map((e) => ({ key: e.key, state: e.state })),
  phase: draft.phase,
  grants: draft.grants,
  plan: draft.planDigest,
})

const findEntry = (draft: Draft, key: InstanceKey): InstanceEntry | undefined =>
  draft.instances.find((e) => sameKey(e.key, key))

const findByAttempt = (draft: Draft, attempt: string): InstanceEntry | undefined =>
  draft.instances.find((e) => {
    const s = e.state
    if (s._tag === "Attempting") return s.attempt === attempt
    if (s._tag === "Unknown") return s.attempt === attempt
    if (s._tag === "Finished") return s.attempt === attempt
    return false
  })

const currentAttemptOf = (entry: InstanceEntry): string | undefined => {
  const s = entry.state
  if (s._tag === "Attempting") return s.attempt
  if (s._tag === "Unknown") return s.attempt
  return undefined
}

/** Emit Destroy exactly once per attempt per transition; repeats on replays are
 *  harmless (idempotent by key) but suppressed here via the destroyed set. */
const destroy = (draft: Draft, key: InstanceKey, attempt: string): void => {
  const meta = metaOf(draft, key)
  if (meta.destroyed[attempt] === true) return
  setMeta(draft, key, { ...meta, destroyed: { ...meta.destroyed, [attempt]: true } })
  draft.commands.push({ _tag: "Destroy", attempt: attempt as AttemptId })
  draft.changed = true
}

const launchNewAttempt = (
  state: ExtendedRunState,
  draft: Draft,
  entry: InstanceEntry,
  meta: InstanceMeta,
): void => {
  const n = meta.nextAttempt
  const attempt = attemptIdFor(state.id, entry.key.job, entry.key.key, n)
  setMeta(draft, entry.key, {
    ...meta,
    nextAttempt: n + 1,
    retryAt: undefined,
    cancelAt: undefined,
  })
  entry.state = { _tag: "Attempting", attempt, number: n, state: { _tag: "Intended" } }
  draft.commands.push({ _tag: "Launch", attempt, instance: { ...entry.key } })
  draft.changed = true
}

const finishEntry = (
  draft: Draft,
  plan: Plan,
  state: ExtendedRunState,
  entry: InstanceEntry,
  status: FinishedStatus,
  outputs: Record<string, Schema.Json>,
  attempt: AttemptId | undefined,
  reusedFrom: string | undefined,
): void => {
  const job = findJob(plan, state, entry.key.job)
  if (status === "success" && job !== undefined && job.reuse !== undefined && job.effect._tag === "Restartable") {
    const meta = metaOf(draft, entry.key)
    if (meta.lookupKey !== undefined) {
      draft.commands.push({
        _tag: "Remember",
        instance: { ...entry.key },
        key: meta.lookupKey,
        outputs: { ...outputs },
      })
    }
  }
  const next: InstanceState = {
    _tag: "Finished",
    status,
    ...(attempt !== undefined ? { attempt } : {}),
    outputs: { ...outputs },
    ...(reusedFrom !== undefined ? { reusedFrom } : {}),
  }
  entry.state = next
  const meta = metaOf(draft, entry.key)
  setMeta(draft, entry.key, {
    ...meta,
    retryAt: undefined,
    launchFailSince: undefined,
    cancelAt: undefined,
    lookupSince: undefined,
    lookupKey: undefined,
    pendingOutputs: undefined,
    flakyFrom: undefined,
  })
  // The lock string was fixed when AcquireLock was emitted (meta.lockValue);
  // it is not re-evaluated here because needs are terminal and values cannot
  // have changed since, and re-evaluation could disagree on a replay.
  if (job !== undefined && job.effect._tag === "Once" && meta.lockHeld === true) {
    draft.commands.push({
      _tag: "ReleaseLock",
      lock: meta.lockValue ?? "",
      holder: holderFor(state.id, entry.key),
      instance: { ...entry.key },
    })
    setMeta(draft, entry.key, { ...metaOf(draft, entry.key), lockHeld: false })
  }
  draft.changed = true
}

// ─── Chain: Blocked -> … -> launch ────────────────────────────────────────────

const needsApproval = (job: PlanJob, grant: Grant | undefined): boolean => {
  if (grant !== undefined && grant.start === "needs-approval") return true
  // Decision: environments gate approval only for Once jobs. A Restartable job
  // naming environments is governed by its grant alone.
  if (job.effect._tag === "Once" && job.effect.environment !== undefined) return true
  return false
}

/** Advance one Blocked instance as far as it can go synchronously. Emits at
 *  most one stage command (Lookup / AcquireLock / Launch); approval and lock
 *  grants arrive as later events. Returns true when the instance is now
 *  Attempting (used for matrix concurrency counting). */
const advanceBlocked = (
  plan: Plan,
  state: ExtendedRunState,
  draft: Draft,
  ctx: StepCtx,
  now: number,
  entry: InstanceEntry,
  job: PlanJob,
  grant: Grant | undefined,
  view: RunState,
): boolean => {
  const meta = metaOf(draft, entry.key)
  if (!meta.lookupDone && isRestartable(job) && job.reuse !== undefined) {
    const reuseValue = safeEvaluate(ctx, job.reuse.key, toEvaluateEnv(plan, view, meta.element, ctx.files, undefined, ctx.timings))
    if (reuseValue._tag === "Value") {
      // Decision: an Absent reuse key fails open to running the job (reuse is
      // an optimization; running is always correct, just slower).
      const key = reuseKeyFor(job, reuseValue.value, plan.bundle)
      setMeta(draft, entry.key, { ...meta, lookupSince: now, lookupKey: key })
      entry.state = { _tag: "LookingUp", key }
      draft.commands.push({ _tag: "Lookup", instance: { ...entry.key }, key })
      draft.changed = true
      return false
    }
  }
  // An approval or lock grant already recorded in meta satisfies its gate, so
  // the chain falls through to launch in the same pass that applied the event.
  if (meta.approvedBy === undefined && needsApproval(job, grant)) {
    entry.state = {
      _tag: "AwaitingApproval",
      since: now,
      ...(job.effect._tag === "Once" && job.effect.environment !== undefined
        ? { environment: job.effect.environment }
        : {}),
    }
    draft.changed = true
    return false
  }
  if (job.effect._tag === "Once" && meta.lockHeld !== true) {
    const lockValue = asString(
      safeEvaluate(ctx, job.effect.lock, toEvaluateEnv(plan, view, meta.element, ctx.files, undefined, ctx.timings)),
    )
    // Decision: an Absent (or empty/non-string) lock fails the job. Unlike
    // reuse, the lock guards run-once correctness, so fail closed.
    if (lockValue === undefined || lockValue === "") {
      finishEntry(draft, plan, state, entry, "failure", {}, undefined, undefined)
      return false
    }
    entry.state = { _tag: "AwaitingLock", lock: lockValue }
    setMeta(draft, entry.key, { ...meta, lockValue })
    draft.commands.push({
      _tag: "AcquireLock",
      lock: lockValue,
      holder: holderFor(state.id, entry.key),
      instance: { ...entry.key },
    })
    draft.changed = true
    return false
  }
  launchNewAttempt(state, draft, entry, meta)
  return true
}

// ─── Event application ───────────────────────────────────────────────────────

const applyReport = (
  plan: Plan,
  state: ExtendedRunState,
  draft: Draft,
  now: number,
  entry: InstanceEntry,
  job: PlanJob,
  report: JobReport,
): void => {
  const attempt = (entry.state._tag === "Attempting" ? entry.state.attempt : undefined) as
    | AttemptId
    | undefined
  const meta = metaOf(draft, entry.key)
  if (meta.cancelAt !== undefined) {
    // Decision: a report that arrives after cancel was requested still lands,
    // but the instance finishes cancelled — the operator's decision wins over
    // a racy success, and an acked cancel never escalates to Unknown.
    if (attempt !== undefined) destroy(draft, entry.key, attempt)
    finishEntry(draft, plan, state, entry, "cancelled", { ...report.outputs }, attempt, undefined)
    return
  }
  if (report.status === "cancelled") {
    if (attempt !== undefined) destroy(draft, entry.key, attempt)
    finishEntry(draft, plan, state, entry, "cancelled", { ...report.outputs }, attempt, undefined)
    return
  }
  // Only unconditional steps owe an output: one that was skipped has none, and readers see Absent.
  const programIds = job.continueOnError ? [] : job.steps.filter((s) => s._tag === "Program" && isDefaultWhen(s.when)).map((s) => s.id as string)
  if (report.status === "success") {
    // Decision: the reducer validates reported Program outputs for presence
    // only (schema validation is the server's). A successful report missing a
    // Program step's output is coerced to failure. Failed reports keep
    // whatever partial outputs they have (the job died early).
    const missing = programIds.filter((id) => !(id in report.outputs))
    if (missing.length > 0) {
      if (attempt !== undefined) destroy(draft, entry.key, attempt)
      finishEntry(draft, plan, state, entry, "failure", { ...report.outputs }, attempt, undefined)
      return
    }
    if (attempt !== undefined) destroy(draft, entry.key, attempt)
    finishEntry(draft, plan, state, entry, "success", { ...report.outputs }, attempt, undefined)
    return
  }
  // failure | timed-out: timed-out is a failure for retry purposes (it has no
  // Finished status of its own).
  if (job.effect._tag === "Restartable") {
    const meta = metaOf(draft, entry.key)
    const tag = report.failure?.tag
    // A flaky test is not a reason to wait long: same backoff, capped at 2 s. One per instance; after it, the
    // ordinary failure retries below decide.
    if (tag === "Flaky" && meta.flakyUsed < 1) {
      if (attempt !== undefined) destroy(draft, entry.key, attempt)
      const number = entry.state._tag === "Attempting" ? entry.state.number : meta.nextAttempt - 1
      const failed = entry.state._tag === "Attempting" ? entry.state.attempt : attempt
      entry.state = {
        _tag: "Attempting",
        attempt: attempt ?? attemptIdFor(state.id, entry.key.job, entry.key.key, number),
        number,
        state: { _tag: "Lost", reason: "retry-backoff", afterClaim: true },
      }
      // Re-read meta: destroy() above already marked this attempt.
      const fresh = metaOf(draft, entry.key)
      setMeta(draft, entry.key, {
        ...fresh,
        flakyUsed: 1,
        // The retry reruns only the files that held a failing test; the server maps them from this attempt's JUnit.
        flakyFrom: failed,
        retryAt: now + Math.min(job.effect.backoffMillis, 2_000),
        pendingOutputs: { ...report.outputs },
      })
      draft.changed = true
      return
    }
    const tagMatch =
      job.effect.retryTags.length === 0 || (tag !== undefined && job.effect.retryTags.includes(tag))
    if (tagMatch && meta.failuresUsed < job.effect.failureRetries) {
      if (attempt !== undefined) destroy(draft, entry.key, attempt)
      const number = entry.state._tag === "Attempting" ? entry.state.number : meta.nextAttempt - 1
      entry.state = {
        _tag: "Attempting",
        attempt: attempt ?? attemptIdFor(state.id, entry.key.job, entry.key.key, number),
        number,
        state: { _tag: "Lost", reason: "retry-backoff", afterClaim: true },
      }
      // Re-read meta: destroy() above already marked this attempt.
      const fresh = metaOf(draft, entry.key)
      setMeta(draft, entry.key, {
        ...fresh,
        failuresUsed: fresh.failuresUsed + 1,
        // An ordinary failure retry is not a flaky one: it reruns the whole shard.
        flakyFrom: undefined,
        retryAt: now + job.effect.backoffMillis,
        pendingOutputs: { ...report.outputs },
      })
      draft.changed = true
      return
    }
  }
  if (attempt !== undefined) destroy(draft, entry.key, attempt)
  finishEntry(draft, plan, state, entry, "failure", { ...report.outputs }, attempt, undefined)
}

const applyLaunchFailed = (
  plan: Plan,
  state: ExtendedRunState,
  draft: Draft,
  now: number,
  entry: InstanceEntry,
  job: PlanJob,
  attempt: string,
  kind: string,
  waitMillis?: number,
): void => {
  const meta = metaOf(draft, entry.key)
  if (kind === "full") {
    // Other jobs end sooner or later, so this one waits as long as that takes. No machine was asked for, so the same
    // attempt is launched again: hours of waiting leave nothing behind. A cancel ends the wait. The Hub owns the
    // order; `waitMillis` is only the fallback for an offer it lost.
    setMeta(draft, entry.key, { ...metaOf(draft, entry.key), launchFailSince: undefined, retryAt: now + (waitMillis ?? LAUNCH_BACKOFF_MILLIS) })
    if (entry.state._tag === "Attempting") entry.state = { _tag: "Attempting", attempt: entry.state.attempt, number: entry.state.number, state: { _tag: "Lost", reason: kind, afterClaim: false } }
    draft.changed = true
    return
  }
  // A failed launch may still have started a machine (lost reply). It is destroyed, and the retry is a new attempt
  // id: the old one is no longer current, so a late claim from it is refused before any user code starts.
  // Not counted as an infrastructure retry; bounded by ten minutes from the first failure since the last claim.
  destroy(draft, entry.key, attempt)
  if (kind !== "rejected") {
    const since = meta.launchFailSince ?? now
    if (now - since >= LAUNCH_RETRY_WINDOW_MILLIS) {
      finishEntry(draft, plan, state, entry, meta.cancelAt === undefined ? "failure" : "cancelled", { ...(meta.pendingOutputs ?? {}) }, attempt as AttemptId, undefined)
      return
    }
    // The job's own backoff (30 s by default) is for re-running a job that failed. A launch that could not start yet
    // (a workspace being saved, a toolchain being built) asks again soon; only a rate limit waits as long as the job says.
    // A queued capacity wait uses its fallback instead: the Hub offers sooner, and a 2 s ask of every run is the
    // unordered queue this replaces.
    const backoff = kind === "rate-limited" ? Math.max(LAUNCH_BACKOFF_MILLIS, job.effect._tag === "Restartable" ? job.effect.backoffMillis : 0) : (waitMillis ?? LAUNCH_BACKOFF_MILLIS)
    const immediate = meta.launchFailSince === undefined && (kind === "ambiguous" || kind === "snapshot-gone")
    setMeta(draft, entry.key, { ...metaOf(draft, entry.key), launchFailSince: since, retryAt: immediate ? now : now + backoff })
    if (entry.state._tag === "Attempting") {
      entry.state = { _tag: "Attempting", attempt: entry.state.attempt, number: entry.state.number, state: { _tag: "Lost", reason: kind, afterClaim: false } }
    }
    draft.changed = true
    return
  }
  // rejected (and any unknown kind): fail closed. A rejected launch would fail
  // again, so it does not consume failure retries.
  finishEntry(draft, plan, state, entry, "failure", {}, attempt as AttemptId, undefined)
}

// ─── Time-driven transitions ─────────────────────────────────────────────────

const driveTime = (
  plan: Plan,
  state: ExtendedRunState,
  draft: Draft,
  now: number,
): void => {
  for (const entry of draft.instances) {
    const s = entry.state
    const meta = metaOf(draft, entry.key)
    if (s._tag === "LookingUp") {
      if (meta.lookupSince !== undefined && now - meta.lookupSince >= LOOKUP_MILLIS) {
        // Decision: a Lookup that never answers is a miss. Fall through to
        // the normal chain in the scheduling pass, and do not look up again.
        // The key is kept for a later Remember.
        setMeta(draft, entry.key, { ...meta, lookupSince: undefined, lookupDone: true })
        entry.state = { _tag: "Blocked" }
        draft.changed = true
      }
      continue
    }
    if (s._tag !== "Attempting") continue
    const job = findJob(plan, state, entry.key.job)
    const sub = s.state._tag
    if (sub === "Lost") {
      // Pending failure-retry backoff due. A cancel during the wait finishes
      // immediately (see CancelRequested), so cancelAt is unset here; guard
      // anyway and finish rather than relaunch a cancelled instance.
      if (meta.cancelAt !== undefined) {
        setMeta(draft, entry.key, { ...metaOf(draft, entry.key), retryAt: undefined, pendingOutputs: undefined })
        finishEntry(draft, plan, state, entry, "cancelled", {}, s.attempt, undefined)
        destroy(draft, entry.key, s.attempt)
        continue
      }
      if (meta.retryAt !== undefined && now >= meta.retryAt) {
        if (job === undefined) continue
        if (s.state._tag === "Lost" && s.state.reason === "full") {
          setMeta(draft, entry.key, { ...metaOf(draft, entry.key), retryAt: undefined })
          entry.state = { _tag: "Attempting", attempt: s.attempt, number: s.number, state: { _tag: "Intended" } }
          draft.commands.push({ _tag: "Launch", attempt: s.attempt, instance: { ...entry.key } })
          draft.changed = true
          continue
        }
        launchNewAttempt(state, draft, entry, metaOf(draft, entry.key))
      }
      continue
    }
    if (sub === "Intended") {
      // Decision: a cancel of a not-yet-claimed attempt still waits out the
      // ack window (uniform with the crash table). The claim reply may have
      // been lost while the runner proceeds, so immediate `cancelled` would
      // be unsound for Once. Destroy now (idempotent; covers an in-flight
      // Launch), finish when the window lapses.
      if (meta.cancelAt !== undefined && now - meta.cancelAt >= CANCEL_ACK_MILLIS) {
        destroy(draft, entry.key, s.attempt)
        if (job !== undefined && job.effect._tag === "Once") {
          entry.state = { _tag: "Unknown", attempt: s.attempt, since: now }
          draft.changed = true
        } else {
          finishEntry(draft, plan, state, entry, "cancelled", {}, s.attempt, undefined)
        }
        continue
      }
      continue
    }
    if (sub === "Reported") continue // never persisted; ignore defensively
    if (sub === "Launched") {
      // Cancel ack window first: a cancelled instance must never be resurrected
      // by the unclaimed relaunch below.
      if (meta.cancelAt !== undefined && now - meta.cancelAt >= CANCEL_ACK_MILLIS) {
        destroy(draft, entry.key, s.attempt)
        if (job !== undefined && job.effect._tag === "Once") {
          entry.state = { _tag: "Unknown", attempt: s.attempt, since: now }
          draft.changed = true
        } else {
          finishEntry(draft, plan, state, entry, "cancelled", {}, s.attempt, undefined)
        }
        continue
      }
      // Unclaimed window: destroy and relaunch with a new attempt id, even for
      // Once (nothing could have run before the claim). A pending cancel is
      // carried onto the new attempt.
      const launchedAt = draft.launchedAt[s.attempt]
      if (launchedAt !== undefined && now - launchedAt >= UNCLAIMED_MILLIS) {
        const cancelled = meta.cancelAt !== undefined
        destroy(draft, entry.key, s.attempt)
        launchNewAttempt(state, draft, entry, metaOf(draft, entry.key))
        if (cancelled) {
          const cur = entry.state
          if (cur._tag === "Attempting") {
            setMeta(draft, entry.key, { ...metaOf(draft, entry.key), cancelAt: now })
            draft.commands.push({ _tag: "Cancel", attempt: cur.attempt })
          }
        }
      }
      continue
    }
    // Claimed: the guards below narrow `s.state` to Claimed.
    if (sub !== "Claimed") continue
    if (s.state._tag !== "Claimed") continue
    const claimedAt = s.state.at
    if (meta.cancelAt !== undefined && now - meta.cancelAt >= CANCEL_ACK_MILLIS) {
      destroy(draft, entry.key, s.attempt)
      if (job !== undefined && job.effect._tag === "Once") {
        // Decision: follow the crash table exactly — a cancelled Once with
        // no ack becomes Unknown (it may have run), never silently
        // cancelled, even if the claim reply was lost.
        entry.state = { _tag: "Unknown", attempt: s.attempt, since: now }
        draft.changed = true
      } else {
        finishEntry(draft, plan, state, entry, "cancelled", {}, s.attempt, undefined)
      }
      continue
    }
    // Job deadline.
    if (job !== undefined && now >= deadlineOf(job, draft.grants[entry.key.job], claimedAt)) {
      // Decision: at the deadline the attempt is over. Restartable finishes
      // as failure (no retry: the deadline is absolute, and the platform
      // enforces it too); Once becomes Unknown with the lock kept.
      destroy(draft, entry.key, s.attempt)
      if (job.effect._tag === "Once") {
        entry.state = { _tag: "Unknown", attempt: s.attempt, since: now }
        draft.changed = true
      } else {
        finishEntry(draft, plan, state, entry, "failure", {}, s.attempt, undefined)
      }
    }
  }
}

// ─── Scheduling: expansion, fail-fast, readiness ─────────────────────────────

const tryExpandMatrix = (
  plan: Plan,
  state: ExtendedRunState,
  draft: Draft,
  ctx: StepCtx,
  view: RunState,
  job: PlanJob,
): void => {
  if (job.matrix === undefined) return
  if (instancesOf(draft.instances, job.id as string).length > 0) return
  if (draft.runCancelled) {
    // Decision: a run-level cancel ends what never started as cancelled, not
    // failed. `over` reads Absent once its producer is cancelled, and failing
    // the job over that would turn a cancellation into a run failure.
    draft.instances.push({
      key: { job: job.id, key: "" },
      state: { _tag: "Finished", status: "cancelled", outputs: {} },
    })
    draft.changed = true
    return
  }
  const over = safeEvaluate(ctx, job.matrix.over, toEvaluateEnv(plan, view, undefined, ctx.files, undefined, ctx.timings))
  const elements = asArray(over)
  if (elements === undefined) {
    // Decision: a Value that is not an array is author error: fail once the
    // needs are terminal (waiting cannot fix the type). Absent means the
    // producer has not delivered (yet, or ever): wait for terminal needs,
    // then behave exactly like a plain job with this needs/when rule —
    // skipped when the rule fails — and fail only what would have proceeded
    // (an unexpandable `over` with no dependency to blame).
    if (over._tag === "Value") {
      if (needsTerminal(draft.instances, job)) {
        draft.instances.push({
          key: { job: job.id, key: "" },
          state: { _tag: "Finished", status: "failure", outputs: {} },
        })
        draft.changed = true
      }
      return
    }
    if (!needsTerminal(draft.instances, job)) return
    const ready = readinessOf(ctx, view, plan, state, draft.instances, job, undefined)
    if (!ready.proceed && ready.wait) return
    draft.instances.push({
      key: { job: job.id, key: "" },
      state: { _tag: "Finished", status: ready.proceed ? "failure" : "skipped", outputs: {} },
    })
    draft.changed = true
    return
  }
  if (elements.length > job.matrix.max) {
    draft.instances.push({
      key: { job: job.id, key: "" },
      state: { _tag: "Finished", status: "failure", outputs: {} },
    })
    draft.changed = true
    return
  }
  const seen = new Set<string>()
  const keys: Array<string> = []
  for (const el of elements) {
    const k = asString(safeEvaluate(ctx, job.matrix.key, toEvaluateEnv(plan, view, el, ctx.files, undefined, ctx.timings)))
    if (k === undefined || k === "" || seen.has(k)) {
      // Decision: duplicate, empty, or absent keys fail the whole job: keys
      // are identity, and guessing would corrupt reuse and status.
      draft.instances.push({
        key: { job: job.id, key: "" },
        state: { _tag: "Finished", status: "failure", outputs: {} },
      })
      draft.changed = true
      return
    }
    seen.add(k)
    keys.push(k)
  }
  elements.forEach((el, i) => {
    const key: InstanceKey = { job: job.id, key: keys[i] as string }
    draft.instances.push({ key, state: { _tag: "Blocked" } })
    setMeta(draft, key, { ...emptyMeta(), element: el })
  })
  draft.changed = true
}

const applyFailFast = (
  draft: Draft,
  plan: Plan,
  state: ExtendedRunState,
  job: PlanJob,
  now: number,
): void => {
  if (job.matrix === undefined || !job.matrix.failFast) return
  const entries = instancesOf(draft.instances, job.id as string)
  const failed = entries.some((e) => e.state._tag === "Finished" && e.state.status === "failure")
  if (!failed) return
  for (const e of entries) {
    const s = e.state
    if (s._tag === "Blocked" || s._tag === "LookingUp") {
      const meta = metaOf(draft, e.key)
      setMeta(draft, e.key, {
        ...meta,
        lookupSince: undefined,
        lookupKey: undefined,
      })
      e.state = { _tag: "Finished", status: "skipped", outputs: {} }
      draft.changed = true
    } else if (
      s._tag === "Attempting" &&
      (s.state._tag === "Intended" || s.state._tag === "Launched" || s.state._tag === "Claimed")
    ) {
      const meta = metaOf(draft, e.key)
      if (meta.cancelAt === undefined) {
        // Same as CancelRequested: Destroy now only pre-claim; the ack window
        // finishes the instance (driveTime).
        setMeta(draft, e.key, { ...meta, cancelAt: now })
        draft.commands.push({ _tag: "Cancel", attempt: s.attempt })
        if (s.state._tag === "Intended") destroy(draft, e.key, s.attempt)
        draft.changed = true
      }
    } else if (s._tag === "Attempting" && s.state._tag === "Lost") {
      const meta = metaOf(draft, e.key)
      destroy(draft, e.key, s.attempt)
      finishEntry(
        draft,
        plan,
        state,
        e,
        "failure",
        { ...(meta.pendingOutputs ?? {}) },
        s.attempt,
        undefined,
      )
    }
  }
}

const schedule = (
  plan: Plan,
  state: ExtendedRunState,
  draft: Draft,
  ctx: StepCtx,
  now: number,
): void => {
  const pipeline = findPipeline(plan, state.pipeline)
  if (pipeline === undefined) return
  for (const job of pipeline.jobs) {
    tryExpandMatrix(plan, state, draft, ctx, viewOf(state, draft), job)
  }
  for (const job of pipeline.jobs) {
    applyFailFast(draft, plan, state, job, now)
  }
  for (const job of pipeline.jobs) {
    const entries = instancesOf(draft.instances, job.id as string)
    let active = entries.filter(
      (e) =>
        e.state._tag === "Attempting" &&
        (e.state.state._tag === "Intended" ||
          e.state.state._tag === "Launched" ||
          e.state.state._tag === "Claimed"),
    ).length
    const concurrency = job.matrix?.concurrency
    for (const entry of entries) {
      if (entry.state._tag !== "Blocked") continue
      const r = readinessOf(ctx, viewOf(state, draft), plan, state, draft.instances, job, metaOf(draft, entry.key).element)
      if (!r.proceed) {
        if (!r.wait) {
          entry.state = { _tag: "Finished", status: "skipped", outputs: {} }
          draft.changed = true
        }
        continue
      }
      if (concurrency !== undefined && active >= concurrency) continue
      const grant = draft.grants[job.id as string]
      if (grant === undefined) continue
      if (advanceBlocked(plan, state, draft, ctx, now, entry, job, grant, viewOf(state, draft))) {
        active++
      }
    }
  }
}

// ─── Public API ──────────────────────────────────────────────────────────────

/** Initial state: planning, no grants, no instances. `Planned` fills in the
 *  rest. `event`/`inputs` are the Expr `Event`/`Input` namespaces (absent keys
 *  are Absent); `plan` is a placeholder until admission fixes the digest. */
export const initial = (args: {
  readonly run: RunId
  readonly pipeline: string
  readonly event: Record<string, Schema.Json>
  readonly inputs: Record<string, Schema.Json>
}): ExtendedRunState => ({
  id: args.run,
  plan: "" as PlanDigest,
  phase: "planning",
  grants: {},
  images: {},
  instances: [],
  event: { ...args.event },
  inputs: { ...args.inputs },
  pipeline: args.pipeline,
  seq: 0,
  extra: emptyExtra(),
})

/** Verdict of a run: pending until every instance is Finished. Failures and
 *  cancellations fail unless their job has continueOnError; an all-skipped run
 *  fails unless the pipeline says whenNothingRuns: "pass". */
export const verdictOf = (plan: Plan, state: ExtendedRunState): "success" | "failure" | "pending" => {
  if (state.phase === "rejected") return "failure"
  if (state.phase !== "done") {
    const allDone =
      state.instances.length > 0 && state.instances.every((e) => e.state._tag === "Finished")
    if (!allDone) return "pending"
  }
  const pipeline = findPipeline(plan, state.pipeline)
  const bad = state.instances.some((e) => {
    if (e.state._tag !== "Finished") return true
    if (e.state.status === "success" || e.state.status === "skipped") return false
    const job = pipeline?.jobs.find((j) => j.id === e.key.job)
    if (job !== undefined && job.continueOnError) return false
    return true
  })
  if (bad) return "failure"
  const allSkipped =
    state.instances.length === 0 || state.instances.every((e) => e.state._tag === "Finished" && e.state.status === "skipped")
  if (allSkipped && pipeline?.whenNothingRuns !== "pass") return "failure"
  return "success"
}

export const step = (
  plan: Plan,
  state: ExtendedRunState,
  event: RunInput,
  now: number,
  ctx: StepCtx,
): { readonly state: ExtendedRunState; readonly commands: ReadonlyArray<Command> } => {
  const draft: Draft = toDraft(state)

  if (event._tag !== "Tick") {
    applyEvent(plan, state, draft, ctx, now, event)
  }
  driveTime(plan, state, draft, now)
  schedule(plan, state, draft, ctx, now)

  // Phase: planning until Planned/PlanFailed; rejected sticks; done when every
  // instance is Finished (even zero: verdict then applies whenNothingRuns);
  // waiting-for-person when an approval is outstanding, else active.
  if (draft.phase === "planning") {
    // unchanged
  } else if (draft.phase === "rejected") {
    // unchanged
  } else if (
    draft.instances.length > 0 &&
    draft.instances.every((e) => e.state._tag === "Finished")
  ) {
    if (draft.phase !== "done") {
      draft.phase = "done"
      draft.changed = true
    }
  } else if (draft.instances.length === 0) {
    if (draft.phase !== "done") {
      draft.phase = "done"
      draft.changed = true
    }
  } else if (draft.instances.some((e) => e.state._tag === "AwaitingApproval")) {
    if (draft.phase !== "waiting-for-person") {
      draft.phase = "waiting-for-person"
      draft.changed = true
    }
  } else if (draft.phase !== "active") {
    draft.phase = "active"
    draft.changed = true
  }

  const next: ExtendedRunState = {
    ...state,
    instances: draft.instances.map((e) => ({ key: e.key, state: e.state })),
    phase: draft.phase,
    grants: draft.grants,
    plan: draft.planDigest,
    seq: state.seq + 1,
    extra: { instances: draft.metas, launchedAt: draft.launchedAt, runCancelled: draft.runCancelled },
  }

  const commands: Array<Command> = [...draft.commands]
  const wake = nextWake(plan, next, now)
  if (wake !== null) commands.push({ _tag: "WakeAt", at: wake })
  if (draft.changed) commands.push({ _tag: "Publish", view: { seq: next.seq, run: next.id } })
  return { state: next, commands }
}

// ─── Event application (single dispatch) ─────────────────────────────────────

const applyEvent = (
  plan: Plan,
  state: ExtendedRunState,
  draft: Draft,
  ctx: StepCtx,
  now: number,
  event: Exclude<RunInput, { _tag: "Tick" }>,
): void => {
  switch (event._tag) {
    case "Planned": {
      if (draft.phase !== "planning") return
      draft.planDigest = event.digest
      draft.grants = { ...event.grants }
      draft.phase = "active"
      draft.changed = true
      const pipeline = findPipeline(plan, state.pipeline)
      if (pipeline === undefined) return
      const keep = ("keep" in event ? event.keep : undefined) ?? {}
      const keptFrom = ("keptFrom" in event ? event.keptFrom : undefined) ?? ""
      for (const job of pipeline.jobs) {
        if (job.matrix !== undefined) continue
        const key: InstanceKey = { job: job.id, key: "" }
        const kept = keep[metaKey(key)]
        // A run-level cancel that landed while planning ends what never
        // started as cancelled; kept outputs already ran, so they stand.
        const unstarted: InstanceState = draft.runCancelled
          ? { _tag: "Finished", status: "cancelled", outputs: {} }
          : { _tag: "Blocked" }
        draft.instances.push({
          key,
          state: kept === undefined
            ? unstarted
            : { _tag: "Finished", status: "success", outputs: { ...kept }, reusedFrom: keptFrom },
        })
        setMeta(draft, key, emptyMeta())
      }
      draft.changed = true
      return
    }
    case "PlanFailed": {
      if (draft.phase !== "planning") return
      draft.phase = "rejected"
      draft.changed = true
      return
    }
    case "Approved": {
      const entry = findEntry(draft, event.instance)
      if (entry === undefined || entry.state._tag !== "AwaitingApproval") return
      // Decision: approvals bind to plan digest + instance; a stale approval
      // (different digest) is ignored, never applied.
      if (event.plan !== draft.planDigest) return
      const meta = metaOf(draft, entry.key)
      setMeta(draft, entry.key, { ...meta, approvedBy: event.by })
      entry.state = { _tag: "Blocked" }
      draft.changed = true
      return
    }
    case "LookedUp": {
      const entry = findEntry(draft, event.instance)
      if (entry === undefined || entry.state._tag !== "LookingUp") return
      const meta = metaOf(draft, entry.key)
      if (meta.lookupKey === undefined || event.key !== meta.lookupKey) return
      if (event.hit._tag === "Some") {
        const { run, outputs } = event.hit.value
        setMeta(draft, entry.key, { ...meta, lookupSince: undefined, lookupKey: undefined })
        entry.state = {
          _tag: "Finished",
          status: "success",
          outputs: { ...outputs },
          reusedFrom: run,
        }
        draft.changed = true
        return
      }
      // Miss: fall through to the normal chain via Blocked; the scheduler
      // picks it up in the same step call. The miss is recorded so the
      // scheduler runs the job instead of looking up again. The key is kept
      // so a later success can Remember under it.
      setMeta(draft, entry.key, { ...meta, lookupSince: undefined, lookupDone: true })
      entry.state = { _tag: "Blocked" }
      draft.changed = true
      return
    }
    case "LockGranted": {
      const entry = findEntry(draft, event.instance)
      if (entry === undefined || entry.state._tag !== "AwaitingLock") return
      const meta = metaOf(draft, entry.key)
      setMeta(draft, entry.key, { ...meta, lockHeld: true })
      entry.state = { _tag: "Blocked" }
      draft.changed = true
      // Locks serialize launches: go through the scheduler so matrix
      // concurrency still applies (harmless for Once, which is never matrix).
      return
    }
    case "Launched": {
      const entry = findByAttempt(draft, event.attempt as string)
      if (entry === undefined || entry.state._tag !== "Attempting") return
      // Decision: a late Launched for a non-current attempt is ignored; a
      // duplicate for the current attempt (same sandbox or a twin from a lost
      // reply) keeps the first sandbox — the sweeper reaps the other.
      if (entry.state.state._tag !== "Intended") return
      if (currentAttemptOf(entry) !== (event.attempt as string)) return
      entry.state = {
        _tag: "Attempting",
        attempt: entry.state.attempt,
        number: entry.state.number,
        state: { _tag: "Launched", sandbox: event.sandbox },
      }
      draft.launchedAt[event.attempt as string] = now
      draft.changed = true
      return
    }
    case "LaunchFailed": {
      const entry = findByAttempt(draft, event.attempt as string)
      if (entry === undefined || entry.state._tag !== "Attempting") return
      if (currentAttemptOf(entry) !== (event.attempt as string)) return
      const a = entry.state.state
      // Also from Launched: the machine stopped before it claimed, so nothing ran and waiting gains nothing.
      if (a._tag !== "Intended" && a._tag !== "Launched") return
      const job = findJob(plan, state, entry.key.job)
      if (job === undefined) return
      applyLaunchFailed(plan, state, draft, now, entry, job, event.attempt as string, event.error.kind, "waitMillis" in event ? event.waitMillis : undefined)
      return
    }
    case "CapacityReady": {
      const entry = findEntry(draft, event.instance)
      if (entry === undefined || entry.state._tag !== "Attempting" || entry.state.state._tag !== "Lost") return
      const lost = entry.state.state
      // Only a machine wait comes forward. A failure retry's backoff is not the Hub's to shorten, and a repeated offer
      // for an attempt already running changes nothing.
      if (lost.reason !== "full" && lost.reason !== "capacity") return
      const meta = metaOf(draft, entry.key)
      if (meta.retryAt === undefined) return
      // Setting the due time to now lets driveTime relaunch in this same pass.
      setMeta(draft, entry.key, { ...meta, retryAt: now })
      draft.changed = true
      return
    }
    case "Claimed": {
      const entry = findByAttempt(draft, event.attempt as string)
      if (entry === undefined || entry.state._tag !== "Attempting") return
      if (currentAttemptOf(entry) !== (event.attempt as string)) return
      const a = entry.state.state
      // Decision: accept a claim from Intended too (Launched reply lost). The
      // claim is the point of no return; the sandbox id is not needed for
      // Destroy (keyed by attempt).
      if (a._tag !== "Intended" && a._tag !== "Launched") return
      entry.state = {
        _tag: "Attempting",
        attempt: entry.state.attempt,
        number: entry.state.number,
        state: { _tag: "Claimed", at: now, leaseUntil: event.leaseUntil },
      }
      if (draft.launchedAt[event.attempt as string] === undefined) {
        draft.launchedAt[event.attempt as string] = now
      }
      setMeta(draft, entry.key, { ...metaOf(draft, entry.key), launchFailSince: undefined })
      draft.changed = true
      return
    }
    case "Reported": {
      const entry = findByAttempt(draft, event.attempt as string)
      if (entry === undefined) return
      const s = entry.state
      if (s._tag === "Unknown" && s.attempt === (event.attempt as string)) {
        // Decision: a late report for an Unknown attempt is stored as
        // evidence (lateReport) and never applied.
        entry.state = { ...s, lateReport: event.report as unknown as Schema.Json }
        draft.changed = true
        return
      }
      if (s._tag !== "Attempting" || s.attempt !== (event.attempt as string)) return
      if (s.state._tag !== "Claimed") return
      const job = findJob(plan, state, entry.key.job)
      if (job === undefined) return
      applyReport(plan, state, draft, now, entry, job, event.report)
      return
    }
    case "LeaseExpired": {
      const entry = findByAttempt(draft, event.attempt as string)
      if (entry === undefined || entry.state._tag !== "Attempting") return
      if (currentAttemptOf(entry) !== (event.attempt as string)) return
      const a = entry.state.state
      if (a._tag !== "Claimed") return
      const job = findJob(plan, state, entry.key.job)
      if (job === undefined) return
      // Decision: lease rows exactly as the crash table. Running (or an
      // unexpired deadline): keep waiting. Stopped/absent + Restartable: Lost
      // + new attempt up to infrastructureRetries, else failure. Once:
      // Unknown, lock kept (no Destroy: the orphan may still run; the
      // platform deadline ends it).
      if (event.liveness === "running") return
      if (job.effect._tag === "Once") {
        entry.state = { _tag: "Unknown", attempt: entry.state.attempt, since: now }
        draft.changed = true
        return
      }
      const meta = metaOf(draft, entry.key)
      if (meta.cancelAt !== undefined) {
        // The machine died while being cancelled: that is the cancellation.
        destroy(draft, entry.key, entry.state.attempt)
        finishEntry(draft, plan, state, entry, "cancelled", {}, entry.state.attempt, undefined)
        return
      }
      if (meta.infraUsed < job.effect.infrastructureRetries) {
        const cancelled = meta.cancelAt !== undefined
        destroy(draft, entry.key, entry.state.attempt)
        setMeta(draft, entry.key, { ...metaOf(draft, entry.key), infraUsed: meta.infraUsed + 1 })
        launchNewAttempt(state, draft, entry, metaOf(draft, entry.key))
        if (cancelled) {
          const cur = entry.state
          if (cur._tag === "Attempting") {
            setMeta(draft, entry.key, { ...metaOf(draft, entry.key), cancelAt: now })
            draft.commands.push({ _tag: "Cancel", attempt: cur.attempt })
          }
        }
        return
      }
      destroy(draft, entry.key, entry.state.attempt)
      finishEntry(draft, plan, state, entry, "failure", {}, entry.state.attempt, undefined)
      return
    }
    case "CancelRequested": {
      if (event.instance === undefined && !draft.runCancelled) {
        // Unexpanded matrix jobs have no instances to finish below; the
        // scheduler reads this flag to end them as cancelled instead.
        draft.runCancelled = true
        draft.changed = true
      }
      const targets =
        event.instance === undefined
          ? draft.instances.filter((e) => e.state._tag !== "Finished")
          : (() => {
              const one = findEntry(draft, event.instance as InstanceKey)
              return one !== undefined && one.state._tag !== "Finished" ? [one] : []
            })()
      for (const entry of targets) {
        const s = entry.state
        const meta = metaOf(draft, entry.key)
        switch (s._tag) {
          case "Attempting": {
            const sub = s.state._tag
            if (sub === "Launched" || sub === "Intended") {
              // Nothing ran: a claim is granted only through this state, so a later one is refused. True for Once too.
              destroy(draft, entry.key, s.attempt)
              finishEntry(draft, plan, state, entry, "cancelled", {}, s.attempt, undefined)
            } else if (sub === "Claimed") {
              if (meta.cancelAt === undefined) {
                setMeta(draft, entry.key, { ...meta, cancelAt: now })
                draft.commands.push({ _tag: "Cancel", attempt: s.attempt })
                draft.changed = true
              }
            } else if (sub === "Lost") {
              setMeta(draft, entry.key, { ...meta, retryAt: undefined, pendingOutputs: undefined })
              finishEntry(draft, plan, state, entry, "cancelled", {}, s.attempt, undefined)
              destroy(draft, entry.key, s.attempt)
            }
            break
          }
          case "Unknown": {
            // Only `Resolved` ends an unknown deploy. Its process may still be running, and killing it half way
            // is worse than leaving it, so a cancel changes nothing here.
            break
          }
          case "Blocked":
          case "LookingUp":
          case "AwaitingApproval":
          case "AwaitingLock": {
            finishEntry(draft, plan, state, entry, "cancelled", {}, undefined, undefined)
            break
          }
          case "Finished": {
            break
          }
        }
      }
      return
    }
    case "Resolved": {
      const entry = findEntry(draft, event.instance)
      // Decision: only Unknown -> Finished, only by a person (this event).
      // Anything else is ignored.
      if (entry === undefined || entry.state._tag !== "Unknown") return
      const s = entry.state
      const outputs = lateReportOutputs(s.lateReport)
      destroy(draft, entry.key, s.attempt)
      setMeta(draft, entry.key, { ...metaOf(draft, entry.key), resolvedBy: event.by })
      finishEntry(draft, plan, state, entry, event.as, outputs, s.attempt, undefined)
      const after = metaOf(draft, entry.key)
      setMeta(draft, entry.key, { ...after, resolvedBy: event.by })
      return
    }
    case "Rejected": {
      const entry = findEntry(draft, event.instance as InstanceKey)
      // Decision: only AwaitingApproval can be rejected (gate denial,
      // unknown environment, 409/422 from GitHub). Anything else is ignored.
      if (entry === undefined || entry.state._tag !== "AwaitingApproval") return
      finishEntry(draft, plan, state, entry, "failure", {}, undefined, undefined)
      return
    }
  }
}

const lateReportOutputs = (lateReport: Schema.Json | undefined): Record<string, Schema.Json> => {
  if (lateReport === undefined || lateReport === null || typeof lateReport !== "object") return {}
  if (Array.isArray(lateReport)) return {}
  const outputs = (lateReport as Record<string, Schema.Json>)["outputs"]
  if (outputs === undefined || outputs === null || typeof outputs !== "object" || Array.isArray(outputs)) {
    return {}
  }
  return { ...(outputs as Record<string, Schema.Json>) }
}
