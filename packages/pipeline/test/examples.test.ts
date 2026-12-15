import { describe as suite, expect, it } from "vitest"
import * as Effect from "effect/Effect"
import { describe } from "@cf-ci/pipeline"
import type { Repository } from "@cf-ci/pipeline"
import type { BundleDigest } from "@cf-ci/plan"
import nodePnpm from "../../../examples/node-pnpm/ci/index.ts"
import pythonUv from "../../../examples/python-uv/ci/index.ts"
import go from "../../../examples/go/ci/index.ts"

// The examples in /examples are what new users copy first. Evaluate each one
// so a renamed option or a removed export fails here instead of on their push.

const bundle = "test-bundle-digest" as BundleDigest

const jobNames = async (repository: Repository, files: Readonly<Record<string, string>>): Promise<ReadonlyArray<string>> => {
  const { plan } = await Effect.runPromise(describe(repository, { files, bundle }))
  return plan.pipelines.flatMap((p) => p.jobs.map((j) => j.id))
}

suite("examples evaluate to plans", () => {
  it("node-pnpm example describes check, test and build jobs", async () => {
    expect(await jobNames(nodePnpm, { "package.json": "{}" })).toEqual(["ci/check", "ci/test", "ci/build"])
  })

  it("python-uv example describes check and test jobs", async () => {
    expect(await jobNames(pythonUv, { "pyproject.toml": "" })).toEqual(["ci/check", "ci/test"])
  })

  it("go example describes check, test and build jobs", async () => {
    expect(await jobNames(go, { "go.mod": "module example.com/x\n" })).toEqual(["ci/check", "ci/test", "ci/build"])
  })
})
