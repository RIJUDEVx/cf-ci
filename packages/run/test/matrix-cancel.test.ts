import { describe, expect, it } from "vitest"
import type { AttemptId } from "@cf-ci/plan"
import { CANCEL_ACK_MILLIS } from "../src/index.ts"
import { apply, boot, instanceState, keyOf, lit, makeJob, report } from "./helper.ts"

/** A matrix job whose `over` reads the `items` output of `producer`. */
const overProducer = (producer: string) =>
  makeJob("shard", {
    needs: [producer],
    matrix: {
      over: { _tag: "Output", step: "items" },
      key: { _tag: "Element" },
      max: 4,
      concurrency: 2,
      failFast: false,
    },
  })

const claim = (
  plan: ReturnType<typeof boot>["plan"],
  ctx: ReturnType<typeof boot>["ctx"],
  state: ReturnType<typeof boot>["state"],
  attempt: string,
) => {
  let s = apply(plan, state, { _tag: "Launched", attempt: attempt as AttemptId, sandbox: {} }, 1, ctx).state
  s = apply(plan, s, { _tag: "Claimed", attempt: attempt as AttemptId, leaseUntil: 999_999 }, 2, ctx).state
  return s
}

const noFailure = (state: ReturnType<typeof boot>["state"]): void => {
  expect(
    state.instances.some((e) => e.state._tag === "Finished" && e.state.status === "failure"),
  ).toBe(false)
}

describe("matrix with an unexpanded over at cancel", () => {
  it("run-level cancel while the producer runs ends the matrix as cancelled, not failed", () => {
    const { plan, ctx, state } = boot([makeJob("list"), overProducer("list")])
    let s = claim(plan, ctx, state, "run1.list..1")
    s = apply(plan, s, { _tag: "CancelRequested", by: "op" }, 3, ctx).state
    // The matrix never started, so the same step ends it as cancelled outright.
    expect(instanceState(s, "shard")).toMatchObject({ _tag: "Finished", status: "cancelled" })
    s = apply(plan, s, { _tag: "Tick" }, 3 + CANCEL_ACK_MILLIS + 1, ctx).state
    expect(s.instances).toHaveLength(2)
    expect(instanceState(s, "list")).toMatchObject({ _tag: "Finished", status: "cancelled" })
    expect(instanceState(s, "shard")).toMatchObject({ _tag: "Finished", status: "cancelled" })
    noFailure(s)
    expect(s.phase).toBe("done")
  })

  it("a matrix whose producer was skipped is skipped, like a plain dependent", () => {
    const { plan, ctx, state } = boot([makeJob("a", { when: lit(false) }), overProducer("a")])
    // The producer is skipped in the same boot step, but the matrix waits for
    // terminal needs before judging its Absent `over`.
    expect(instanceState(state, "shard")).toBeUndefined()
    const s = apply(plan, state, { _tag: "Tick" }, 1, ctx).state
    expect(instanceState(s, "a")).toMatchObject({ _tag: "Finished", status: "skipped" })
    expect(instanceState(s, "shard")).toMatchObject({ _tag: "Finished", status: "skipped" })
    noFailure(s)
  })

  it("a matrix whose producer failed is skipped, like a plain dependent", () => {
    const { plan, ctx, state } = boot([makeJob("a"), overProducer("a")])
    const s = apply(
      plan,
      claim(plan, ctx, state, "run1.a..1"),
      { _tag: "Reported", attempt: "run1.a..1" as AttemptId, report: report("failure", {}, "boom") },
      3,
      ctx,
    ).state
    expect(instanceState(s, "a")).toMatchObject({ _tag: "Finished", status: "failure" })
    expect(instanceState(s, "shard")).toMatchObject({ _tag: "Finished", status: "skipped" })
  })

  it("a matrix whose producer was cancelled alone is skipped, not cancelled", () => {
    const { plan, ctx, state } = boot([makeJob("a"), overProducer("a")])
    const s = apply(plan, state, { _tag: "CancelRequested", by: "op", instance: keyOf("a") }, 1, ctx).state
    expect(instanceState(s, "a")).toMatchObject({ _tag: "Finished", status: "cancelled" })
    expect(instanceState(s, "shard")).toMatchObject({ _tag: "Finished", status: "skipped" })
    noFailure(s)
  })

  it("an over that is not an array still fails", () => {
    const { state } = boot([
      makeJob("m", {
        matrix: { over: lit(5), key: { _tag: "Element" }, max: 4, concurrency: 2, failFast: false },
      }),
    ])
    expect(instanceState(state, "m")).toMatchObject({ _tag: "Finished", status: "failure" })
  })

  it("run-level cancel wins over an author-error over: never-started ends cancelled", () => {
    const { plan, ctx, state } = boot([
      makeJob("list"),
      makeJob("shard", {
        needs: ["list"],
        matrix: { over: lit(5), key: { _tag: "Element" }, max: 4, concurrency: 2, failFast: false },
      }),
    ])
    let s = claim(plan, ctx, state, "run1.list..1")
    s = apply(plan, s, { _tag: "CancelRequested", by: "op" }, 3, ctx).state
    s = apply(plan, s, { _tag: "Tick" }, 3 + CANCEL_ACK_MILLIS + 1, ctx).state
    expect(instanceState(s, "list")).toMatchObject({ _tag: "Finished", status: "cancelled" })
    expect(instanceState(s, "shard")).toMatchObject({ _tag: "Finished", status: "cancelled" })
    noFailure(s)
  })
})
