import * as Option from "effect/Option"
import { describe, expect, it } from "vitest"
import type { AttemptId } from "@cf-ci/plan"
import { deadlineOf, initial, nextWake, reuseKeyFor, verdictOf } from "../src/index.ts"
import { sha256Hex, stableStringify } from "../src/index.ts"
import {
  apply,
  autoGrant,
  boot,
  destroys,
  instanceState,
  keyOf,
  launchAttempts,
  lit,
  makeCtx,
  makeJob,
  makePlan,
  onceEffect,
  progStep,
  report,
  rid,
  digest,
  tags,
} from "./helper.ts"

describe("readiness", () => {
  it("default rule: needs must all be Finished success", () => {
    const jobs = [makeJob("a"), makeJob("b", { needs: ["a"] })]
    const { state } = boot(jobs)
    expect(instanceState(state, "b")).toMatchObject({ _tag: "Blocked" })
  })

  it("full chain: claim, report success, dependent launches", () => {
    const jobs = [makeJob("a"), makeJob("b", { needs: ["a"] })]
    const { plan, ctx, state } = boot(jobs)
    let s = apply(
      plan,
      state,
      { _tag: "Launched", attempt: "run1.a..1" as AttemptId, sandbox: {} },
      1,
      ctx,
    ).state
    s = apply(plan, s, { _tag: "Claimed", attempt: "run1.a..1" as AttemptId, leaseUntil: 999_999 }, 2, ctx).state
    const r = apply(
      plan,
      s,
      { _tag: "Reported", attempt: "run1.a..1" as AttemptId, report: report("success") },
      3,
      ctx,
    )
    expect(r.state.instances[0]?.state).toMatchObject({ _tag: "Finished", status: "success" })
    expect(r.state.instances[1]?.state).toMatchObject({ _tag: "Attempting", attempt: "run1.b..1" })
    expect(r.state.phase).toBe("active")
  })

  it("failed need skips the dependent (default rule); failure verdict follows", () => {
    const jobs = [makeJob("a"), makeJob("b", { needs: ["a"] })]
    const { plan, ctx, state } = boot(jobs)
    let s = apply(
      plan,
      state,
      { _tag: "Launched", attempt: "run1.a..1" as AttemptId, sandbox: {} },
      1,
      ctx,
    ).state
    s = apply(plan, s, { _tag: "Claimed", attempt: "run1.a..1" as AttemptId, leaseUntil: 999_999 }, 2, ctx).state
    const r = apply(
      plan,
      s,
      {
        _tag: "Reported",
        attempt: "run1.a..1" as AttemptId,
        report: report("failure", {}, "boom"),
      },
      3,
      ctx,
    )
    expect(r.state.instances[1]?.state).toMatchObject({ _tag: "Finished", status: "skipped" })
    expect(r.state.phase).toBe("done")
    expect(verdictOf(plan, r.state)).toBe("failure")
  })

  it("skipped need skips the dependent (default rule needs success)", () => {
    const jobs = [
      makeJob("a", { when: lit(false) }),
      makeJob("b", { needs: ["a"] }),
    ]
    const plan = makePlan(jobs, { whenNothingRuns: "pass" })
    const { state } = boot(jobs, { plan })
    expect(state.instances[0]?.state).toMatchObject({ _tag: "Finished", status: "skipped" })
    expect(state.instances[1]?.state).toMatchObject({ _tag: "Finished", status: "skipped" })
    expect(state.phase).toBe("done")
    expect(verdictOf(plan, state)).toBe("success")
  })

  it("continueOnError failure counts as success for readiness and verdict", () => {
    const jobs = [
      makeJob("a", { continueOnError: true }),
      makeJob("b", { needs: ["a"] }),
    ]
    const { plan, ctx, state } = boot(jobs)
    let s = apply(
      plan,
      state,
      { _tag: "Launched", attempt: "run1.a..1" as AttemptId, sandbox: {} },
      1,
      ctx,
    ).state
    s = apply(plan, s, { _tag: "Claimed", attempt: "run1.a..1" as AttemptId, leaseUntil: 999_999 }, 2, ctx).state
    const r = apply(
      plan,
      s,
      { _tag: "Reported", attempt: "run1.a..1" as AttemptId, report: report("failure", {}, "boom") },
      3,
      ctx,
    )
    expect(r.state.instances[1]?.state).toMatchObject({ _tag: "Attempting" })
    const s2 = apply(
      plan,
      r.state,
      { _tag: "Launched", attempt: "run1.b..1" as AttemptId, sandbox: {} },
      4,
      ctx,
    ).state
    const s3 = apply(plan, s2, { _tag: "Claimed", attempt: "run1.b..1" as AttemptId, leaseUntil: 999_999 }, 5, ctx).state
    const done = apply(
      plan,
      s3,
      { _tag: "Reported", attempt: "run1.b..1" as AttemptId, report: report("success") },
      6,
      ctx,
    )
    expect(verdictOf(plan, done.state)).toBe("success")
  })

  it("explicit when replaces the default rule (runs despite failed needs)", () => {
    const jobs = [
      makeJob("a"),
      makeJob("b", {
        needs: ["a"],
        when: { _tag: "Op", op: "eq", args: [{ _tag: "Status", job: "a" }, lit("failure")] },
      }),
    ]
    const { plan, ctx, state } = boot(jobs)
    expect(instanceState(state, "b")).toMatchObject({ _tag: "Blocked" })
    let s = apply(
      plan,
      state,
      { _tag: "Launched", attempt: "run1.a..1" as AttemptId, sandbox: {} },
      1,
      ctx,
    ).state
    s = apply(plan, s, { _tag: "Claimed", attempt: "run1.a..1" as AttemptId, leaseUntil: 999_999 }, 2, ctx).state
    const r = apply(
      plan,
      s,
      { _tag: "Reported", attempt: "run1.a..1" as AttemptId, report: report("failure") },
      3,
      ctx,
    )
    expect(r.state.instances[1]?.state).toMatchObject({ _tag: "Attempting", attempt: "run1.b..1" })
  })

  it("explicit when false skips even with successful needs; Absent when skips", () => {
    const jobs = [
      makeJob("a"),
      makeJob("b", { needs: ["a"], when: lit(false) }),
      makeJob("c", {
        needs: ["a"],
        when: { _tag: "Output", step: "missing" },
      }),
    ]
    const plan = makePlan(jobs, { whenNothingRuns: "pass" })
    const ctx = makeCtx(plan)
    const { state } = boot(jobs, { plan })
    let s = apply(
      plan,
      state,
      { _tag: "Launched", attempt: "run1.a..1" as AttemptId, sandbox: {} },
      1,
      ctx,
    ).state
    s = apply(plan, s, { _tag: "Claimed", attempt: "run1.a..1" as AttemptId, leaseUntil: 999_999 }, 2, ctx).state
    const r = apply(
      plan,
      s,
      { _tag: "Reported", attempt: "run1.a..1" as AttemptId, report: report("success") },
      3,
      ctx,
    )
    expect(r.state.instances[1]?.state).toMatchObject({ _tag: "Finished", status: "skipped" })
    expect(r.state.instances[2]?.state).toMatchObject({ _tag: "Finished", status: "skipped" })
    expect(verdictOf(plan, r.state)).toBe("success")
  })

  it("Unknown need blocks readiness (never terminal)", () => {
    const jobs = [
      makeJob("ship", { effect: onceEffect({ lock: lit("l") }) }),
      makeJob("after", { needs: ["ship"] }),
    ]
    const { plan, ctx, state } = boot(jobs)
    let s = apply(plan, state, { _tag: "LockGranted", instance: keyOf("ship") }, 1, ctx).state
    s = apply(plan, s, { _tag: "Launched", attempt: "run1.ship..1" as AttemptId, sandbox: {} }, 2, ctx).state
    s = apply(plan, s, { _tag: "Claimed", attempt: "run1.ship..1" as AttemptId, leaseUntil: 999_999 }, 3, ctx).state
    s = apply(
      plan,
      s,
      { _tag: "LeaseExpired", attempt: "run1.ship..1" as AttemptId, liveness: "absent" },
      4,
      ctx,
    ).state
    expect(s.instances[0]?.state).toMatchObject({ _tag: "Unknown" })
    expect(s.instances[1]?.state).toMatchObject({ _tag: "Blocked" })
    // Resolving as success unblocks the dependent.
    const r = apply(plan, s, { _tag: "Resolved", instance: keyOf("ship"), as: "success", by: "op" }, 5, ctx)
    expect(r.state.instances[1]?.state).toMatchObject({ _tag: "Attempting" })
  })

  it("non-boolean when fails closed (skipped)", () => {
    const jobs = [makeJob("a", { when: lit("yes") })]
    const { state } = boot(jobs)
    expect(instanceState(state, "a")).toMatchObject({ _tag: "Finished", status: "skipped" })
  })
})

describe("matrix", () => {
  const matrixJob = (concurrency = 2, failFast = false) =>
    makeJob("m", {
      matrix: {
        over: lit(["x", "y"]),
        key: { _tag: "Element" },
        max: 4,
        concurrency,
        failFast,
      },
    })

  it("expands per element with deterministic attempt ids", () => {
    const { plan, ctx, state } = boot([matrixJob()])
    expect(state.instances.map((e) => e.key.key).sort()).toEqual(["x", "y"])
    const cmds = apply(
      plan,
      initial({ run: rid("r"), pipeline: "ci", event: {}, inputs: {} }),
      { _tag: "Planned", digest: digest("d"), grants: { m: autoGrant() } },
      0,
      ctx,
    ).commands
    expect(launchAttempts(cmds).sort()).toEqual(["r.m.x.1", "r.m.y.1"])
  })

  it("duplicate keys fail the job", () => {
    const { state } = boot([
      makeJob("m", {
        matrix: { over: lit(["x", "x"]), key: { _tag: "Element" }, max: 4, concurrency: 2, failFast: false },
      }),
    ])
    expect(state.instances).toHaveLength(1)
    expect(state.instances[0]?.state).toMatchObject({ _tag: "Finished", status: "failure" })
  })

  it("more elements than max fails the job", () => {
    const { state } = boot([
      makeJob("m", {
        matrix: { over: lit(["a", "b", "c"]), key: { _tag: "Element" }, max: 2, concurrency: 2, failFast: false },
      }),
    ])
    expect(state.instances[0]?.state).toMatchObject({ _tag: "Finished", status: "failure" })
  })

  it("concurrency caps simultaneous attempts", () => {
    const { state } = boot([matrixJob(1)])
    const first = state.instances.filter((e) => e.state._tag === "Attempting")
    expect(first).toHaveLength(1)
  })

  it("failFast skips queued siblings and cancels running ones", () => {
    const { plan, ctx, state } = boot([matrixJob(1, true)])
    const launched = state.instances.find((e) => e.state._tag === "Attempting")
    const attempt = (launched?.state as { readonly attempt: string }).attempt
    let s = apply(plan, state, { _tag: "Launched", attempt: attempt as AttemptId, sandbox: {} }, 1, ctx).state
    s = apply(plan, s, { _tag: "Claimed", attempt: attempt as AttemptId, leaseUntil: 999_999 }, 2, ctx).state
    const r = apply(
      plan,
      s,
      { _tag: "Reported", attempt: attempt as AttemptId, report: report("failure") },
      3,
      ctx,
    )
    const other = r.state.instances.find((e) => e.key.key !== launched?.key.key)
    expect(other?.state).toMatchObject({ _tag: "Finished", status: "skipped" })
  })

  it("failFast cancels an in-flight sibling", () => {
    const { plan, ctx, state } = boot([matrixJob(2, true)])
    const attempts = state.instances
      .filter((e) => e.state._tag === "Attempting")
      .map((e) => (e.state as { readonly attempt: string }).attempt)
    expect(attempts).toHaveLength(2)
    let s = state
    for (const a of attempts) {
      s = apply(plan, s, { _tag: "Launched", attempt: a as AttemptId, sandbox: {} }, 1, ctx).state
      s = apply(plan, s, { _tag: "Claimed", attempt: a as AttemptId, leaseUntil: 999_999 }, 2, ctx).state
    }
    const r = apply(
      plan,
      s,
      { _tag: "Reported", attempt: attempts[0] as AttemptId, report: report("failure") },
      3,
      ctx,
    )
    const cancels = (r.commands as ReadonlyArray<{ readonly _tag: string; readonly attempt?: string }>).filter(
      (c) => c._tag === "Cancel",
    )
    expect(cancels.map((c) => c.attempt)).toEqual([attempts[1]])
  })
})

describe("reuse", () => {
  it("hit -> Finished success with reusedFrom; no Remember; no launch", () => {
    const jobs = [makeJob("a", { reuse: { key: lit("work") } })]
    const { plan, ctx, state } = boot(jobs)
    expect(state.instances[0]?.state).toMatchObject({ _tag: "LookingUp" })
    const key = (state.instances[0]?.state as { readonly key: string }).key
    const hit = apply(
      plan,
      state,
      {
        _tag: "LookedUp",
        instance: keyOf("a"),
        key,
        hit: Option.some({ run: "run0", outputs: { p: 1 } }),
      },
      5,
      ctx,
    )
    expect(hit.state.instances[0]?.state).toMatchObject({
      _tag: "Finished",
      status: "success",
      reusedFrom: "run0",
    })
    expect((hit.commands as ReadonlyArray<{ readonly _tag: string }>).some((c) => c._tag === "Launch")).toBe(false)
    expect((hit.commands as ReadonlyArray<{ readonly _tag: string }>).some((c) => c._tag === "Remember")).toBe(false)
  })

  it("miss -> proceeds to launch; success emits Remember with the same key", () => {
    const jobs = [makeJob("a", { reuse: { key: lit("work") } })]
    const { plan, ctx, state } = boot(jobs)
    const key = (state.instances[0]?.state as { readonly key: string }).key
    const miss = apply(
      plan,
      state,
      { _tag: "LookedUp", instance: keyOf("a"), key, hit: Option.none() },
      5,
      ctx,
    )
    expect(miss.state.instances[0]?.state).toMatchObject({ _tag: "Attempting", attempt: "run1.a..1" })
    let s = apply(plan, miss.state, { _tag: "Launched", attempt: "run1.a..1" as AttemptId, sandbox: {} }, 6, ctx).state
    s = apply(plan, s, { _tag: "Claimed", attempt: "run1.a..1" as AttemptId, leaseUntil: 999_999 }, 7, ctx).state
    const done = apply(
      plan,
      s,
      { _tag: "Reported", attempt: "run1.a..1" as AttemptId, report: report("success", { p: 2 }) },
      8,
      ctx,
    )
    const remembers = (done.commands as ReadonlyArray<{ readonly _tag: string; readonly key?: string }>).filter(
      (c) => c._tag === "Remember",
    )
    expect(remembers).toHaveLength(1)
    expect(remembers[0]?.key).toBe(key)
  })

  it("silent Lookup is a miss after 10s", () => {
    const jobs = [makeJob("a", { reuse: { key: lit("work") } })]
    const { plan, ctx, state } = boot(jobs)
    expect(state.instances[0]?.state).toMatchObject({ _tag: "LookingUp" })
    const early = apply(plan, state, { _tag: "Tick" }, 9_999, ctx)
    expect(early.state.instances[0]?.state).toMatchObject({ _tag: "LookingUp" })
    const late = apply(plan, state, { _tag: "Tick" }, 10_000, ctx)
    expect(late.state.instances[0]?.state).toMatchObject({ _tag: "Attempting", attempt: "run1.a..1" })
  })

  it("a reuse key never matches different work", () => {
    const a = makeJob("a", { reuse: { key: lit("work") } })
    const key = reuseKeyFor(a, "work", "b1")
    expect(reuseKeyFor({ ...a, source: { file: "moved.ts", line: 9 } }, "work", "b2")).toBe(key)
    expect(reuseKeyFor(a, "other", "b1")).not.toBe(key)
    expect(reuseKeyFor({ ...a, timeoutMillis: 1 }, "work", "b1")).not.toBe(key)
    const program = { ...a, steps: [{ _tag: "Program" as const, id: "a/p" as never, input: {}, success: {}, when: lit(true) }] }
    expect(reuseKeyFor(program, "work", "b1")).not.toBe(reuseKeyFor(program, "work", "b2"))
  })

  it("sha256 and canonical stringify match known vectors", () => {
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
    expect(stableStringify({ b: 1, a: [3, 2] })).toBe('{"a":[3,2],"b":1}')
  })
})

describe("retries and timeouts", () => {
  it("failure retries with matching tag after backoff; mismatch fails at once", () => {
    const jobs = [
      makeJob("retry", {
        effect: {
          _tag: "Restartable",
          infrastructureRetries: 0,
          failureRetries: 1,
          retryTags: ["flaky"],
          backoffMillis: 5_000,
        },
      }),
      makeJob("steady", {
        effect: {
          _tag: "Restartable",
          infrastructureRetries: 0,
          failureRetries: 1,
          retryTags: ["flaky"],
          backoffMillis: 5_000,
        },
      }),
    ]
    const { plan, ctx, state } = boot(jobs)
    const run = (s: typeof state, attempt: string, tag: string, now: number) => {
      let x = apply(plan, s, { _tag: "Launched", attempt: attempt as AttemptId, sandbox: {} }, now, ctx).state
      x = apply(plan, x, { _tag: "Claimed", attempt: attempt as AttemptId, leaseUntil: 999_999_999 }, now, ctx).state
      return apply(
        plan,
        x,
        { _tag: "Reported", attempt: attempt as AttemptId, report: report("failure", {}, tag) },
        now,
        ctx,
      )
    }
    const r1 = run(state, "run1.retry..1", "flaky", 10)
    expect(r1.state.instances[0]?.state).toMatchObject({ _tag: "Attempting" })
    expect(tags(r1.commands)).toContain("WakeAt")
    const due = apply(plan, r1.state, { _tag: "Tick" }, 10 + 5_000, ctx)
    expect(launchAttempts(due.commands)).toEqual(["run1.retry..2"])

    const r2 = run(state, "run1.steady..1", "boom", 10)
    expect(r2.state.instances[1]?.state).toMatchObject({ _tag: "Finished", status: "failure" })
  })

  it("exhausted failure retries finish as failure and destroy the last attempt", () => {
    const jobs = [
      makeJob("a", {
        effect: {
          _tag: "Restartable",
          infrastructureRetries: 0,
          failureRetries: 1,
          retryTags: [],
          backoffMillis: 1_000,
        },
      }),
    ]
    const { plan, ctx, state } = boot(jobs)
    let s = state
    for (const n of [1, 2]) {
      const attempt = `run1.a..${n}`
      s = apply(plan, s, { _tag: "Launched", attempt: attempt as AttemptId, sandbox: {} }, n, ctx).state
      s = apply(plan, s, { _tag: "Claimed", attempt: attempt as AttemptId, leaseUntil: 999_999_999 }, n, ctx).state
      const r = apply(
        plan,
        s,
        { _tag: "Reported", attempt: attempt as AttemptId, report: report("failure", {}, "x") },
        n,
        ctx,
      )
      s = r.state
      if (n === 1) {
        s = apply(plan, s, { _tag: "Tick" }, n + 1_000, ctx).state
      }
    }
    expect(s.instances[0]?.state).toMatchObject({ _tag: "Finished", status: "failure" })
  })

  it("Flaky failure with failureRetries 0 retries once, capped at 2 s, then fails", () => {
    const jobs = [
      makeJob("a", {
        effect: {
          _tag: "Restartable",
          infrastructureRetries: 0,
          failureRetries: 0,
          retryTags: [],
          backoffMillis: 30_000,
        },
      }),
    ]
    const { plan, ctx, state } = boot(jobs)
    const run = (s: typeof state, attempt: string, now: number) => {
      let x = apply(plan, s, { _tag: "Launched", attempt: attempt as AttemptId, sandbox: {} }, now, ctx).state
      x = apply(plan, x, { _tag: "Claimed", attempt: attempt as AttemptId, leaseUntil: 999_999_999 }, now, ctx).state
      return apply(
        plan,
        x,
        { _tag: "Reported", attempt: attempt as AttemptId, report: report("failure", {}, "Flaky") },
        now,
        ctx,
      )
    }
    const r1 = run(state, "run1.a..1", 10)
    expect(r1.state.instances[0]?.state).toMatchObject({ _tag: "Attempting" })
    // Capped at 2 s, not the job's 30 s backoff.
    expect(launchAttempts(apply(plan, r1.state, { _tag: "Tick" }, 10 + 1_999, ctx).commands)).toEqual([])
    const due = apply(plan, r1.state, { _tag: "Tick" }, 10 + 2_000, ctx)
    expect(launchAttempts(due.commands)).toEqual(["run1.a..2"])
    // The second Flaky failure is a plain failure: no third attempt.
    const r2 = run(due.state, "run1.a..2", 20)
    expect(r2.state.instances[0]?.state).toMatchObject({ _tag: "Finished", status: "failure" })
    expect(launchAttempts(r2.commands)).toEqual([])
  })

  it("non-Flaky failure with failureRetries 0 fails at once", () => {
    const jobs = [
      makeJob("a", {
        effect: {
          _tag: "Restartable",
          infrastructureRetries: 0,
          failureRetries: 0,
          retryTags: [],
          backoffMillis: 1_000,
        },
      }),
    ]
    const { plan, ctx, state } = boot(jobs)
    let s = apply(plan, state, { _tag: "Launched", attempt: "run1.a..1" as AttemptId, sandbox: {} }, 1, ctx).state
    s = apply(plan, s, { _tag: "Claimed", attempt: "run1.a..1" as AttemptId, leaseUntil: 999_999_999 }, 1, ctx).state
    const r = apply(
      plan,
      s,
      { _tag: "Reported", attempt: "run1.a..1" as AttemptId, report: report("failure", {}, "boom") },
      1,
      ctx,
    )
    expect(r.state.instances[0]?.state).toMatchObject({ _tag: "Finished", status: "failure" })
  })

  it("Flaky retry does not consume failuresUsed", () => {
    const jobs = [
      makeJob("a", {
        effect: {
          _tag: "Restartable",
          infrastructureRetries: 0,
          failureRetries: 1,
          retryTags: [],
          backoffMillis: 1_000,
        },
      }),
    ]
    const { plan, ctx, state } = boot(jobs)
    const run = (s: typeof state, attempt: string, tag: string, now: number) => {
      let x = apply(plan, s, { _tag: "Launched", attempt: attempt as AttemptId, sandbox: {} }, now, ctx).state
      x = apply(plan, x, { _tag: "Claimed", attempt: attempt as AttemptId, leaseUntil: 999_999_999 }, now, ctx).state
      return apply(
        plan,
        x,
        { _tag: "Reported", attempt: attempt as AttemptId, report: report("failure", {}, tag) },
        now,
        ctx,
      )
    }
    const r1 = run(state, "run1.a..1", "Flaky", 10)
    expect(r1.state.instances[0]?.state).toMatchObject({ _tag: "Attempting" })
    const tick2 = apply(plan, r1.state, { _tag: "Tick" }, 10 + 1_000, ctx)
    expect(launchAttempts(tick2.commands)).toEqual(["run1.a..2"])
    const s2 = tick2.state
    // The ordinary retry budget is still intact after the flaky one.
    const r2 = run(s2, "run1.a..2", "boom", 20)
    expect(r2.state.instances[0]?.state).toMatchObject({ _tag: "Attempting" })
    const s3 = apply(plan, r2.state, { _tag: "Tick" }, 20 + 1_000, ctx).state
    const r3 = run(s3, "run1.a..3", "boom", 30)
    expect(r3.state.instances[0]?.state).toMatchObject({ _tag: "Finished", status: "failure" })
  })

  it("deadline is claimed-at plus min(timeout, grant max); Restartable fails, Once goes Unknown", () => {
    const jobs = [
      makeJob("fast", { timeoutMillis: 5_000 }),
      makeJob("capped", { timeoutMillis: 60_000 }),
      makeJob("ship", { effect: onceEffect({ lock: lit("l") }), timeoutMillis: 5_000 }),
    ]
    const grants = {
      fast: autoGrant(),
      capped: autoGrant({ maxMillis: 2_000 }),
      ship: autoGrant(),
    }
    const { plan, ctx, state } = boot(jobs, { grants })
    expect(deadlineOf(jobs[0]!, grants["fast"], 100)).toBe(5_100)
    expect(deadlineOf(jobs[1]!, grants["capped"], 100)).toBe(2_100)
    let s = apply(plan, state, { _tag: "LockGranted", instance: keyOf("ship") }, 1, ctx).state
    for (const a of ["run1.fast..1", "run1.capped..1", "run1.ship..1"]) {
      s = apply(plan, s, { _tag: "Launched", attempt: a as AttemptId, sandbox: {} }, 100, ctx).state
      s = apply(plan, s, { _tag: "Claimed", attempt: a as AttemptId, leaseUntil: 999_999_999 }, 100, ctx).state
    }
    // capped hits its grant-capped deadline first.
    const t1 = apply(plan, s, { _tag: "Tick" }, 2_100, ctx)
    expect(t1.state.instances[1]?.state).toMatchObject({ _tag: "Finished", status: "failure" })
    expect(t1.state.instances[0]?.state).toMatchObject({ _tag: "Attempting" })
    const t2 = apply(plan, t1.state, { _tag: "Tick" }, 5_100, ctx)
    expect(t2.state.instances[0]?.state).toMatchObject({ _tag: "Finished", status: "failure" })
    expect(t2.state.instances[2]?.state).toMatchObject({ _tag: "Unknown" })
    expect(destroys(t2.commands)).toContain("run1.fast..1")
  })

  it("nextWake returns the earliest pending deadline", () => {
    const jobs = [makeJob("a", { timeoutMillis: 60_000 })]
    const { plan, ctx, state } = boot(jobs)
    expect(nextWake(plan, state, 0)).toBeNull()
    const s = apply(plan, state, { _tag: "Launched", attempt: "run1.a..1" as AttemptId, sandbox: {} }, 0, ctx).state
    expect(nextWake(plan, s, 0)).toBe(180_000)
  })
})

describe("reports and outputs", () => {
  it("successful report missing a Program output becomes a failure", () => {
    const jobs = [makeJob("a", { steps: [progStep("p")] })]
    const { plan, ctx, state } = boot(jobs)
    let s = apply(plan, state, { _tag: "Launched", attempt: "run1.a..1" as AttemptId, sandbox: {} }, 1, ctx).state
    s = apply(plan, s, { _tag: "Claimed", attempt: "run1.a..1" as AttemptId, leaseUntil: 999_999 }, 2, ctx).state
    const r = apply(
      plan,
      s,
      { _tag: "Reported", attempt: "run1.a..1" as AttemptId, report: report("success", { other: 1 }) },
      3,
      ctx,
    )
    expect(r.state.instances[0]?.state).toMatchObject({ _tag: "Finished", status: "failure" })
  })

  it("failed reports keep partial outputs; extra keys pass through untouched", () => {
    const jobs = [makeJob("a", { steps: [progStep("p")] })]
    const { plan, ctx, state } = boot(jobs)
    let s = apply(plan, state, { _tag: "Launched", attempt: "run1.a..1" as AttemptId, sandbox: {} }, 1, ctx).state
    s = apply(plan, s, { _tag: "Claimed", attempt: "run1.a..1" as AttemptId, leaseUntil: 999_999 }, 2, ctx).state
    const r = apply(
      plan,
      s,
      { _tag: "Reported", attempt: "run1.a..1" as AttemptId, report: report("failure", { p: 1, extra: 2 }, "x") },
      3,
      ctx,
    )
    expect(r.state.instances[0]?.state).toMatchObject({
      _tag: "Finished",
      status: "failure",
      outputs: { p: 1, extra: 2 },
    })
  })

  it("cancelled report finishes as cancelled even with outputs", () => {
    const jobs = [makeJob("a", { steps: [progStep("p")] })]
    const { plan, ctx, state } = boot(jobs)
    let s = apply(plan, state, { _tag: "Launched", attempt: "run1.a..1" as AttemptId, sandbox: {} }, 1, ctx).state
    s = apply(plan, s, { _tag: "Claimed", attempt: "run1.a..1" as AttemptId, leaseUntil: 999_999 }, 2, ctx).state
    const r = apply(
      plan,
      s,
      { _tag: "Reported", attempt: "run1.a..1" as AttemptId, report: report("cancelled", { p: 1 }) },
      3,
      ctx,
    )
    expect(r.state.instances[0]?.state).toMatchObject({ _tag: "Finished", status: "cancelled" })
  })
})

describe("commands and phases", () => {
  it("Publish fires on visible change only; WakeAt only for pending deadlines", () => {
    const jobs = [makeJob("a")]
    const { plan, ctx, state } = boot(jobs)
    const s = apply(plan, state, { _tag: "Launched", attempt: "run1.a..1" as AttemptId, sandbox: {} }, 1, ctx)
    expect(tags(s.commands)).toContain("Publish")
    const idle = apply(plan, s.state, { _tag: "Tick" }, 2, ctx)
    expect(tags(idle.commands)).toContain("WakeAt")
    expect(tags(idle.commands)).not.toContain("Publish")
  })

  it("done run: Tick is silent", () => {
    const jobs = [makeJob("a")]
    const { plan, ctx, state } = boot(jobs)
    let s = apply(plan, state, { _tag: "Launched", attempt: "run1.a..1" as AttemptId, sandbox: {} }, 1, ctx).state
    s = apply(plan, s, { _tag: "Claimed", attempt: "run1.a..1" as AttemptId, leaseUntil: 999_999 }, 2, ctx).state
    const done = apply(
      plan,
      s,
      { _tag: "Reported", attempt: "run1.a..1" as AttemptId, report: report("success") },
      3,
      ctx,
    )
    expect(done.state.phase).toBe("done")
    const idle = apply(plan, done.state, { _tag: "Tick" }, 999_999, ctx)
    expect(idle.commands).toEqual([])
  })

  it("replaying any event never relaunches or destroys and never leaves Finished", () => {
    const jobs = [makeJob("a"), makeJob("b", { needs: ["a"] })]
    const { plan, ctx, state } = boot(jobs)
    const applyOne = (
      st: typeof state,
      tag: "Launched" | "Claimed" | "Reported",
      now: number,
    ) => {
      if (tag === "Launched") {
        return apply(plan, st, { _tag: "Launched", attempt: "run1.a..1" as AttemptId, sandbox: {} }, now, ctx)
      }
      if (tag === "Claimed") {
        return apply(plan, st, { _tag: "Claimed", attempt: "run1.a..1" as AttemptId, leaseUntil: 999_999 }, now, ctx)
      }
      return apply(
        plan,
        st,
        { _tag: "Reported", attempt: "run1.a..1" as AttemptId, report: report("success") },
        now,
        ctx,
      )
    }
    let s = state
    for (const tag of ["Launched", "Claimed", "Reported"] as const) {
      s = applyOne(s, tag, 10).state
    }
    expect(s.instances[0]?.state).toMatchObject({ _tag: "Finished", status: "success" })
    for (const tag of ["Launched", "Claimed", "Reported"] as const) {
      const before = s
      const replayed = applyOne(s, tag, 20)
      s = replayed.state
      // Replay is a fixed point on instances (seq still advances) and emits nothing.
      expect(s.instances).toEqual(before.instances)
      expect(replayed.commands).toEqual([])
      expect(s.instances[0]?.state).toMatchObject({ _tag: "Finished", status: "success" })
    }
  })

  it("verdict: pending until done; all-skipped fails unless pass", () => {
    const jobs = [makeJob("a", { when: lit(false) })]
    const failPlan = makePlan(jobs)
    const { state: failState } = boot(jobs, { plan: failPlan })
    expect(verdictOf(failPlan, failState)).toBe("failure")

    const passPlan = makePlan(jobs, { whenNothingRuns: "pass" })
    const { state: passState } = boot(jobs, { plan: passPlan })
    expect(verdictOf(passPlan, passState)).toBe("success")
  })

  it("verdict is pending while work remains", () => {
    const jobs = [makeJob("a")]
    const { plan, state } = boot(jobs)
    expect(verdictOf(plan, state)).toBe("pending")
  })

  it("initial sets planning state with empty extra", () => {
    const s = initial({ run: rid("r1"), pipeline: "ci", event: { a: 1 }, inputs: {} })
    expect(s.phase).toBe("planning")
    expect(s.instances).toEqual([])
    expect(s.seq).toBe(0)
    expect(s.extra.instances).toEqual({})
  })
})
