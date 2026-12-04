// Failure-first tests for dynamic split failFast, flaky-only retries (item 3.8),
// and fork / required-reviewer approval gating in the Run reducer (item 4.11):
//  1. A dynamic split with failFast: true cancelling running siblings and skipping queued ones on real failure.
//  2. A transient Flaky failure on a failFast split retrying once BEFORE triggering failFast across siblings.
//  3. Non-Flaky failures never earning a flaky retry when failureRetries is 0.
//  4. Fork PRs (`start: "needs-approval"`) and environment gates (`Job.once`) blocking execution and dependents
//     until a digest-matched `Approved` arrives, or failing cleanly on `Rejected`.
import { describe, expect, it } from "vitest"
import type { AttemptId } from "@cf-ci/plan"
import { initial, metaKey, step, verdictOf, type ExtendedRunState } from "../src/index.ts"
import { apply, boot, digest, grantsFor, instanceState, keyOf, launchAttempts, lit, makeCtx, makeJob, makePlan, onceEffect, report, rid, testFiles } from "./helper.ts"

const attempt = (id: string): AttemptId => id as AttemptId

const claimShard = (
  plan: ReturnType<typeof makePlan>,
  state: ExtendedRunState,
  ctx: ReturnType<typeof makeCtx>,
  att: string,
  now: number,
): ExtendedRunState => {
  let s = apply(plan, state, { _tag: "Launched", attempt: attempt(att), sandbox: { id: 1 } }, now, ctx).state
  return apply(plan, s, { _tag: "Claimed", attempt: attempt(att), leaseUntil: now + 60_000 }, now, ctx).state
}

describe("dynamic split failFast & flaky-only retry (3.8)", () => {
  const dynamicFailFastPlan = (shards: number, files: ReadonlyArray<string>, opts?: { readonly concurrency?: number; readonly failureRetries?: number }) => {
    const j = makeJob("unit", {
      effect: {
        _tag: "Restartable",
        infrastructureRetries: 0,
        failureRetries: opts?.failureRetries ?? 0,
        retryTags: [],
        backoffMillis: 1_000,
      },
      matrix: {
        over: {
          _tag: "Split",
          files: { _tag: "FilesList", globs: ["**/*.test.ts"] },
          shards,
          suite: "ci/unit",
          dynamic: true,
        },
        key: { _tag: "Op", op: "concat", args: [{ _tag: "Get", of: { _tag: "Element" }, key: "index" }] },
        max: shards,
        concurrency: opts?.concurrency ?? shards,
        failFast: true,
      },
    })
    const plan = makePlan([j])
    const ctx = makeCtx(plan, testFiles({ list: () => [...files] }))
    const booted = step(
      plan,
      initial({ run: rid("run1"), pipeline: "ci", event: {}, inputs: {} }),
      { _tag: "Planned", digest: digest("plan-digest-1"), grants: grantsFor([j]) },
      0,
      ctx,
    )
    return { plan, ctx, state: booted.state, commands: booted.commands as ReadonlyArray<{ readonly _tag: string; readonly attempt?: string }> }
  }

  it("cancels running siblings and skips queued shards on a non-flaky failure", () => {
    const { plan, ctx, state } = dynamicFailFastPlan(3, ["a.test.ts", "b.test.ts", "c.test.ts"], { concurrency: 2 })
    // Shards 0 and 1 launch (`concurrency: 2`); shard 2 stays Blocked.
    let s = claimShard(plan, state, ctx, "run1.unit.0.1", 10)
    s = claimShard(plan, s, ctx, "run1.unit.1.1", 11)
    expect(instanceState(s, "unit", "2")).toEqual({ _tag: "Blocked" })

    const failed = apply(
      plan,
      s,
      { _tag: "Reported", attempt: attempt("run1.unit.0.1"), report: report("failure", {}, "AssertionError") },
      20,
      ctx,
    )
    // Never earns a flaky retry when failure tag is AssertionError.
    expect(instanceState(failed.state, "unit", "0")).toMatchObject({ _tag: "Finished", status: "failure" })
    expect(failed.state.extra.instances[metaKey(keyOf("unit", "0"))]?.flakyFrom).toBeUndefined()
    // Running sibling 1 gets Cancel; queued shard 2 is skipped immediately.
    expect(failed.commands.some((c) => (c as { readonly _tag: string; readonly attempt?: string })._tag === "Cancel" && (c as { readonly attempt?: string }).attempt === "run1.unit.1.1")).toBe(true)
    expect(instanceState(failed.state, "unit", "2")).toMatchObject({ _tag: "Finished", status: "skipped" })

    const siblingCancelled = apply(
      plan,
      failed.state,
      { _tag: "Reported", attempt: attempt("run1.unit.1.1"), report: report("cancelled") },
      25,
      ctx,
    )
    expect(verdictOf(plan, siblingCancelled.state)).toBe("failure")
  })

  it("retries a Flaky shard once before triggering failFast on healthy siblings, then passes", () => {
    const { plan, ctx, state } = dynamicFailFastPlan(2, ["a.test.ts", "b.test.ts"], { failureRetries: 0 })
    let s = claimShard(plan, state, ctx, "run1.unit.0.1", 10)
    s = claimShard(plan, s, ctx, "run1.unit.1.1", 11)

    // Shard 0 reports Flaky: must retry cleanly in <=2s WITHOUT cancelling shard 1!
    const flakyStep = apply(
      plan,
      s,
      { _tag: "Reported", attempt: attempt("run1.unit.0.1"), report: report("failure", {}, "Flaky") },
      20,
      ctx,
    )
    expect(flakyStep.commands.some((c) => (c as { readonly _tag: string })._tag === "Cancel")).toBe(false)
    expect(flakyStep.state.extra.instances[metaKey(keyOf("unit", "0"))]?.flakyFrom).toBe("run1.unit.0.1")
    expect(instanceState(flakyStep.state, "unit", "0")).toMatchObject({ _tag: "Attempting", state: { _tag: "Lost", reason: "retry-backoff" } })

    // Shard 1 finishes green meanwhile.
    const siblingPassed = apply(
      plan,
      flakyStep.state,
      { _tag: "Reported", attempt: attempt("run1.unit.1.1"), report: report("success") },
      30,
      ctx,
    ).state

    // At 1020 ms (backoff 1000 <= 2000), shard 0 launches attempt 2 (narrowed flaky retry).
    const retryLaunch = apply(plan, siblingPassed, { _tag: "Tick" }, 1020, ctx)
    expect(launchAttempts(retryLaunch.commands)).toEqual(["run1.unit.0.2"])
    s = claimShard(plan, retryLaunch.state, ctx, "run1.unit.0.2", 1030)
    const allGreen = apply(
      plan,
      s,
      { _tag: "Reported", attempt: attempt("run1.unit.0.2"), report: report("success") },
      1040,
      ctx,
    ).state
    expect(verdictOf(plan, allGreen)).toBe("success")
    expect(allGreen.extra.instances[metaKey(keyOf("unit", "0"))]?.flakyFrom).toBeUndefined()
  })

  it("triggers failFast on a second Flaky failure once the 1-per-instance flaky budget is spent", () => {
    const { plan, ctx, state } = dynamicFailFastPlan(2, ["a.test.ts", "b.test.ts"], { failureRetries: 0 })
    let s = claimShard(plan, state, ctx, "run1.unit.0.1", 10)
    s = claimShard(plan, s, ctx, "run1.unit.1.1", 11)
    s = apply(plan, s, { _tag: "Reported", attempt: attempt("run1.unit.0.1"), report: report("failure", {}, "Flaky") }, 20, ctx).state
    s = apply(plan, s, { _tag: "Tick" }, 1020, ctx).state
    s = claimShard(plan, s, ctx, "run1.unit.0.2", 1030)
    const secondFail = apply(
      plan,
      s,
      { _tag: "Reported", attempt: attempt("run1.unit.0.2"), report: report("failure", {}, "Flaky") },
      1040,
      ctx,
    )
    expect(instanceState(secondFail.state, "unit", "0")).toMatchObject({ _tag: "Finished", status: "failure" })
    expect(secondFail.commands.some((c) => (c as { readonly _tag: string; readonly attempt?: string })._tag === "Cancel" && (c as { readonly attempt?: string }).attempt === "run1.unit.1.1")).toBe(true)
  })
})

describe("fork & required-reviewer approval gates (4.11)", () => {
  it("holds a fork job and its dependents until digest-matched approval arrives", () => {
    const build = makeJob("build")
    const test = makeJob("test", { needs: ["build"] })
    const grants = {
      [build.id]: grantsFor([build])[build.id]!,
      [test.id]: grantsFor([test])[test.id]!,
    }
    grants[build.id] = { ...grants[build.id]!, start: "needs-approval" }
    const { plan, ctx, state, commands } = boot([build, test], { grants })
    expect(launchAttempts(commands)).toEqual([])
    expect(state.phase).toBe("waiting-for-person")
    expect(instanceState(state, "build")).toMatchObject({ _tag: "AwaitingApproval" })
    expect(instanceState(state, "test")).toEqual({ _tag: "Blocked" })

    // Stale plan digest approval is ignored.
    const wrongDigest = apply(
      plan,
      state,
      { _tag: "Approved", instance: keyOf("build"), by: "maintainer", plan: digest("wrong-digest") },
      5,
      ctx,
    )
    expect(launchAttempts(wrongDigest.commands)).toEqual([])
    expect(wrongDigest.state.phase).toBe("waiting-for-person")

    // Exact digest approval launches build, keeping test blocked until build finishes.
    const approved = apply(
      plan,
      wrongDigest.state,
      { _tag: "Approved", instance: keyOf("build"), by: "maintainer", plan: digest("plan-digest-1") },
      10,
      ctx,
    )
    expect(launchAttempts(approved.commands)).toEqual(["run1.build..1"])
    expect(approved.state.phase).toBe("active")
    expect(instanceState(approved.state, "test")).toEqual({ _tag: "Blocked" })
  })

  it("blocks environment-gated Once deploy until required reviewer approves, and rejects cleanly on denial", () => {
    const deploy = makeJob("deploy", { effect: onceEffect({ lock: lit("prod-lock"), environment: "production" }) })
    const after = makeJob("smoke", { needs: ["deploy"] })
    const b1 = boot([deploy, after])
    expect(b1.state.phase).toBe("waiting-for-person")
    expect(instanceState(b1.state, "deploy")).toMatchObject({ _tag: "AwaitingApproval", environment: "production" })
    expect(launchAttempts(b1.commands)).toEqual([])

    const denied = apply(
      b1.plan,
      b1.state,
      { _tag: "Rejected", instance: keyOf("deploy"), reason: "required reviewer monalisa has not approved" },
      15,
      b1.ctx,
    ).state
    expect(instanceState(denied, "deploy")).toMatchObject({ _tag: "Finished", status: "failure" })
    expect(instanceState(denied, "smoke")).toMatchObject({ _tag: "Finished", status: "skipped" })
    expect(verdictOf(b1.plan, denied)).toBe("failure")

    // Approval path: environment-gated Once acquires lock, runs deploy, releases lock, then unblocks smoke.
    const b2 = boot([deploy, after])
    const approved = apply(
      b2.plan,
      b2.state,
      { _tag: "Approved", instance: keyOf("deploy"), by: "monalisa", plan: digest("plan-digest-1") },
      20,
      b2.ctx,
    )
    expect(instanceState(approved.state, "deploy")).toMatchObject({ _tag: "AwaitingLock" })
    expect(launchAttempts(approved.commands)).toEqual([])
    const locked = apply(b2.plan, approved.state, { _tag: "LockGranted", instance: keyOf("deploy") }, 21, b2.ctx)
    expect(launchAttempts(locked.commands)).toEqual(["run1.deploy..1"])
  })
})
