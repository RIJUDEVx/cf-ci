import { describe as suite, expect, it } from "vitest"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { canonicalJson, decodePlan, Plan } from "@cf-ci/plan"
import type { BundleDigest } from "@cf-ci/plan"
import { describe, Expr, Job, Pipeline, Repository, Step, Trigger } from "@cf-ci/pipeline"
import { gate, release } from "./paper.test.ts"

// The paper-test repository (a monorepo's gate and deploy conditions)
// describes to a plan that decodePlan accepts, byte-identically twice.

const repository = Repository.make({ pipelines: [gate, release], reads: [] })
const bundle = "test-bundle-digest" as BundleDigest

const planBytes = async (): Promise<{ readonly bytes: Uint8Array; readonly programs: number }> => {
  const { plan, programs } = await Effect.runPromise(describe(repository, { files: {}, bundle }))
  const encoded = Schema.encodeSync(Plan)(plan) as unknown
  return { bytes: new TextEncoder().encode(canonicalJson(encoded)), programs: programs.size }
}

suite("paper-test round trip", () => {
  it("describes the same source to byte-identical plans", async () => {
    const first = await planBytes()
    const second = await planBytes()
    expect(first.programs).toBeGreaterThan(0)
    expect(Buffer.from(second.bytes).toString()).toBe(Buffer.from(first.bytes).toString())
  })

  it("describes a plan that decodePlan accepts", async () => {
    const { bytes } = await planBytes()
    const decoded = await Effect.runPromise(decodePlan(bytes))
    expect(decoded.digest).toMatch(/^[0-9a-f]{64}$/)
    expect(decoded.plan.pipelines.map((p) => p.name)).toEqual(["Quality Gate", "release"])
    const jobs = decoded.plan.pipelines.flatMap((p) => p.jobs.map((j) => j.id))
    expect(jobs).toContain("Quality Gate/gate-shop")
    expect(jobs).toContain("release/ship-shop-qa")
    expect(jobs).toContain("release/same-tree-verdict")
  })

  it("roundtrips MergeGroup trigger and omits unset new job fields from canonical JSON", async () => {
    const makeMg = (workspaceInMemory?: boolean) =>
      Pipeline.make(
        "mg",
        { on: [Trigger.mergeGroup({ branches: ["main"] }), Trigger.mergeGroup()] },
        ({ event }) => Job.make("check", {
          when: Expr.eq(event.kind, "merge_group"),
          ...(workspaceInMemory === undefined ? {} : { workspaceInMemory }),
        }, Step.sh`echo ok`),
      )
    const descBase = await Effect.runPromise(describe(Repository.make({ pipelines: [makeMg()], reads: [] }), { files: {}, bundle }))
    const descFalse = await Effect.runPromise(describe(Repository.make({ pipelines: [makeMg(false)], reads: [] }), { files: {}, bundle }))

    const bytesBase = new TextEncoder().encode(canonicalJson(Schema.encodeSync(Plan)(descBase.plan) as unknown))
    const bytesFalse = new TextEncoder().encode(canonicalJson(Schema.encodeSync(Plan)(descFalse.plan) as unknown))
    expect(Buffer.from(bytesFalse).toString()).toBe(Buffer.from(bytesBase).toString())

    const decoded = await Effect.runPromise(decodePlan(bytesBase))
    expect(decoded.plan.pipelines[0]?.on).toEqual([
      { _tag: "MergeGroup", branches: ["main"] },
      { _tag: "MergeGroup", branches: [] },
    ])
    const job = decoded.plan.pipelines[0]?.jobs[0]
    expect(job?.workspaceInMemory).toBeUndefined()
    expect(job?.tmpInMemory).toBeUndefined()
    expect(job?.holdOnFailureMillis).toBeUndefined()
    expect(job?.previewPort).toBeUndefined()
  })

  it("roundtrips workspaceInMemory, tmpInMemory, holdOnFailure, and previewPort", async () => {
    const p = Pipeline.make(
      "debug",
      { on: [Trigger.manual()] },
      () => Job.make(
        "dev",
        { workspaceInMemory: true, tmpInMemory: false, holdOnFailure: "5 minutes", previewPort: 3000 },
        Step.sh`echo hi`,
      ),
    )
    const { plan } = await Effect.runPromise(describe(Repository.make({ pipelines: [p], reads: [] }), { files: {}, bundle }))
    const bytes = new TextEncoder().encode(canonicalJson(Schema.encodeSync(Plan)(plan) as unknown))
    const decoded = await Effect.runPromise(decodePlan(bytes))
    const job = decoded.plan.pipelines[0]?.jobs[0]
    expect(job?.workspaceInMemory).toBe(true)
    expect(job?.tmpInMemory).toBe(false)
    expect(job?.holdOnFailureMillis).toBe(300_000)
    expect(job?.previewPort).toBe(3000)
  })

  it("roundtrips pipeline statusContext, statusDescriptions, and job commitStatus", async () => {
    const p = Pipeline.make(
      "ci",
      {
        on: [Trigger.push()],
        statusContext: "ci/all",
        statusDescriptions: { pending: "Running", success: "Green", failure: "Red" },
      },
      () => Job.make(
        "test",
        { commitStatus: { context: "ci/test", successDescription: "Passed", failureDescription: "Failed" } },
        Step.sh`echo ok`,
      ),
    )
    const { plan } = await Effect.runPromise(describe(Repository.make({ pipelines: [p], reads: [] }), { files: {}, bundle }))
    const bytes = new TextEncoder().encode(canonicalJson(Schema.encodeSync(Plan)(plan) as unknown))
    const decoded = await Effect.runPromise(decodePlan(bytes))
    expect(decoded.plan.pipelines[0]?.statusContext).toBe("ci/all")
    expect(decoded.plan.pipelines[0]?.statusDescriptions).toEqual({ pending: "Running", success: "Green", failure: "Red" })
    expect(decoded.plan.pipelines[0]?.jobs[0]?.commitStatus).toEqual({
      context: "ci/test",
      successDescription: "Passed",
      failureDescription: "Failed",
    })
  })
})
