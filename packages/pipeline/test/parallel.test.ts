import { describe as suite, expect, it } from "vitest"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { decodePlan, Plan, PlanInvalid } from "@cf-ci/plan"
import type { BundleDigest } from "@cf-ci/plan"
import { describe, Job, Pipeline, Repository, Step, Trigger } from "../src/index.ts"

// A parallel group runs as one unit, so the wrong grouping is silent and
// destructive: steps that must run together would run apart, or apart steps
// together. These prove the group is stamped, fresh per call, and survives
// encode/decode; and that a reused group number after other steps is rejected.

const bundle = "test-bundle-digest" as BundleDigest

const repository = Repository.make({
  pipelines: [
    Pipeline.make("parallel", { on: [Trigger.manual()] }, Effect.fn(function* () {
      yield* Job.make("build", {}, Effect.gen(function* () {
        yield* Step.parallel(Step.sh`echo a`, Step.sh`echo b`)
        yield* Step.sh`echo c`
        yield* Step.parallel(Step.sh`echo d`, Step.sh`echo e`)
      }))
    })),
  ],
  reads: [],
})

const planStepsOf = async () => {
  const { plan } = await Effect.runPromise(describe(repository, { files: {}, bundle }))
  return plan.pipelines[0]?.jobs[0]?.steps ?? []
}

suite("Step.parallel", () => {
  it("stamps one fresh group per call; a step after does not share it", async () => {
    const steps = await planStepsOf()
    expect(steps).toHaveLength(5)
    const groups = steps.map((step) => step.group)
    expect(typeof groups[0]).toBe("number")
    expect(groups[1]).toBe(groups[0])
    expect(groups[2]).toBeUndefined()
    expect(typeof groups[3]).toBe("number")
    expect(groups[4]).toBe(groups[3])
    expect(groups[3]).not.toBe(groups[0])
  })

  it("refuses a nested Step.parallel", async () => {
    const bad = Repository.make({
      pipelines: [
        Pipeline.make("parallel", { on: [Trigger.manual()] }, Effect.fn(function* () {
          yield* Job.make("build", {}, Step.parallel(Step.parallel(Step.sh`echo x`)))
        })),
      ],
      reads: [],
    })
    const error = await Effect.runPromise(Effect.flip(describe(bad, { files: {}, bundle })))
    expect(error).toBeInstanceOf(PlanInvalid)
    expect(error.problems.map((p) => p.message).join("\n")).toContain("parallel")
  })

  it("group survives plan encode/decode", async () => {
    const { plan } = await Effect.runPromise(describe(repository, { files: {}, bundle }))
    const encoded = Schema.encodeSync(Plan)(plan) as unknown
    const decoded = await Effect.runPromise(decodePlan(new TextEncoder().encode(JSON.stringify(encoded))))
    const groups = (decoded.plan.pipelines[0]?.jobs[0]?.steps ?? []).map((step) => step.group)
    expect(groups).toHaveLength(5)
    expect(groups[1]).toBe(groups[0])
    expect(groups[2]).toBeUndefined()
    expect(groups[4]).toBe(groups[3])
    expect(groups[3]).not.toBe(groups[0])
  })

  it("decodePlan rejects a group seen again after another step", async () => {
    const { plan } = await Effect.runPromise(describe(repository, { files: {}, bundle }))
    const raw = JSON.parse(JSON.stringify(Schema.encodeSync(Plan)(plan))) as {
      pipelines: Array<{ jobs: Array<{ steps: Array<unknown> }> }>
    }
    const steps = raw.pipelines[0]?.jobs[0]?.steps ?? []
    expect(steps).toHaveLength(5)
    // Group, ungrouped, same group: the first group split in two.
    const reordered = [steps[0], steps[2], steps[1], steps[3], steps[4]]
    const mutated = {
      ...raw,
      pipelines: [{ ...raw.pipelines[0], jobs: [{ ...raw.pipelines[0]?.jobs[0], steps: reordered }] }],
    }
    const error = await Effect.runPromise(Effect.flip(decodePlan(new TextEncoder().encode(JSON.stringify(mutated)))))
    expect(error).toBeInstanceOf(PlanInvalid)
    expect(error.problems.map((p) => p.message).join("\n")).toContain("non-consecutive")
  })
})
