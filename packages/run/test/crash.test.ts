import * as Option from "effect/Option"
import { describe, expect, it } from "vitest"
import type { RunEvent } from "@cf-ci/plan"
import type { AttemptId } from "@cf-ci/plan"
import { Denied } from "@cf-ci/plan"
import { initial } from "../src/index.ts"
import type { ExtendedRunState } from "../src/index.ts";
import {
  apply,
  boot,
  destroys,
  grantsFor,
  instanceState,
  keyOf,
  launchAttempts,
  launchError,
  lit,
  makeCtx,
  makeJob,
  makePlan,
  onceEffect,
  report,
  rid,
  digest,
  tags,
} from "./helper.ts"

const plannedEvent = (jobs: ReturnType<typeof makeJob>[]): RunEvent => ({
  _tag: "Planned",
  digest: digest("plan-digest-1"),
  grants: grantsFor(jobs),
})

/** Drive one attempt to Claimed. */
const toClaimed = (
  plan: ReturnType<typeof makePlan>,
  ctx: ReturnType<typeof makeCtx>,
  state: ExtendedRunState,
  attempt: string,
  now: number,
): ExtendedRunState => {
  const r1 = apply(
    plan,
    state,
    { _tag: "Launched", attempt: attempt as AttemptId, sandbox: { id: 1 } },
    now,
    ctx,
  )
  return apply(
    plan,
    r1.state,
    { _tag: "Claimed", attempt: attempt as AttemptId, leaseUntil: now + 30_000 },
    now,
    ctx,
  ).state
}

describe("planning", () => {
  it("Planned -> active with instances; duplicate Planned (redelivery) is a no-op", () => {
    const jobs = [makeJob("a"), makeJob("b", { needs: ["a"] })]
    const { plan, ctx, state } = boot(jobs)
    expect(state.phase).toBe("active")
    expect(instanceState(state, "a")).toMatchObject({ _tag: "Attempting" })
    expect(instanceState(state, "b")).toMatchObject({ _tag: "Blocked" })
    expect((instanceState(state, "a") as { readonly attempt: string }).attempt).toBe("run1.a..1")

    const replay = apply(plan, state, plannedEvent(jobs), 500, ctx)
    expect(replay.state.instances).toEqual(state.instances)
    expect(replay.state.phase).toBe("active")
    expect(replay.commands).toEqual([])
  })

  it("PlanFailed -> rejected; duplicate PlanFailed and late Planned are ignored", () => {
    const jobs = [makeJob("a")]
    const plan = makePlan(jobs)
    const ctx = makeCtx(plan)
    const planning = initial({ run: rid("run1"), pipeline: "ci", event: {}, inputs: {} })
    const r1 = apply(
      plan,
      planning,
      { _tag: "PlanFailed", error: new Denied({ reason: "no" }) },
      0,
      ctx,
    )
    expect(r1.state.phase).toBe("rejected")
    expect(tags(r1.commands)).toContain("Publish")

    const r2 = apply(
      plan,
      r1.state,
      { _tag: "PlanFailed", error: new Denied({ reason: "no" }) },
      1,
      ctx,
    )
    expect(r2.state.instances).toEqual(r1.state.instances)
    expect(r2.commands).toEqual([])

    const r3 = apply(plan, r2.state, plannedEvent(jobs), 2, ctx)
    expect(r3.state.phase).toBe("rejected")
    expect(r3.state.instances).toEqual([])
  })
})

describe("approval and locks", () => {
  it("Blocked -> AwaitingApproval -> Blocked; duplicate and stale approvals are ignored", () => {
    const jobs = [makeJob("a")]
    const grants = grantsFor(jobs, () => ({ ...grantsFor(jobs)["a"]!, start: "needs-approval" as const }))
    const { plan, ctx, state } = boot(jobs, { grants })
    expect(instanceState(state, "a")).toMatchObject({ _tag: "AwaitingApproval" })
    expect(state.phase).toBe("waiting-for-person")

    const stale = apply(plan, state, { _tag: "Approved", instance: keyOf("a"), by: "op", plan: digest("other") }, 5, ctx)
    expect(stale.state.instances).toEqual(state.instances)

    const ok = apply(plan, state, { _tag: "Approved", instance: keyOf("a"), by: "op", plan: digest("plan-digest-1") }, 6, ctx)
    expect(ok.state.instances[0]?.state).toMatchObject({ _tag: "Attempting" })

    const dup = apply(plan, ok.state, { _tag: "Approved", instance: keyOf("a"), by: "op", plan: digest("plan-digest-1") }, 7, ctx)
    expect(dup.state.instances).toEqual(ok.state.instances)
    expect(launchAttempts(dup.commands)).toEqual([])
  })

  it("Once takes a lock; LockGranted relaunches to Attempting; lock released exactly once on finish", () => {
    const jobs = [makeJob("ship", { effect: onceEffect({ lock: lit("prod") }) })]
    const { plan, ctx, state } = boot(jobs)
    expect(instanceState(state, "ship")).toMatchObject({ _tag: "AwaitingLock", lock: "prod" })
    // AcquireLock emitted at boot
    const bootCmds = apply(plan, initial({ run: rid("run1"), pipeline: "ci", event: {}, inputs: {} }), plannedEvent(jobs), 0, ctx).commands as ReadonlyArray<{ readonly _tag: string }>
    expect(bootCmds.filter((c) => c._tag === "AcquireLock")).toHaveLength(1)

    const granted = apply(plan, state, { _tag: "LockGranted", instance: keyOf("ship") }, 5, ctx)
    expect(granted.state.instances[0]?.state).toMatchObject({ _tag: "Attempting" })

    const dup = apply(plan, granted.state, { _tag: "LockGranted", instance: keyOf("ship") }, 6, ctx)
    expect(dup.state.instances).toEqual(granted.state.instances)

    const attempt = "run1.ship..1"
    const claimed = toClaimed(plan, ctx, granted.state, attempt, 7)
    const done = apply(plan, claimed, { _tag: "Reported", attempt: attempt as AttemptId, report: report("success", { p: 1 }) }, 8, ctx)
    expect(done.state.instances[0]?.state).toMatchObject({ _tag: "Finished", status: "success" })
    const releases = (done.commands as ReadonlyArray<{ readonly _tag: string; readonly lock?: string }>).filter(
      (c) => c._tag === "ReleaseLock",
    )
    expect(releases).toHaveLength(1)
    expect(releases[0]?.lock).toBe("prod")

    // A second Reported for the finished attempt changes nothing and emits no second release.
    const again = apply(plan, done.state, { _tag: "Reported", attempt: attempt as AttemptId, report: report("success", { p: 1 }) }, 9, ctx)
    expect(again.state.instances).toEqual(done.state.instances)
    expect((again.commands as ReadonlyArray<{ readonly _tag: string }>).some((c) => c._tag === "ReleaseLock")).toBe(false)
  })

  it("Once with an environment waits for approval even under an automatic grant", () => {
    const jobs = [makeJob("ship", { effect: onceEffect({ lock: lit("l"), environment: "production" }) })]
    const { state } = boot(jobs)
    expect(instanceState(state, "ship")).toMatchObject({
      _tag: "AwaitingApproval",
      environment: "production",
    })
  })

  it("Absent lock fails the Once job closed", () => {
    const jobs = [
      makeJob("ship", {
        effect: onceEffect({ lock: { _tag: "Output", step: "nope" } }),
      }),
    ]
    const { state } = boot(jobs)
    expect(instanceState(state, "ship")).toMatchObject({ _tag: "Finished", status: "failure" })
  })
})

describe("launch failures", () => {
  const cases = [
    { kind: "capacity" as const, relaunches: true, immediate: false },
    { kind: "rate-limited" as const, relaunches: true, immediate: false },
    { kind: "ambiguous" as const, relaunches: true, immediate: true },
    { kind: "snapshot-gone" as const, relaunches: true, immediate: true },
    { kind: "rejected" as const, relaunches: false, immediate: false },
  ]
  it.each(cases)("LaunchFailed $kind", ({ kind, relaunches: relaunch, immediate }) => {
    const jobs = [makeJob("a")]
    const { plan, ctx, state } = boot(jobs)
    const attempt = "run1.a..1"
    const failed = apply(
      plan,
      state,
      { _tag: "LaunchFailed", attempt: attempt as AttemptId, error: launchError(kind) },
      10,
      ctx,
    )
    if (!relaunch) {
      expect(instanceState(failed.state, "a")).toMatchObject({ _tag: "Finished", status: "failure" })
      expect(destroys(failed.commands)).toEqual([attempt])
      return
    }
    // Always a new attempt id: the failed one is destroyed, and could never be destroyed again under a reused id.
    expect(destroys(failed.commands)).toEqual([attempt])
    if (immediate) {
      expect(launchAttempts(failed.commands)).toEqual(["run1.a..2"])
    } else {
      expect(launchAttempts(failed.commands)).toEqual([])
      const wakeAt = (failed.commands as ReadonlyArray<{ readonly _tag: string; readonly at?: number }>).find(
        (c) => c._tag === "WakeAt",
      )?.at as number
      const due = apply(plan, failed.state, { _tag: "Tick" }, wakeAt, ctx)
      expect(launchAttempts(due.commands)).toEqual(["run1.a..2"])
      // A claim from the machine that was given up on is refused.
      const late = apply(plan, due.state, { _tag: "Claimed", attempt: attempt as AttemptId, leaseUntil: 1e9 }, wakeAt, ctx)
      expect(late.state.instances).toEqual(due.state.instances)
    }
  })

  it("capacity backoff is bounded by 10 minutes total, then the job fails", () => {
    const jobs = [makeJob("a")]
    const { plan, ctx, state } = boot(jobs)
    const attempt = "run1.a..1"
    let s = apply(
      plan,
      state,
      { _tag: "LaunchFailed", attempt: attempt as AttemptId, error: launchError("capacity") },
      0,
      ctx,
    ).state
    // Keep failing exactly at each backoff wake for over 10 minutes.
    let now = 1_000
    for (let i = 0; i < 700; i++) {
      const w = apply(plan, s, { _tag: "Tick" }, now, ctx)
      s = w.state
      const launches = launchAttempts(w.commands)
      if (launches.length > 0) {
        s = apply(
          plan,
          s,
          { _tag: "LaunchFailed", attempt: launches[0] as AttemptId, error: launchError("capacity") },
          now,
          ctx,
        ).state
      }
      now += 1_000
      if (instanceState(s, "a")?._tag === "Finished") break
    }
    expect(instanceState(s, "a")).toMatchObject({ _tag: "Finished", status: "failure" })
    expect(now).toBeGreaterThanOrEqual(600_000)
  })

  it("a full install is waited for without a limit, and a cancel ends the wait", () => {
    const { plan, ctx, state } = boot([makeJob("a")])
    let s = apply(plan, state, { _tag: "LaunchFailed", attempt: "run1.a..1" as AttemptId, error: launchError("full") }, 0, ctx).state
    let now = 1_000
    let tries = 0
    for (; now < 2 * 3_600_000; now += 1_000) {
      const w = apply(plan, s, { _tag: "Tick" }, now, ctx)
      s = w.state
      for (const a of launchAttempts(w.commands)) { tries++; s = apply(plan, s, { _tag: "LaunchFailed", attempt: a as AttemptId, error: launchError("full") }, now, ctx).state }
    }
    expect(tries).toBeGreaterThan(3_000)
    expect(instanceState(s, "a")?._tag).toBe("Attempting")
    let launched: ReadonlyArray<string> = []
    for (const end = now + 5_000; launched.length === 0 && now < end; now += 1_000) {
      const w = apply(plan, s, { _tag: "Tick" }, now, ctx)
      s = w.state
      launched = launchAttempts(w.commands)
    }
    expect(launched.length).toBe(1)
    s = apply(plan, s, { _tag: "LaunchFailed", attempt: launched[0] as AttemptId, error: launchError("full") }, now, ctx).state
    s = apply(plan, s, { _tag: "CancelRequested", by: "t", instance: keyOf("a") }, now, ctx).state
    expect(instanceState(s, "a")).toMatchObject({ _tag: "Finished", status: "cancelled" })
  })

  it("a machine that stops before claiming is replaced at once", () => {
    const { plan, ctx, state } = boot([makeJob("a")])
    const attempt = "run1.a..1" as AttemptId
    const launched = apply(plan, state, { _tag: "Launched", attempt, sandbox: { id: 1 } }, 5, ctx)
    const failed = apply(plan, launched.state, { _tag: "LaunchFailed", attempt, error: launchError("ambiguous") }, 6, ctx)
    expect(destroys(failed.commands)).toEqual([attempt])
    expect(launchAttempts(failed.commands)).toEqual(["run1.a..2"])
  })
})

describe("claim and unclaimed", () => {
  it.each([{ effect: "restartable" as const }, { effect: "once" as const }])(
    "unclaimed $effect: destroy and relaunch with a new attempt id after 3 minutes",
    ({ effect }) => {
      const jobs = [
        effect === "once" ? makeJob("a", { effect: onceEffect({ lock: lit("l") }) }) : makeJob("a"),
      ]
      const { plan, ctx, state } = boot(jobs)
      let s = state
      if (effect === "once") {
        s = apply(plan, s, { _tag: "LockGranted", instance: keyOf("a") }, 1, ctx).state
      }
      const attempt1 = "run1.a..1"
      s = apply(plan, s, { _tag: "Launched", attempt: attempt1 as AttemptId, sandbox: { id: 1 } }, 2, ctx).state
      const early = apply(plan, s, { _tag: "Tick" }, 2 + 179_999, ctx)
      expect(early.state.instances).toEqual(s.instances)
      const late = apply(plan, s, { _tag: "Tick" }, 2 + 180_000, ctx)
      expect(destroys(late.commands)).toEqual([attempt1])
      expect(launchAttempts(late.commands)).toEqual(["run1.a..2"])
      expect(late.state.instances[0]?.state).toMatchObject({
        _tag: "Attempting",
        attempt: "run1.a..2",
        number: 2,
      })
    },
  )

  it("duplicate Claimed (lost reply) is a no-op", () => {
    const jobs = [makeJob("a")]
    const { plan, ctx, state } = boot(jobs)
    const claimed = toClaimed(plan, ctx, state, "run1.a..1", 10)
    const dup = apply(
      plan,
      claimed,
      { _tag: "Claimed", attempt: "run1.a..1" as AttemptId, leaseUntil: 40_000 },
      11,
      ctx,
    )
    expect(dup.state.instances).toEqual(claimed.instances)
    expect(launchAttempts(dup.commands)).toEqual([])
    expect(destroys(dup.commands)).toEqual([])
  })

  it("duplicate Reported emits nothing new (no second Destroy, no second Remember)", () => {
    const jobs = [makeJob("a", { reuse: { key: { _tag: "Literal", value: "r" } } })]
    const { plan, ctx, state } = boot(jobs)
    const lookupKey = (state.instances[0]?.state as { readonly key: string }).key
    const miss = apply(
      plan,
      state,
      { _tag: "LookedUp", instance: keyOf("a"), key: lookupKey, hit: Option.none() },
      3,
      ctx,
    )
    const claimed = toClaimed(plan, ctx, miss.state, "run1.a..1", 10)
    const done = apply(
      plan,
      claimed,
      { _tag: "Reported", attempt: "run1.a..1" as AttemptId, report: report("success", { p: 1 }) },
      20,
      ctx,
    )
    expect(done.state.instances[0]?.state).toMatchObject({ _tag: "Finished", status: "success" })
    expect(
      (done.commands as ReadonlyArray<{ readonly _tag: string }>).filter((c) => c._tag === "Remember"),
    ).toHaveLength(1)
    const dup = apply(
      plan,
      done.state,
      { _tag: "Reported", attempt: "run1.a..1" as AttemptId, report: report("success", { p: 1 }) },
      21,
      ctx,
    )
    expect(dup.state.instances).toEqual(done.state.instances)
    expect(dup.commands).toEqual([])
  })
})

describe("lease expiry", () => {
  const livenesses = ["running", "stopped", "absent"] as const
  it.each(livenesses)("Restartable + lease %s", (liveness) => {
    const jobs = [makeJob("a")]
    const { plan, ctx, state } = boot(jobs)
    const claimed = toClaimed(plan, ctx, state, "run1.a..1", 10)
    const expired = apply(
      plan,
      claimed,
      { _tag: "LeaseExpired", attempt: "run1.a..1" as AttemptId, liveness },
      11,
      ctx,
    )
    if (liveness === "running") {
      expect(expired.state.instances).toEqual(claimed.instances)
      expect(tags(expired.commands)).toContain("WakeAt")
      return
    }
    expect(expired.state.instances[0]?.state).toMatchObject({
      _tag: "Attempting",
      attempt: "run1.a..2",
      number: 2,
    })
    expect(destroys(expired.commands)).toEqual(["run1.a..1"])
    expect(launchAttempts(expired.commands)).toEqual(["run1.a..2"])
  })

  it("Restartable exhausts infrastructureRetries (2) then fails", () => {
    const jobs = [makeJob("a")]
    const { plan, ctx, state } = boot(jobs)
    let s = toClaimed(plan, ctx, state, "run1.a..1", 10)
    for (const n of [1, 2]) {
      s = apply(
        plan,
        s,
        { _tag: "LeaseExpired", attempt: `run1.a..${n}` as AttemptId, liveness: "stopped" },
        10 + n,
        ctx,
      ).state
      expect(s.instances[0]?.state).toMatchObject({ _tag: "Attempting", attempt: `run1.a..${n + 1}` })
      s = toClaimed(plan, ctx, s, `run1.a..${n + 1}`, 10 + n)
    }
    const failed = apply(
      plan,
      s,
      { _tag: "LeaseExpired", attempt: "run1.a..3" as AttemptId, liveness: "absent" },
      20,
      ctx,
    )
    expect(failed.state.instances[0]?.state).toMatchObject({ _tag: "Finished", status: "failure" })
    expect(destroys(failed.commands)).toEqual(["run1.a..3"])
    expect(failed.state.phase).toBe("done")
  })

  it.each(livenesses)("Once + lease %s -> Unknown, lock kept, no Destroy", (liveness) => {
    const jobs = [makeJob("ship", { effect: onceEffect({ lock: lit("prod") }) })]
    const { plan, ctx, state } = boot(jobs)
    const granted = apply(plan, state, { _tag: "LockGranted", instance: keyOf("ship") }, 1, ctx).state
    const claimed = toClaimed(plan, ctx, granted, "run1.ship..1", 10)
    const expired = apply(
      plan,
      claimed,
      { _tag: "LeaseExpired", attempt: "run1.ship..1" as AttemptId, liveness },
      11,
      ctx,
    )
    if (liveness === "running") {
      expect(expired.state.instances).toEqual(claimed.instances)
      return
    }
    expect(expired.state.instances[0]?.state).toMatchObject({ _tag: "Unknown" })
    expect(
      (expired.commands as ReadonlyArray<{ readonly _tag: string }>).some((c) => c._tag === "ReleaseLock"),
    ).toBe(false)
    expect(destroys(expired.commands)).toEqual([])
  })

  it("late report for Unknown is stored as evidence, never applied", () => {
    const jobs = [makeJob("ship", { effect: onceEffect({ lock: lit("prod") }) })]
    const { plan, ctx, state } = boot(jobs)
    const granted = apply(plan, state, { _tag: "LockGranted", instance: keyOf("ship") }, 1, ctx).state
    const claimed = toClaimed(plan, ctx, granted, "run1.ship..1", 10)
    const unknown = apply(
      plan,
      claimed,
      { _tag: "LeaseExpired", attempt: "run1.ship..1" as AttemptId, liveness: "absent" },
      11,
      ctx,
    ).state
    const late = apply(
      plan,
      unknown,
      { _tag: "Reported", attempt: "run1.ship..1" as AttemptId, report: report("success", { p: 9 }) },
      30,
      ctx,
    )
    const st = late.state.instances[0]?.state
    expect(st?._tag).toBe("Unknown")
    expect((st as { readonly lateReport?: unknown }).lateReport).toBeDefined()
  })

  it("Unknown -> Finished only via Resolved; lock released; destroy emitted", () => {
    const jobs = [makeJob("ship", { effect: onceEffect({ lock: lit("prod") }) })]
    const { plan, ctx, state } = boot(jobs)
    const granted = apply(plan, state, { _tag: "LockGranted", instance: keyOf("ship") }, 1, ctx).state
    const claimed = toClaimed(plan, ctx, granted, "run1.ship..1", 10)
    const unknown = apply(
      plan,
      claimed,
      { _tag: "LeaseExpired", attempt: "run1.ship..1" as AttemptId, liveness: "absent" },
      11,
      ctx,
    ).state
    const badResolve = apply(
      plan,
      claimed,
      { _tag: "Resolved", instance: keyOf("ship"), as: "success", by: "op" },
      12,
      ctx,
    )
    expect(badResolve.state.instances).toEqual(claimed.instances)

    const resolved = apply(
      plan,
      unknown,
      { _tag: "Resolved", instance: keyOf("ship"), as: "failure", by: "op" },
      13,
      ctx,
    )
    expect(resolved.state.instances[0]?.state).toMatchObject({
      _tag: "Finished",
      status: "failure",
    })
    const cmds = resolved.commands as ReadonlyArray<{ readonly _tag: string }>
    expect(cmds.some((c) => c._tag === "ReleaseLock")).toBe(true)
    expect(destroys(resolved.commands)).toEqual(["run1.ship..1"])
    expect(resolved.state.phase).toBe("done")
  })
})

describe("cancel", () => {
  it("cancelling a queued instance finishes it at once with no attempt", () => {
    const jobs = [makeJob("a"), makeJob("b", { needs: ["a"] })]
    const { plan, ctx, state } = boot(jobs)
    const cancelled = apply(plan, state, { _tag: "CancelRequested", by: "op", instance: keyOf("b") }, 5, ctx)
    expect(cancelled.state.instances[1]?.state).toMatchObject({
      _tag: "Finished",
      status: "cancelled",
    })
    expect(cancelled.commands as ReadonlyArray<unknown>).not.toEqual([])
  })

  it("duplicate CancelRequested does not re-send Cancel", () => {
    const jobs = [makeJob("a")]
    const { plan, ctx, state } = boot(jobs)
    const claimed = toClaimed(plan, ctx, state, "run1.a..1", 10)
    const c1 = apply(plan, claimed, { _tag: "CancelRequested", by: "op" }, 11, ctx)
    const c2 = apply(plan, c1.state, { _tag: "CancelRequested", by: "op" }, 12, ctx)
    expect(
      (c1.commands as ReadonlyArray<{ readonly _tag: string }>).filter((c) => c._tag === "Cancel"),
    ).toHaveLength(1)
    expect(
      (c2.commands as ReadonlyArray<{ readonly _tag: string }>).filter((c) => c._tag === "Cancel"),
    ).toHaveLength(0)
    expect(c2.state.instances).toEqual(c1.state.instances)
  })

  it.each([
    { effect: "restartable" as const, terminal: "cancelled" as const },
    { effect: "once" as const, terminal: "Unknown" as const },
  ])("no ack in 60s: $effect -> $terminal", ({ effect, terminal }) => {
    const jobs = [
      effect === "once" ? makeJob("a", { effect: onceEffect({ lock: lit("l") }) }) : makeJob("a"),
    ]
    const { plan, ctx, state } = boot(jobs)
    let s = state
    if (effect === "once") {
      s = apply(plan, s, { _tag: "LockGranted", instance: keyOf("a") }, 1, ctx).state
    }
    const attempt = "run1.a..1"
    s = toClaimed(plan, ctx, s, attempt, 10)
    s = apply(plan, s, { _tag: "CancelRequested", by: "op" }, 11, ctx).state
    const acked = apply(
      plan,
      s,
      { _tag: "Reported", attempt: attempt as AttemptId, report: report("success", { p: 1 }) },
      12,
      ctx,
    )
    expect(acked.state.instances[0]?.state).toMatchObject({ _tag: "Finished", status: "cancelled" })

    let s2 = boot(jobs, { plan, now: 0 }).state
    if (effect === "once") {
      s2 = apply(plan, s2, { _tag: "LockGranted", instance: keyOf("a") }, 1, ctx).state
    }
    s2 = toClaimed(plan, ctx, s2, attempt, 10)
    s2 = apply(plan, s2, { _tag: "CancelRequested", by: "op" }, 11, ctx).state
    const forced = apply(plan, s2, { _tag: "Tick" }, 11 + 60_000, ctx)
    if (terminal === "cancelled") {
      expect(forced.state.instances[0]?.state).toMatchObject({ _tag: "Finished", status: "cancelled" })
    } else {
      expect(forced.state.instances[0]?.state).toMatchObject({ _tag: "Unknown" })
    }
    expect(destroys(forced.commands)).toEqual([attempt])
  })

  it("cancelling the whole run finishes queued and waits out running", () => {
    const jobs = [makeJob("a"), makeJob("b", { needs: ["a"] })]
    const { plan, ctx, state } = boot(jobs)
    const claimed = toClaimed(plan, ctx, state, "run1.a..1", 10)
    const all = apply(plan, claimed, { _tag: "CancelRequested", by: "op" }, 11, ctx)
    expect(all.state.instances[1]?.state).toMatchObject({ _tag: "Finished", status: "cancelled" })
    expect(all.state.instances[0]?.state).toMatchObject({ _tag: "Attempting" })
  })
})

describe("cancel", () => {
  it("an unknown deploy is ended only by a person resolving it", () => {
    const { plan, ctx, state } = boot([makeJob("ship", { effect: onceEffect({}) })])
    const attempt = "run1.ship..1" as AttemptId
    let s = apply(plan, state, { _tag: "LockGranted", instance: { job: "ship" as never, key: "" } }, 1, ctx).state
    s = apply(plan, s, { _tag: "Claimed", attempt, leaseUntil: 100 }, 2, ctx).state
    s = apply(plan, s, { _tag: "LeaseExpired", attempt, liveness: "stopped" }, 200, ctx).state
    expect(instanceState(s, "ship")).toMatchObject({ _tag: "Unknown" })
    const cancelled = apply(plan, s, { _tag: "CancelRequested", by: "x" }, 300, ctx)
    expect(instanceState(cancelled.state, "ship")).toMatchObject({ _tag: "Unknown" })
    expect(destroys(cancelled.commands)).toEqual([])
  })

  it("a job whose machine dies while being cancelled is cancelled, not relaunched", () => {
    const { plan, ctx, state } = boot([makeJob("a")])
    const attempt = "run1.a..1" as AttemptId
    let s = apply(plan, state, { _tag: "Claimed", attempt, leaseUntil: 100 }, 2, ctx).state
    s = apply(plan, s, { _tag: "CancelRequested", by: "x" }, 3, ctx).state
    const dead = apply(plan, s, { _tag: "LeaseExpired", attempt, liveness: "stopped" }, 4, ctx)
    expect(launchAttempts(dead.commands)).toEqual([])
    expect(instanceState(dead.state, "a")).toMatchObject({ _tag: "Finished", status: "cancelled" })
  })
})
