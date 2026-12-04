/** A queued launch waits for the Hub's offer, not on its own clock, in @cf-ci/run.
 *
 *  Each test names a silent, destructive defect it guards:
 *  - a queued launch still retrying every 2 s (the Hub's order never takes effect, and one job keeps the slot);
 *  - a Hub offer that changes nothing, so the queue only ever moves at the fallback;
 *  - a second offer, or a repeated message, launching the same job twice;
 *  - a cancelled job relaunched by an offer that arrived after the cancel;
 *  - a lost offer leaving the job waiting forever (the fallback never fires).
 */

import { describe, expect, it } from "vitest"
import type { AttemptId, Plan } from "@cf-ci/plan"
import { LaunchError } from "@cf-ci/plan"
import { metaKey, step, WAIT_FALLBACK_MILLIS, type ExtendedRunState, type RunInput, type StepCtx } from "../src/index.ts"
import { boot, instanceState, keyOf, launchAttempts, makeJob, report } from "./helper.ts"

const run = (
  plan: Plan,
  state: ExtendedRunState,
  event: RunInput,
  now: number,
  ctx: StepCtx,
): { readonly state: ExtendedRunState; readonly commands: ReadonlyArray<unknown> } =>
  step(plan, state, event, now, ctx) as { readonly state: ExtendedRunState; readonly commands: ReadonlyArray<unknown> }

const failed = (attempt: string, kind: "full" | "capacity", waitMillis?: number): RunInput => ({
  _tag: "LaunchFailed",
  attempt: attempt as AttemptId,
  error: new LaunchError({ kind, message: kind }),
  ...(waitMillis === undefined ? {} : { waitMillis }),
})

const retryAtOf = (state: ExtendedRunState, jobId: string): number | undefined =>
  state.extra.instances[metaKey(keyOf(jobId))]?.retryAt

describe("a launch queued at the Hub", () => {
  it("waits for the fallback time, not the 2 s loop", () => {
    const { plan, ctx, state } = boot([makeJob("a")])
    const wait = run(plan, state, failed("run1.a..1", "capacity", WAIT_FALLBACK_MILLIS), 100, ctx)
    expect(retryAtOf(wait.state, "a")).toBe(100 + WAIT_FALLBACK_MILLIS)
    expect(launchAttempts(run(plan, wait.state, { _tag: "Tick" }, 2_100, ctx).commands)).toEqual([])
  })

  it("still retries at the fallback when the Hub's offer was lost", () => {
    const { plan, ctx, state } = boot([makeJob("a")])
    const wait = run(plan, state, failed("run1.a..1", "capacity", WAIT_FALLBACK_MILLIS), 100, ctx)
    expect(launchAttempts(run(plan, wait.state, { _tag: "Tick" }, 100 + WAIT_FALLBACK_MILLIS, ctx).commands)).toEqual(["run1.a..2"])
  })

  it("tries at once when the Hub offers it, before the fallback", () => {
    const { plan, ctx, state } = boot([makeJob("a")])
    const wait = run(plan, state, failed("run1.a..1", "capacity", WAIT_FALLBACK_MILLIS), 100, ctx)
    const offered = run(plan, wait.state, { _tag: "CapacityReady", instance: keyOf("a") }, 1_100, ctx)
    expect(launchAttempts(offered.commands)).toEqual(["run1.a..2"])
  })

  it("launches nothing twice from a repeated offer", () => {
    const { plan, ctx, state } = boot([makeJob("a")])
    const wait = run(plan, state, failed("run1.a..1", "full", WAIT_FALLBACK_MILLIS), 100, ctx)
    const offered = run(plan, wait.state, { _tag: "CapacityReady", instance: keyOf("a") }, 1_100, ctx)
    expect(launchAttempts(offered.commands)).toEqual(["run1.a..1"])
    const again = run(plan, offered.state, { _tag: "CapacityReady", instance: keyOf("a") }, 1_200, ctx)
    expect(launchAttempts(again.commands)).toEqual([])
  })

  it("does not relaunch a job cancelled while it waited", () => {
    const { plan, ctx, state } = boot([makeJob("a")])
    const wait = run(plan, state, failed("run1.a..1", "capacity", WAIT_FALLBACK_MILLIS), 100, ctx)
    const cancelled = run(plan, wait.state, { _tag: "CancelRequested", by: "person", instance: keyOf("a") }, 200, ctx)
    expect(instanceState(cancelled.state, "a")).toMatchObject({ _tag: "Finished", status: "cancelled" })
    expect(launchAttempts(run(plan, cancelled.state, { _tag: "CapacityReady", instance: keyOf("a") }, 300, ctx).commands)).toEqual([])
  })

  it("does not shorten an ordinary failure retry's backoff", () => {
    const { plan, ctx, state } = boot([makeJob("a", {
      effect: { _tag: "Restartable", infrastructureRetries: 0, failureRetries: 1, retryTags: [], backoffMillis: 30_000 },
    })])
    const attempt = "run1.a..1" as AttemptId
    let s = run(plan, state, { _tag: "Launched", attempt, sandbox: {} }, 10, ctx).state
    s = run(plan, s, { _tag: "Claimed", attempt, leaseUntil: 999_999_999 }, 10, ctx).state
    s = run(plan, s, { _tag: "Reported", attempt, report: report("failure", {}, "boom") }, 20, ctx).state
    expect(launchAttempts(run(plan, s, { _tag: "CapacityReady", instance: keyOf("a") }, 30, ctx).commands)).toEqual([])
  })
})
