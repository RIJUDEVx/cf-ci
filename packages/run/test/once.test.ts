import { describe, expect, it } from "vitest"
import type { AttemptId, RunEvent } from "@cf-ci/plan"
import { step } from "../src/index.ts"
import type { ExtendedRunState } from "../src/index.ts"
import {
  apply,
  boot,
  destroys,
  instanceState,
  keyOf,
  launchAttempts,
  launchError,
  lit,
  makeJob,
  onceEffect,
  report,
  digest,
  tags,
} from "./helper.ts"

/**
 * `Job.once` failure modes, most destructive first:
 * 1. Two claims accepted for one instance (or a launch after a claim): two deploys run.
 * 2. The lock released while user code may still run (a ReleaseLock while Claimed or
 *    Unknown, or two releases for one holder): the next deploy starts into the running one.
 * 3. A late report applied to an Unknown attempt: the person's verdict is overridden.
 * 4. A Finished success with no report and no Resolved: a deploy "passed" that never ran.
 * 5. A dependant running while its Once need is Unknown: downstream acts on an unknown deploy.
 * 6. A launch without a prior lock grant: run-once without the once.
 * 7. A granted lock never released at Finished: every later deploy waits forever.
 * 8. A stale, duplicate or out-of-order event changing state or emitting a transition
 *    command: replays corrupt the run.
 *
 * The property driver below feeds random event sequences (claims, reports, lease
 * expiries, cancels, resolves, ticks, replays) to one Once instance plus a
 * dependent, and asserts every invariant after every step. The explicit tests
 * pin the crash-table rows the properties sample only rarely.
 */

/** Deterministic PRNG (mulberry32). Local: the run package has no random source. */
const mulberry32 = (seed: number): (() => number) => {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const SHIP = "ship"
const SMOKE = "smoke"
const shipKey = () => keyOf(SHIP)

type StepEvent = RunEvent | { readonly _tag: "Tick" }

interface Hist {
  claims: Map<string, Set<string>>
  launches: Array<string>
  destroys: Map<string, number>
  rejectedLaunches: Set<string>
  releases: Map<string, number>
  acquires: Map<string, number>
  reportedSuccess: Set<string>
  resolvedSuccess: Set<string>
  granted: Set<string>
  shipSuccessSeen: boolean
  past: Array<RunEvent>
}

const isShipAttempt = (attempt: string): boolean => attempt.startsWith("run1.ship.")

const LAUNCH_FAILURE_KINDS = ["capacity", "rate-limited", "rejected", "ambiguous", "snapshot-gone"] as const

const drive = (seed: number, withEnvironment: boolean): void => {
  const rng = mulberry32(seed)
  const ship = makeJob(SHIP, {
    effect: onceEffect(withEnvironment ? { lock: lit("deploy-prod"), environment: "production" } : { lock: lit("deploy-prod") }),
  })
  const smoke = makeJob(SMOKE, { needs: [SHIP] })
  const booted = boot([ship, smoke], { run: "run1" })
  const plan = booted.plan
  const ctx = booted.ctx
  let state = booted.state
  let now = 0
  let stepIndex = 0
  const hist: Hist = {
    claims: new Map(),
    launches: [],
    destroys: new Map(),
    rejectedLaunches: new Set(),
    releases: new Map(),
    acquires: new Map(),
    reportedSuccess: new Set(),
    resolvedSuccess: new Set(),
    granted: new Set(),
    shipSuccessSeen: false,
    past: [],
  }

  const claimsOf = (key: string): Set<string> => {
    let set = hist.claims.get(key)
    if (set === undefined) {
      set = new Set()
      hist.claims.set(key, set)
    }
    return set
  }

  const shipStateOf = (s: ExtendedRunState) => s.instances.find((e) => e.key.job === SHIP && e.key.key === "")?.state
  const smokeStateOf = (s: ExtendedRunState) => s.instances.find((e) => e.key.job === SMOKE && e.key.key === "")?.state

  const checkInvariants = (before: ExtendedRunState, after: ExtendedRunState, commands: ReadonlyArray<unknown>): void => {
    const at = `seed ${seed} step ${stepIndex}`
    const shipState = shipStateOf(after)
    const smokeState = smokeStateOf(after)

    for (const [key, attempts] of hist.claims) {
      expect(attempts.size, `${at}: instance ${key} accepted ${attempts.size} claims`).toBeLessThanOrEqual(1)
    }
    for (const [holder, count] of hist.releases) {
      expect(count, `${at}: holder ${holder} released ${count} times`).toBeLessThanOrEqual(1)
    }
    for (const [holder, count] of hist.acquires) {
      expect(count, `${at}: holder ${holder} acquired ${count} times`).toBeLessThanOrEqual(1)
    }
    for (const [attempt, count] of hist.destroys) {
      expect(count, `${at}: attempt ${attempt} destroyed ${count} times`).toBeLessThanOrEqual(1)
    }

    for (const c of commands) {
      const cmd = c as { readonly _tag: string; readonly attempt?: string }
      if (cmd._tag === "ReleaseLock") {
        // A release lands exactly on the transition to Finished, never while running or unknown.
        expect(shipState?._tag, `${at}: ReleaseLock while ${shipState?._tag}`).toBe("Finished")
        expect(shipStateOf(before)?._tag, `${at}: ReleaseLock without a transition`).not.toBe("Finished")
      }
      if (cmd._tag === "Launch" && cmd.attempt !== undefined && isShipAttempt(cmd.attempt)) {
        // No launch after a claim was accepted for the instance: user code may be running.
        expect(claimsOf(SHIP).size, `${at}: launch after claim`).toBe(0)
      }
    }

    if (shipState?._tag === "Finished" && shipState.status === "success") {
      // No success without a report or a person. (No reuse, no kept outputs in this driver.)
      const justified = (shipState.attempt !== undefined && hist.reportedSuccess.has(shipState.attempt)) ||
        hist.resolvedSuccess.has(SHIP)
      expect(justified, `${at}: success with no report or resolve`).toBe(true)
    }
    if (shipState?._tag === "Unknown") {
      // The lock is kept while Unknown, and dependants never run.
      expect(hist.releases.get("run1/ship/") ?? 0, `${at}: lock released while Unknown`).toBe(0)
      const running = smokeState?._tag === "Attempting" ||
        (smokeState?._tag === "Finished" && smokeState.status !== "skipped")
      expect(running, `${at}: dependant ran while need Unknown (${smokeState?._tag})`).toBe(false)
    }
    if (smokeState?._tag === "Finished" && smokeState.status === "success") {
      expect(hist.shipSuccessSeen, `${at}: dependant succeeded with no upstream success`).toBe(true)
    }
    if (shipState?._tag === "Finished" && hist.granted.has(SHIP)) {
      // A granted lock is released exactly once at Finished.
      expect(hist.releases.get("run1/ship/") ?? 0, `${at}: granted lock missing its release`).toBe(1)
    }
    if (shipState?._tag !== "Finished") {
      expect(hist.releases.get("run1/ship/") ?? 0, `${at}: release before Finished`).toBe(0)
    }
  }

  const noteCommands = (commands: ReadonlyArray<unknown>): void => {
    for (const c of commands) {
      const cmd = c as { readonly _tag: string; readonly attempt?: string; readonly holder?: string }
      if (cmd._tag === "Launch" && cmd.attempt !== undefined) hist.launches.push(cmd.attempt)
      if (cmd._tag === "Destroy" && cmd.attempt !== undefined) {
        hist.destroys.set(cmd.attempt, (hist.destroys.get(cmd.attempt) ?? 0) + 1)
      }
      if (cmd._tag === "ReleaseLock" && cmd.holder !== undefined) {
        hist.releases.set(cmd.holder, (hist.releases.get(cmd.holder) ?? 0) + 1)
      }
      if (cmd._tag === "AcquireLock" && cmd.holder !== undefined) {
        hist.acquires.set(cmd.holder, (hist.acquires.get(cmd.holder) ?? 0) + 1)
      }
    }
  }

  const noteEvent = (event: RunEvent, before: ExtendedRunState, after: ExtendedRunState): void => {
    if (event._tag === "Claimed") {
      const entry = shipStateOf(after)
      const wasClaimed = (() => {
        const s = shipStateOf(before)
        return s?._tag === "Attempting" && s.state._tag === "Claimed"
      })()
      if (entry?._tag === "Attempting" && entry.state._tag === "Claimed" && !wasClaimed) {
        claimsOf(SHIP).add(event.attempt as string)
      }
    }
    if (event._tag === "LaunchFailed" && event.error.kind === "rejected") {
      hist.rejectedLaunches.add(event.attempt as string)
    }
    if (event._tag === "Reported" && event.report.status === "success") hist.reportedSuccess.add(event.attempt as string)
    if (event._tag === "Resolved" && event.as === "success") hist.resolvedSuccess.add(SHIP)
    if (event._tag === "LockGranted" && shipStateOf(before)?._tag === "AwaitingLock" && shipStateOf(after)?._tag !== "AwaitingLock") {
      hist.granted.add(SHIP)
    }
    const shipNow = shipStateOf(after)
    if (shipNow?._tag === "Finished" && shipNow.status === "success") hist.shipSuccessSeen = true
  }

  const currentShipAttempt = (): string | undefined => {
    const st = shipStateOf(state)
    if (st?._tag === "Attempting") return st.attempt
    if (st?._tag === "Unknown") return st.attempt
    return undefined
  }

  const smokeEvent = (): StepEvent | undefined => {
    const st = smokeStateOf(state)
    if (st?._tag !== "Attempting") return undefined
    if (st.state._tag === "Intended") return { _tag: "Launched", attempt: st.attempt, sandbox: { id: 2 } }
    if (st.state._tag === "Launched") return { _tag: "Claimed", attempt: st.attempt, leaseUntil: now + 30_000 }
    if (st.state._tag === "Claimed") return { _tag: "Reported", attempt: st.attempt, report: report("success", { v: 1 }) }
    return undefined
  }

  const randomEvent = (): { readonly event: StepEvent; readonly replay: boolean } => {
    const r = rng()
    const shipState = shipStateOf(state)
    // Replays must be harmless: same now (time cannot advance a replay), then instances
    // must be unchanged and no transition command may fire.
    if (hist.past.length > 0 && r < 0.12) {
      return { event: hist.past[Math.floor(rng() * hist.past.length)] as RunEvent, replay: true }
    }
    const smokeNext = smokeEvent()
    if (smokeNext !== undefined && rng() < 0.6) return { event: smokeNext, replay: false }
    let event: StepEvent
    if (shipState?._tag === "AwaitingApproval") {
      event = rng() < 0.8
        ? { _tag: "Approved", instance: shipKey(), by: "op", plan: digest("plan-digest-1") }
        : { _tag: "Approved", instance: shipKey(), by: "op", plan: digest("stale-digest") }
    } else if (shipState?._tag === "AwaitingLock") {
      event = { _tag: "LockGranted", instance: shipKey() }
    } else if (shipState?._tag === "Attempting" && shipState.state._tag === "Intended") {
      const roll = rng()
      if (roll < 0.45) event = { _tag: "Launched", attempt: shipState.attempt, sandbox: { id: 1 } }
      else if (roll < 0.7) event = { _tag: "Claimed", attempt: shipState.attempt, leaseUntil: now + 30_000 }
      else if (roll < 0.8) {
        const kind = LAUNCH_FAILURE_KINDS[Math.floor(rng() * LAUNCH_FAILURE_KINDS.length)] ?? "capacity"
        event = { _tag: "LaunchFailed", attempt: shipState.attempt, error: launchError(kind) }
      } else event = { _tag: "CancelRequested", by: "op", instance: shipKey() }
    } else if (shipState?._tag === "Attempting" && shipState.state._tag === "Launched") {
      const roll = rng()
      if (roll < 0.55) event = { _tag: "Claimed", attempt: shipState.attempt, leaseUntil: now + 30_000 }
      else if (roll < 0.65) event = { _tag: "LaunchFailed", attempt: shipState.attempt, error: launchError("ambiguous") }
      else if (roll < 0.75) event = { _tag: "CancelRequested", by: "op", instance: shipKey() }
      else event = { _tag: "Tick" }
    } else if (shipState?._tag === "Attempting" && shipState.state._tag === "Claimed") {
      const roll = rng()
      if (roll < 0.35) {
        const statuses = ["success", "failure", "cancelled", "timed-out"] as const
        const status = statuses[Math.floor(rng() * statuses.length)] ?? "success"
        event = { _tag: "Reported", attempt: shipState.attempt, report: report(status, { v: 1 }, "boom") }
      } else if (roll < 0.55) {
        const liveness = (["running", "stopped", "absent"] as const)[Math.floor(rng() * 3)] ?? "running"
        event = { _tag: "LeaseExpired", attempt: shipState.attempt, liveness }
      } else if (roll < 0.65) event = { _tag: "CancelRequested", by: "op", instance: shipKey() }
      else event = { _tag: "Tick" }
    } else if (shipState?._tag === "Unknown") {
      const roll = rng()
      if (roll < 0.4) {
        event = {
          _tag: "Reported",
          attempt: shipState.attempt,
          report: report(rng() < 0.5 ? "success" : "failure", { v: 9 }, "boom"),
        }
      } else if (roll < 0.75) {
        event = { _tag: "Resolved", instance: shipKey(), as: rng() < 0.6 ? "success" : "failure", by: "op" }
      } else if (roll < 0.85) event = { _tag: "CancelRequested", by: "op" }
      else event = { _tag: "Tick" }
    } else if (shipState?._tag === "Finished") {
      const finishedAttempt = shipState.attempt
      const roll = rng()
      if (finishedAttempt !== undefined && roll < 0.4) {
        event = { _tag: "Reported", attempt: finishedAttempt, report: report("success", { v: 1 }) }
      } else if (finishedAttempt !== undefined && roll < 0.5) {
        event = { _tag: "Claimed", attempt: finishedAttempt, leaseUntil: now + 1 }
      } else if (roll < 0.6) event = { _tag: "Resolved", instance: shipKey(), as: "success", by: "op" }
      else if (roll < 0.7) event = { _tag: "CancelRequested", by: "op" }
      else event = { _tag: "Tick" }
    } else if (currentShipAttempt() !== undefined && rng() < 0.1) {
      // A stale event for a superseded attempt: the attempt id moved on.
      event = { _tag: "Claimed", attempt: "run1.ship..1" as AttemptId, leaseUntil: now + 1 }
    } else {
      event = { _tag: "Tick" }
    }
    return { event, replay: false }
  }

  noteCommands(booted.commands as ReadonlyArray<unknown>)
  checkInvariants(state, state, [])
  let iterations = 0
  while (state.phase !== "done" && iterations < 800) {
    iterations++
    const { event, replay } = randomEvent()
    const before = state
    if (!replay) now += event._tag === "Tick" ? 1 + Math.floor(rng() * 90_000) : 1
    const result = step(plan, state, event, now, ctx)
    state = result.state
    stepIndex++
    if (replay) {
      // A replayed event at the same instant must change nothing and emit no transition.
      expect(state.instances, `seed ${seed}: replay of ${event._tag} changed instances`).toEqual(before.instances)
      const forbidden = (result.commands as ReadonlyArray<{ readonly _tag: string }>).filter((c) =>
        ["Destroy", "Cancel", "AcquireLock", "ReleaseLock", "Lookup", "Remember"].includes(c._tag),
      )
      expect(forbidden, `seed ${seed}: replay of ${event._tag} emitted transition commands`).toEqual([])
    } else {
      if (event._tag !== "Tick") {
        hist.past.push(event)
        noteEvent(event, before, state)
      }
      noteCommands(result.commands as ReadonlyArray<unknown>)
      checkInvariants(before, state, result.commands as ReadonlyArray<unknown>)
    }

    const shipNow = shipStateOf(state)
    if (shipNow?._tag === "Unknown" && rng() < 0.02) {
      // Starving Unknown of resolution stalls the run; resolve it so the drive terminates.
      now += 1
      const beforeResolve = state
      const resolveEvent: RunEvent = { _tag: "Resolved", instance: shipKey(), as: "failure", by: "op" }
      const resolved = step(plan, state, resolveEvent, now, ctx)
      state = resolved.state
      stepIndex++
      noteEvent(resolveEvent, beforeResolve, state)
      noteCommands(resolved.commands as ReadonlyArray<unknown>)
      checkInvariants(beforeResolve, state, resolved.commands as ReadonlyArray<unknown>)
    }
  }
  expect(state.phase, `seed ${seed}: run did not reach done (${JSON.stringify(state.instances.map((e) => e.state._tag))})`).toBe("done")
  // No orphan survives: every launched ship attempt is destroyed exactly once,
  // except rejected launches (the provider refused; nothing exists to destroy).
  for (const attempt of hist.launches.filter(isShipAttempt)) {
    const count = hist.destroys.get(attempt) ?? 0
    if (hist.rejectedLaunches.has(attempt)) {
      expect(count, `seed ${seed}: rejected attempt ${attempt} destroyed`).toBe(0)
    } else {
      expect(count, `seed ${seed}: attempt ${attempt} destroyed ${count} times`).toBe(1)
    }
  }
}

describe("once properties", () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20])(
    "seed %i (lock only) reaches done with all invariants",
    (seed) => {
      drive(seed, false)
    },
    30_000,
  )
  it.each([101, 102, 103, 104, 105, 106, 107, 108, 109, 110])(
    "seed %i (environment approval) reaches done with all invariants",
    (seed) => {
      drive(seed, true)
    },
    30_000,
  )
})

describe("once crash rows", () => {
  const toClaimed = (
    plan: ReturnType<typeof boot>["plan"],
    ctx: ReturnType<typeof boot>["ctx"],
    state: ExtendedRunState,
    attempt: string,
    now: number,
  ): ExtendedRunState =>
    apply(plan, apply(plan, state, { _tag: "Launched", attempt: attempt as AttemptId, sandbox: { id: 1 } }, now, ctx).state, {
      _tag: "Claimed",
      attempt: attempt as AttemptId,
      leaseUntil: now + 30_000,
    }, now, ctx).state

  it("a report that arrives while Claimed finishes the deploy (success and failure)", () => {
    for (const status of ["success", "failure"] as const) {
      const { plan, ctx, state } = boot([makeJob(SHIP, { effect: onceEffect({ lock: lit("prod") }) })])
      const granted = apply(plan, state, { _tag: "LockGranted", instance: shipKey() }, 1, ctx).state
      const claimed = toClaimed(plan, ctx, granted, "run1.ship..1", 2)
      const done = apply(plan, claimed, { _tag: "Reported", attempt: "run1.ship..1" as AttemptId, report: report(status, { v: 1 }) }, 3, ctx)
      expect(done.state.instances[0]?.state).toMatchObject({ _tag: "Finished", status })
      const releases = (done.commands as ReadonlyArray<{ readonly _tag: string }>).filter((c) => c._tag === "ReleaseLock")
      expect(releases).toHaveLength(1)
    }
  })

  it("launch failure before claim relaunches a Once with a new attempt id; the old claim is refused", () => {
    const { plan, ctx, state } = boot([makeJob(SHIP, { effect: onceEffect({ lock: lit("prod") }) })])
    const granted = apply(plan, state, { _tag: "LockGranted", instance: shipKey() }, 1, ctx).state
    const failed = apply(
      plan,
      granted,
      { _tag: "LaunchFailed", attempt: "run1.ship..1" as AttemptId, error: launchError("ambiguous") },
      2,
      ctx,
    )
    expect(launchAttempts(failed.commands)).toEqual(["run1.ship..2"])
    const late = apply(plan, failed.state, { _tag: "Claimed", attempt: "run1.ship..1" as AttemptId, leaseUntil: 999 }, 3, ctx)
    expect(late.state.instances).toEqual(failed.state.instances)
    expect(late.commands).toEqual([])
  })

  it("cancel before claim finishes cancelled and releases the lock exactly once", () => {
    const { plan, ctx, state } = boot([makeJob(SHIP, { effect: onceEffect({ lock: lit("prod") }) })])
    const granted = apply(plan, state, { _tag: "LockGranted", instance: shipKey() }, 1, ctx).state
    const launched = apply(plan, granted, { _tag: "Launched", attempt: "run1.ship..1" as AttemptId, sandbox: { id: 1 } }, 2, ctx).state
    const cancelled = apply(plan, launched, { _tag: "CancelRequested", by: "op", instance: shipKey() }, 3, ctx)
    expect(cancelled.state.instances[0]?.state).toMatchObject({ _tag: "Finished", status: "cancelled" })
    const releases = (cancelled.commands as ReadonlyArray<{ readonly _tag: string }>).filter((c) => c._tag === "ReleaseLock")
    expect(releases).toHaveLength(1)
    expect(destroys(cancelled.commands)).toEqual(["run1.ship..1"])
  })

  it("cancel of a running Once with an ack finishes cancelled; without an ack it becomes Unknown", () => {
    const jobs = [makeJob(SHIP, { effect: onceEffect({ lock: lit("prod") }) })]
    const { plan, ctx, state } = boot(jobs)
    const granted = apply(plan, state, { _tag: "LockGranted", instance: shipKey() }, 1, ctx).state
    const claimed = toClaimed(plan, ctx, granted, "run1.ship..1", 2)
    const cancelling = apply(plan, claimed, { _tag: "CancelRequested", by: "op", instance: shipKey() }, 3, ctx).state
    // The runner acks by reporting: the instance finishes cancelled, lock released.
    const acked = apply(plan, cancelling, { _tag: "Reported", attempt: "run1.ship..1" as AttemptId, report: report("success", { v: 1 }) }, 4, ctx)
    expect(acked.state.instances[0]?.state).toMatchObject({ _tag: "Finished", status: "cancelled" })
    expect((acked.commands as ReadonlyArray<{ readonly _tag: string }>).filter((c) => c._tag === "ReleaseLock")).toHaveLength(1)

    // Without an ack for 60 s the deploy is Unknown and the lock is kept.
    const second = boot(jobs)
    const granted2 = apply(second.plan, second.state, { _tag: "LockGranted", instance: shipKey() }, 1, second.ctx).state
    const claimed2 = toClaimed(second.plan, second.ctx, granted2, "run1.ship..1", 2)
    const cancelling2 = apply(second.plan, claimed2, { _tag: "CancelRequested", by: "op", instance: shipKey() }, 3, second.ctx).state
    const forced = apply(second.plan, cancelling2, { _tag: "Tick" }, 3 + 60_000, second.ctx)
    expect(forced.state.instances[0]?.state).toMatchObject({ _tag: "Unknown" })
    expect((forced.commands as ReadonlyArray<{ readonly _tag: string }>).some((c) => c._tag === "ReleaseLock")).toBe(false)
    expect(destroys(forced.commands)).toEqual(["run1.ship..1"])
  })

  it("dependants of an Unknown deploy never run, and the run waits for a person", () => {
    const { plan, ctx, state } = boot([
      makeJob(SHIP, { effect: onceEffect({ lock: lit("prod") }) }),
      makeJob(SMOKE, { needs: [SHIP] }),
    ])
    const granted = apply(plan, state, { _tag: "LockGranted", instance: shipKey() }, 1, ctx).state
    const claimed = toClaimed(plan, ctx, granted, "run1.ship..1", 2)
    const unknown = apply(
      plan,
      claimed,
      { _tag: "LeaseExpired", attempt: "run1.ship..1" as AttemptId, liveness: "absent" },
      3,
      ctx,
    ).state
    const ticked = apply(plan, unknown, { _tag: "Tick" }, 1_000_000, ctx)
    expect(instanceState(ticked.state, SMOKE)).toMatchObject({ _tag: "Blocked" })
    expect(ticked.state.phase).toBe("active")
    // A whole-run cancel leaves the Unknown alone and finishes the queued dependant.
    const cancelled = apply(plan, ticked.state, { _tag: "CancelRequested", by: "op" }, 1_000_001, ctx)
    expect(instanceState(cancelled.state, SHIP)).toMatchObject({ _tag: "Unknown" })
    expect(instanceState(cancelled.state, SMOKE)).toMatchObject({ _tag: "Finished", status: "cancelled" })
    expect(cancelled.state.phase).not.toBe("done")
  })

  it("a skipped Once takes and releases no lock", () => {
    const { state, commands } = boot([
      makeJob(SHIP, { effect: onceEffect({ lock: lit("prod") }), when: lit(false) }),
      makeJob(SMOKE, { needs: [SHIP] }),
    ])
    expect(instanceState(state, SHIP)).toMatchObject({ _tag: "Finished", status: "skipped" })
    expect(tags(commands)).not.toContain("AcquireLock")
    expect(tags(commands)).not.toContain("ReleaseLock")
  })

  it("duplicate claims and duplicate reports for one Once change nothing", () => {
    const { plan, ctx, state } = boot([makeJob(SHIP, { effect: onceEffect({ lock: lit("prod") }) })])
    const granted = apply(plan, state, { _tag: "LockGranted", instance: shipKey() }, 1, ctx).state
    const claimed = toClaimed(plan, ctx, granted, "run1.ship..1", 2)
    const dup = apply(plan, claimed, { _tag: "Claimed", attempt: "run1.ship..1" as AttemptId, leaseUntil: 5 }, 3, ctx)
    expect(dup.state.instances).toEqual(claimed.instances)
    // A duplicate claim emits no transition: only the idempotent deadline wake may repeat.
    expect((dup.commands as ReadonlyArray<{ readonly _tag: string }>).filter((c) =>
      ["Launch", "Destroy", "Cancel", "AcquireLock", "ReleaseLock", "Lookup", "Remember"].includes(c._tag),
    )).toEqual([])
    const done = apply(plan, claimed, { _tag: "Reported", attempt: "run1.ship..1" as AttemptId, report: report("success", { v: 1 }) }, 4, ctx)
    const again = apply(plan, done.state, { _tag: "Reported", attempt: "run1.ship..1" as AttemptId, report: report("success", { v: 1 }) }, 5, ctx)
    expect(again.state.instances).toEqual(done.state.instances)
    expect(again.commands).toEqual([])
  })
})
