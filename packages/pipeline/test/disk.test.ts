import { describe as suite, expect, it } from "vitest"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { decodePlan, Plan, PlanInvalid } from "@cf-ci/plan"
import type { BundleDigest } from "@cf-ci/plan"
import { describe, Disk, Job, Pipeline, Repository, Step, Trigger } from "../src/index.ts"
import type { DiskSpec } from "../src/index.ts"

// Disks must survive plan encode/decode, and a job that would write another
// job's folder (or its own twice) must fail describe, not run.

const bundle = "test-bundle-digest" as BundleDigest

const repositoryWith = (disks: ReadonlyArray<DiskSpec>) =>
  Repository.make({
    pipelines: [
      Pipeline.make("disks", { on: [Trigger.manual()] }, Effect.fn(function* () {
        yield* Job.make("build", { disks: [...disks] }, Step.sh`echo hi`)
      })),
    ],
    reads: [],
  })

const planDisksOf = async (disks: ReadonlyArray<DiskSpec>) => {
  const { plan } = await Effect.runPromise(describe(repositoryWith(disks), { files: {}, bundle }))
  const encoded = Schema.encodeSync(Plan)(plan) as unknown
  const decoded = await Effect.runPromise(decodePlan(new TextEncoder().encode(JSON.stringify(encoded))))
  return decoded.plan.pipelines[0]?.jobs[0]?.disks
}

const describeError = (disks: ReadonlyArray<DiskSpec>): Promise<PlanInvalid> =>
  Effect.runPromise(Effect.flip(describe(repositoryWith(disks), { files: {}, bundle })))

suite("disks", () => {
  it("survives plan encode/decode", async () => {
    const disks = [Disk.make("docker", { path: "/var/lib/docker" }), Disk.make("pnpm", { path: "/root/.local/share/pnpm/store" })]
    expect(await planDisksOf(disks)).toEqual([
      { name: "docker", path: "/var/lib/docker" },
      { name: "pnpm", path: "/root/.local/share/pnpm/store" },
    ])
  })

  it("refuses disks that would write another folder", async () => {
    const cases: ReadonlyArray<{ readonly name: string; readonly disks: ReadonlyArray<DiskSpec> }> = [
      { name: "duplicate name", disks: [Disk.make("data", { path: "/a" }), Disk.make("data", { path: "/b" })] },
      { name: "nested paths", disks: [Disk.make("a", { path: "/x" }), Disk.make("b", { path: "/x/y" })] },
      { name: "containing paths", disks: [Disk.make("a", { path: "/x/y" }), Disk.make("b", { path: "/x" })] },
      { name: "equal paths", disks: [Disk.make("a", { path: "/x" }), Disk.make("b", { path: "/x" })] },
      { name: "relative path", disks: [Disk.make("a", { path: "var/lib/docker" })] },
      { name: "root path", disks: [Disk.make("a", { path: "/" })] },
      { name: "dotdot path", disks: [Disk.make("a", { path: "/var/../etc" })] },
      { name: "trailing slash", disks: [Disk.make("a", { path: "/var/lib/" })] },
      { name: "bad name", disks: [Disk.make("Docker!", { path: "/var/lib/docker" })] },
    ]
    for (const refused of cases) {
      const error = await describeError(refused.disks)
      expect(error, refused.name).toBeInstanceOf(PlanInvalid)
      expect(error.problems.map((p) => p.message).join("\n"), refused.name).toContain("disk")
    }
  })
})
