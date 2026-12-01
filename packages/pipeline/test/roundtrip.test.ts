import { describe as suite, expect, it } from "vitest"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { canonicalJson, decodePlan, Plan } from "@cf-ci/plan"
import type { BundleDigest } from "@cf-ci/plan"
import { describe, Repository } from "@cf-ci/pipeline"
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
})
