import { describe as suite, expect, it } from "vitest"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { decodePlan, evaluate, Plan } from "@cf-ci/plan"
import type { BundleDigest, EvaluateEnv, ExprNode } from "@cf-ci/plan"
import { describe, Job, Pipeline, Repository, Step, Trigger } from "../src/index.ts"

// Job.split shards test files across a matrix: a wrong over/key/files wiring
// silently runs every shard on every file (or fails the plan), and a bad
// shard count silently makes thousands of shards. These prove the matrix, the
// shard expressions, and the refusal.

const bundle = "test-bundle-digest" as BundleDigest

const files = ["t/a.test.ts", "t/b.test.ts", "t/c.test.ts", "t/d.test.ts", "t/e.test.ts"]

const seen: { index?: ExprNode; files?: ExprNode } = {}

const repository = (shards: number, dynamic = false, failFast?: boolean): Repository =>
  Repository.make({
    pipelines: [
      Pipeline.make("test", { on: [Trigger.manual()] }, Effect.fn(function* () {
        yield* Job.split(
          "unit",
          { shards, files: ["t/**/*.test.ts"], junit: ["reports/**/*.xml"], ...(dynamic ? { dynamic: true } : {}), ...(failFast === undefined ? {} : { failFast }) },
          (shard) => {
            seen.index = shard.index.node
            seen.files = shard.files.node
            return Step.sh`vitest run ${shard.files}`
          },
        )
      })),
    ],
    reads: [],
  })

const splitJobOf = async (shards: number) => {
  const { plan } = await Effect.runPromise(describe(repository(shards), { files: {}, bundle }))
  const job = plan.pipelines[0]?.jobs[0]
  if (job === undefined) throw new Error("missing job test/unit")
  expect(job.id).toBe("test/unit")
  return job
}

const envWith = (element: unknown, list: ReadonlyArray<string>): EvaluateEnv => ({
  event: {},
  inputs: {},
  outputs: () => undefined,
  statuses: () => undefined,
  files: { hash: () => "", changed: () => false, list: () => [...list] },
  timings: () => ({}),
  element: element as never,
})

const valueOf = (node: ExprNode, env: EvaluateEnv): unknown => {
  const evaluated = evaluate(node, env)
  if (evaluated._tag !== "Value") throw new Error(`expected a value, got Absent: ${evaluated.because}`)
  return evaluated.value
}

suite("Job.split", () => {
  it("is a matrix over Split(FilesList(globs), shards, jobId), keyed by index, with junit set", async () => {
    const job = await splitJobOf(4)
    expect(job.matrix?.over).toEqual({
      _tag: "Split",
      files: { _tag: "FilesList", globs: ["t/**/*.test.ts"] },
      shards: 4,
      suite: "test/unit",
    })
    // The index as text: concat over Get(Element, "index").
    expect(job.matrix?.key).toEqual({
      _tag: "Op",
      op: "concat",
      args: [{ _tag: "Get", of: { _tag: "Element" }, key: "index" }],
    })
    expect(job.matrix).toMatchObject({ max: 4, concurrency: 4, failFast: true })
    expect(job.junit).toEqual(["reports/**/*.xml"])
  })

  it("keys by the shard index and joins the shard files with single spaces", async () => {
    const job = await splitJobOf(4)
    const env = envWith({ index: 3, files: ["t/b.test.ts", "t/a.test.ts"] }, files)
    expect(valueOf(job.matrix?.key as ExprNode, env)).toBe("3")
    expect(valueOf(seen.index as ExprNode, env)).toBe(3)
    expect(valueOf(seen.files as ExprNode, env)).toBe("t/b.test.ts t/a.test.ts")
  })

  it("expands to one element per non-empty shard", async () => {
    const job = await splitJobOf(4)
    // Equal weights fall back to the median: 5 files over 4 shards.
    expect(valueOf(job.matrix?.over as ExprNode, envWith(undefined, files))).toEqual([
      { index: 0, files: ["t/a.test.ts", "t/e.test.ts"] },
      { index: 1, files: ["t/b.test.ts"] },
      { index: 2, files: ["t/c.test.ts"] },
      { index: 3, files: ["t/d.test.ts"] },
    ])
  })

  it("refuses a shard count outside 1..256", async () => {
    for (const shards of [0, 300]) {
      const error = await Effect.runPromise(Effect.flip(describe(repository(shards), { files: {}, bundle })))
      expect(error.problems.map((p) => p.message).join("\n")).toContain(`split shards ${shards} is outside 1..256`)
    }
  })

  it("describes a plan decodePlan accepts, with the shard expressions in it", async () => {
    const { plan } = await Effect.runPromise(describe(repository(4), { files: {}, bundle }))
    const encoded = Schema.encodeSync(Plan)(plan) as unknown
    const decoded = await Effect.runPromise(decodePlan(new TextEncoder().encode(JSON.stringify(encoded))))
    const job = decoded.plan.pipelines[0]?.jobs[0]
    expect(job?.junit).toEqual(["reports/**/*.xml"])
    expect(job?.matrix?.over).toMatchObject({ _tag: "Split", shards: 4, suite: "test/unit" })
  })

  it("adds only `dynamic` to a dynamic split, and lets the shards outlive one failure", async () => {
    const { plan } = await Effect.runPromise(describe(repository(4, true), { files: {}, bundle }))
    const job = plan.pipelines[0]?.jobs[0]
    expect(job?.matrix?.over).toEqual({
      _tag: "Split",
      files: { _tag: "FilesList", globs: ["t/**/*.test.ts"] },
      shards: 4,
      suite: "test/unit",
      dynamic: true,
    })
    // The queue is drained by whoever is free: one failing batch must not cancel the shards still reporting the rest.
    expect(job?.matrix).toMatchObject({ max: 4, concurrency: 4, failFast: false })
    // An explicit failFast still wins.
    const explicit = await Effect.runPromise(describe(repository(4, true, true), { files: {}, bundle }))
    expect(explicit.plan.pipelines[0]?.jobs[0]?.matrix).toMatchObject({ failFast: true })
  })

  it("expands a dynamic split to its shard indices, and decodes", async () => {
    const { plan } = await Effect.runPromise(describe(repository(4, true), { files: {}, bundle }))
    const job = plan.pipelines[0]?.jobs[0]
    expect(valueOf(job?.matrix?.over as ExprNode, envWith(undefined, files))).toEqual([
      { index: 0 },
      { index: 1 },
      { index: 2 },
      { index: 3 },
    ])
    const encoded = Schema.encodeSync(Plan)(plan) as unknown
    const decoded = await Effect.runPromise(decodePlan(new TextEncoder().encode(JSON.stringify(encoded))))
    expect(decoded.plan.pipelines[0]?.jobs[0]?.matrix?.over).toMatchObject({ _tag: "Split", dynamic: true })
  })

  it("a static split's plan carries no dynamic key at all", async () => {
    const { plan } = await Effect.runPromise(describe(repository(4), { files: {}, bundle }))
    expect(JSON.stringify(Schema.encodeSync(Plan)(plan))).not.toContain("dynamic")
  })
})
