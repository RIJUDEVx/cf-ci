import { describe, expect, it } from "vitest"
import type { AttemptId } from "@cf-ci/plan"
import { metaKey, verdictOf } from "../src/index.ts"
import { apply, boot, instanceState, keyOf, launchAttempts, makeJob, report } from "./helper.ts"
import type { ExtendedRunState } from "../src/index.ts"

/**
 * A flaky retry narrows its shard to the files that failed on the previous attempt. These tests name the silent,
 * destructive defects of that narrowing in the reducer:
 * - the marker set by an ordinary failure retry, or left behind after a flaky one, narrows a shard that must run whole;
 * - a narrowed retry that passes not counting as the job passing (a green job turned red, or a red one green);
 * - the marker naming the wrong attempt, so the server reads another attempt's failed files.
 */

const failureRetries = (n: number): ReturnType<typeof makeJob>["effect"] => ({
  _tag: "Restartable",
  infrastructureRetries: 0,
  failureRetries: n,
  retryTags: [],
  backoffMillis: 1_000,
})

const attemptOf = (id: string): AttemptId => id as AttemptId

const failOnce = (
  plan: Parameters<typeof apply>[0],
  state: ExtendedRunState,
  ctx: Parameters<typeof apply>[4],
  attempt: string,
  tag: string,
  now: number,
): ExtendedRunState => {
  let s = apply(plan, state, { _tag: "Launched", attempt: attemptOf(attempt), sandbox: {} }, now, ctx).state
  s = apply(plan, s, { _tag: "Claimed", attempt: attemptOf(attempt), leaseUntil: 999_999_999 }, now, ctx).state
  return apply(plan, s, { _tag: "Reported", attempt: attemptOf(attempt), report: report("failure", {}, tag) }, now, ctx).state
}

const flakyFromOf = (state: ExtendedRunState, job: string): string | undefined =>
  state.extra.instances[metaKey(keyOf(job))]?.flakyFrom

describe("flaky retry narrowing", () => {
  it("marks the failed attempt on the flaky retry, and clears it once an attempt passes", () => {
    const { plan, ctx, state } = boot([makeJob("a", { effect: failureRetries(0) })])
    const failed = failOnce(plan, state, ctx, "run1.a..1", "Flaky", 10)
    expect(flakyFromOf(failed, "a")).toBe("run1.a..1")
    const retry = apply(plan, failed, { _tag: "Tick" }, 10 + 2_000, ctx)
    expect(launchAttempts(retry.commands)).toEqual(["run1.a..2"])
    // Still marked while the retry runs: a launch failure relaunches the same narrowed attempt.
    expect(flakyFromOf(retry.state, "a")).toBe("run1.a..1")
    let s = apply(plan, retry.state, { _tag: "Launched", attempt: attemptOf("run1.a..2"), sandbox: {} }, 30, ctx).state
    s = apply(plan, s, { _tag: "Claimed", attempt: attemptOf("run1.a..2"), leaseUntil: 999_999_999 }, 30, ctx).state
    const passed = apply(
      plan,
      s,
      { _tag: "Reported", attempt: attemptOf("run1.a..2"), report: report("success") },
      40,
      ctx,
    ).state
    expect(instanceState(passed, "a")).toMatchObject({ _tag: "Finished", status: "success" })
    expect(verdictOf(plan, passed)).toBe("success")
    expect(flakyFromOf(passed, "a")).toBeUndefined()
  })

  it("an ordinary failure retry is not narrowed", () => {
    const { plan, ctx, state } = boot([makeJob("a", { effect: failureRetries(1) })])
    const failed = failOnce(plan, state, ctx, "run1.a..1", "boom", 10)
    expect(flakyFromOf(failed, "a")).toBeUndefined()
    const retry = apply(plan, failed, { _tag: "Tick" }, 10 + 1_000, ctx)
    expect(launchAttempts(retry.commands)).toEqual(["run1.a..2"])
    expect(flakyFromOf(retry.state, "a")).toBeUndefined()
  })

  it("a second flaky failure spends the ordinary retry: no narrowing on that attempt or the next", () => {
    const { plan, ctx, state } = boot([makeJob("a", { effect: failureRetries(1) })])
    const first = failOnce(plan, state, ctx, "run1.a..1", "Flaky", 10)
    const flakyRetry = apply(plan, first, { _tag: "Tick" }, 10 + 1_000, ctx).state
    expect(flakyFromOf(flakyRetry, "a")).toBe("run1.a..1")
    // flakyUsed is spent: this failure takes the ordinary retry, which reruns the whole shard.
    const second = failOnce(plan, flakyRetry, ctx, "run1.a..2", "Flaky", 20)
    expect(flakyFromOf(second, "a")).toBeUndefined()
    const ordinaryRetry = apply(plan, second, { _tag: "Tick" }, 20 + 1_000, ctx).state
    expect(flakyFromOf(ordinaryRetry, "a")).toBeUndefined()
  })
})
