import { describe, expect, it } from "vitest"
import * as Effect from "effect/Effect"
import type * as Schema from "effect/Schema"
import { canonicalJson, decodePlan, MAX_PLAN_BYTES, sha256Hex } from "../src/index.ts"
import { PlanInvalid } from "../src/index.ts"
import type { ExprNode } from "../src/index.ts"

// Ways decodePlan can fail silently or destructively, as a table: hostile
// bytes must become PlanInvalid, never a crash, a throw, or an accepte plan.
// No test mirrors the code: each case names the hostile input and the reason.

const textEncoder = new TextEncoder()
const encode = (value: unknown): Uint8Array => textEncoder.encode(JSON.stringify(value))

const lit = (value: unknown): ExprNode => ({ _tag: "Literal", value: value as Schema.Json })

const shellStep = (id: string, when?: ExprNode): unknown => ({
  _tag: "Shell",
  id,
  script: "echo hi",
  args: [],
  when: when ?? { _tag: "Literal", value: true },
})
const programStep = (id: string): unknown => ({
  _tag: "Program",
  id,
  input: {},
  success: { type: "object" },
  when: { _tag: "Literal", value: true },
})

interface JobOpts {
  readonly id?: string
  readonly needs?: Array<string>
  readonly when?: ExprNode
  readonly steps?: Array<unknown>
  readonly effect?: unknown
  readonly extra?: Record<string, unknown>
}

const job = (id: string, o?: JobOpts): unknown => ({
  id: o?.id ?? id,
  effect: o?.effect ?? {
    _tag: "Restartable",
    infrastructureRetries: 2,
    failureRetries: 0,
    retryTags: [],
    backoffMillis: 30_000,
  },
  needs: o?.needs ?? [],
  when: o?.when ?? { _tag: "Literal", value: true },
  host: "sandbox",
  nestedContainers: false,
  pool: "default",
  image: { _tag: "Host" },
  machine: { cpu: 2, memoryMiB: 4096, diskMiB: 10240 },
  checkout: { _tag: "None" },
  services: [],
  caches: [],
  secrets: [],
  env: {},
  network: { _tag: "None" },
  github: {},
  privileged: false,
  continueOnError: false,
  timeoutMillis: 600_000,
  remoteCache: [],
  steps: o?.steps ?? [shellStep(`${o?.id ?? id}/run`)],
  source: { file: "ci/check.ts", line: 1 },
  ...(o?.extra ?? {}),
})

const plan = (jobs: Array<unknown>): unknown => ({
  version: 1,
  bundle: "deadbeef",
  pipelines: [
    {
      name: "check",
      on: [{ _tag: "Manual" }],
      inputs: {},
      checks: "pipeline",
      whenNothingRuns: "fail",
      jobs,
    },
  ],
})

const decodeError = (bytes: Uint8Array): Promise<PlanInvalid> => Effect.runPromise(Effect.flip(decodePlan(bytes)))

const expectInvalid = async (bytes: Uint8Array, message: string): Promise<void> => {
  const error = await decodeError(bytes)
  expect(error).toBeInstanceOf(PlanInvalid)
  expect(error.problems.map((p) => p.message).join("\n")).toContain(message)
}

describe("decodePlan accepts a minimal valid plan", () => {
  it("decodes and returns a stable 64-hex digest", async () => {
    const bytes = encode(plan([job("check/build")]))
    const first = await Effect.runPromise(decodePlan(bytes))
    const second = await Effect.runPromise(decodePlan(bytes))
    expect(first.digest).toMatch(/^[0-9a-f]{64}$/)
    expect(second.digest).toBe(first.digest)
    expect(first.plan.pipelines[0]?.jobs.map((j) => j.id)).toEqual(["check/build"])
  })

  it("accepts extra ordering edges and transitive coverage", async () => {
    const a = job("check/a", { steps: [programStep("check/a/out")] })
    // b declares a without referencing it: legal over-declaration (ordering edge).
    const b = job("check/b", { needs: ["check/a"] })
    // c references b's output through b only via a's transitive edge.
    const c = job("check/c", {
      needs: ["check/b"],
      when: { _tag: "Op", op: "eq", args: [{ _tag: "Status", job: "check/a" }, lit("success")] },
    })
    const decoded = await Effect.runPromise(decodePlan(encode(plan([a, b, c]))))
    expect(decoded.plan.pipelines[0]?.jobs.map((j) => j.id)).toEqual(["check/a", "check/b", "check/c"])
  })
})

describe("decodePlan rejects hostile bytes", () => {
  it("rejects plans larger than 4 MiB", async () => {
    const big = new Uint8Array(MAX_PLAN_BYTES + 1)
    await expectInvalid(big, "4 MiB")
  })

  it("rejects non-JSON bytes", async () => {
    await expectInvalid(textEncoder.encode("this is not json{{{ Rogier:"), "not valid JSON")
  })

  it("rejects invalid UTF-8", async () => {
    await expectInvalid(new Uint8Array([0xff, 0xfe, 0x00]), "not valid UTF-8")
  })

  it("rejects a wrong version", async () => {
    await expectInvalid(encode({ ...plan([job("check/build")]) as Record<string, unknown>, version: 2 }), "schema")
  })

  it("rejects an empty bundle digest", async () => {
    const p = plan([job("check/build")]) as Record<string, unknown>
    await expectInvalid(encode({ ...p, bundle: "" }), "bundle digest is empty")
  })

  it("rejects duplicate pipeline names", async () => {
    const p = plan([job("check/build")]) as { pipelines: Array<unknown> } & Record<string, unknown>
    await expectInvalid(encode({ ...p, pipelines: [...p.pipelines, ...p.pipelines] }), 'duplicate pipeline name "check"')
  })

  it("rejects duplicate job ids", async () => {
    await expectInvalid(encode(plan([job("check/build"), job("check/build")])), 'duplicate job id "check/build"')
  })

  it("rejects duplicate step ids", async () => {
    const j = job("check/build", { steps: [shellStep("check/build/run"), shellStep("check/build/run")] })
    await expectInvalid(encode(plan([j])), 'duplicate step id "check/build/run"')
  })

  it("rejects duplicate program outputs in one job", async () => {
    const j = job("check/build", { steps: [programStep("check/build/out"), programStep("check/build/out")] })
    await expectInvalid(encode(plan([j])), "duplicate")
  })

  it("rejects a needs edge to an unknown job", async () => {
    await expectInvalid(encode(plan([job("check/build", { needs: ["check/ghost"] })])), 'needs unknown job "check/ghost"')
  })

  it("rejects a job that needs itself", async () => {
    await expectInvalid(encode(plan([job("check/build", { needs: ["check/build"] })])), "needs itself")
  })

  it("rejects a needs cycle", async () => {
    const a = job("check/a", { needs: ["check/b"] })
    const b = job("check/b", { needs: ["check/a"] })
    await expectInvalid(encode(plan([a, b])), "needs cycle")
  })

  it("rejects under-declared needs", async () => {
    const a = job("check/a", { steps: [programStep("check/a/out")] })
    const b = job("check/b", {
      when: { _tag: "Op", op: "eq", args: [{ _tag: "Output", step: "check/a/out" }, lit(1)] },
    })
    await expectInvalid(encode(plan([a, b])), "under-declares needs, missing: check/a")
  })

  it("rejects an Output reference to an unknown step", async () => {
    const b = job("check/b", {
      needs: ["check/a"],
      when: { _tag: "Op", op: "eq", args: [{ _tag: "Output", step: "check/a/nope" }, lit(1)] },
    })
    await expectInvalid(
      encode(plan([job("check/a"), b])),
      'references unknown step "check/a/nope"',
    )
  })

  it("rejects an Output whose producer is not an ancestor", async () => {
    const a = job("check/a", { steps: [programStep("check/a/out")] })
    const b = job("check/b", {
      when: { _tag: "Op", op: "eq", args: [{ _tag: "Output", step: "check/a/out" }, lit(1)] },
      needs: [],
    })
    await expectInvalid(encode(plan([a, b])), "whose job is not an ancestor")
  })

  it("rejects a Status reference to an unknown job", async () => {
    const b = job("check/b", {
      when: { _tag: "Op", op: "eq", args: [{ _tag: "Status", job: "check/ghost" }, lit("success")] },
    })
    await expectInvalid(encode(plan([b])), 'references unknown job "check/ghost"')
  })

  it("rejects a workspace from an unknown job", async () => {
    await expectInvalid(
      encode(plan([job("check/b", { extra: { from: "check/ghost", needs: ["check/ghost"] } })])),
      'starts from unknown job "check/ghost"',
    )
  })

  it("rejects the matrix element outside a matrix job", async () => {
    const b = job("check/b", { when: { _tag: "Element" } })
    await expectInvalid(encode(plan([b])), "not a matrix job")
  })

  it("rejects matrix max outside 1..256", async () => {
    const over = { _tag: "Output", step: "check/a/out" }
    const m = (max: number): unknown =>
      job("check/m", {
        needs: ["check/a"],
        extra: {
          matrix: { over, key: { _tag: "Element" }, max, concurrency: 1, failFast: true },
        },
      })
    const a = job("check/a", { steps: [programStep("check/a/out")] })
    await expectInvalid(encode(plan([a, m(0)])), "outside 1..256")
    await expectInvalid(encode(plan([a, m(300)])), "outside 1..256")
  })

  it("rejects a matrix key that ignores the element", async () => {
    const m = job("check/m", {
      extra: { matrix: { over: lit([1]), key: lit("same"), max: 4, concurrency: 1, failFast: true } },
    })
    await expectInvalid(encode(plan([m])), "must reference the matrix element")
  })

  it("rejects the matrix element in matrix over", async () => {
    const m = job("check/m", {
      extra: { matrix: { over: { _tag: "Element" }, key: { _tag: "Element" }, max: 4, concurrency: 1, failFast: true } },
    })
    await expectInvalid(encode(plan([m])), "must not reference the matrix element")
  })

  it("rejects reuse and base on Once", async () => {
    const once = (extra: Record<string, unknown>): unknown =>
      job("check/ship", {
        effect: { _tag: "Once", lock: lit("deploy"), requires: [] },
        extra,
      })
    await expectInvalid(encode(plan([once({ reuse: { key: lit("k") } })])), "must not declare reuse")
    await expectInvalid(
      encode(plan([once({ base: { name: "b", key: lit("k"), steps: [shellStep("check/ship/base-x")] } })])),
      "must not declare base steps",
    )
  })

  it("rejects duplicate artifact uploads in one job", async () => {
    const put = (id: string): unknown => ({
      _tag: "ArtifactPut",
      id,
      name: "dist",
      path: lit("dist"),
      when: lit(true),
    })
    const j = job("check/build", { steps: [put("check/build/a"), put("check/build/b")] })
    await expectInvalid(encode(plan([j])), 'uploads duplicate artifact "dist"')
  })

  it("rejects an Input that the pipeline does not declare", async () => {
    const p = plan([job("check/build", { when: { _tag: "Input", name: "nope" } })]) as {
      pipelines: Array<{ inputs: unknown } & Record<string, unknown>>
    } & Record<string, unknown>
    const pipelines = [{ ...p.pipelines[0], inputs: { type: "object", properties: { app: { type: "string" } } } }]
    await expectInvalid(encode({ ...p, pipelines }), 'references unknown input "nope"')
  })

  it("rejects an unknown event field", async () => {
    const b = job("check/b", { when: { _tag: "Event", field: "pullRequest.mergedBy" } })
    await expectInvalid(encode(plan([b])), 'references unknown event field "pullRequest.mergedBy"')
  })

  it("rejects nesting deeper than the raw cap before schema decoding", async () => {
    let deep: unknown = lit(true)
    for (let i = 0; i < 400; i++) deep = { _tag: "Get", of: deep, key: "x" }
    const b = job("check/b", { when: deep as ExprNode })
    await expectInvalid(encode(plan([b])), "nests deeper than")
  })

  it("rejects an expression with more nodes than the cap", async () => {
    // A wide concat of 5000 literals stays shallow but exceeds the node cap.
    const args: Array<ExprNode> = []
    for (let i = 0; i < 5000; i++) args.push(lit("x"))
    const b = job("check/b", { when: { _tag: "Op", op: "concat", args } })
    await expectInvalid(encode(plan([b])), "more than")
  })

  it("rejects a job with no steps", async () => {
    await expectInvalid(encode(plan([job("check/empty", { steps: [] })])), "has no steps")
  })

  it("rejects a non-positive timeout", async () => {
    await expectInvalid(encode(plan([job("check/b", { extra: { timeoutMillis: 0 } })])), "timeoutMillis")
  })

  it("rejects sandbox steps on an isolate job", async () => {
    const j = job("check/brain", {
      extra: { host: "isolate", image: { _tag: "Oci", ref: "x" } },
    })
    await expectInvalid(encode(plan([j])), "runs in an isolate")
  })

  it("rejects Output references from the pipeline concurrency group", async () => {
    const p = plan([job("check/build")]) as {
      pipelines: Array<{ concurrency: unknown } & Record<string, unknown>>
    } & Record<string, unknown>
    const pipelines = [{
      ...p.pipelines[0],
      concurrency: {
        group: { _tag: "Output", step: "check/build/run" },
        whenBusy: "cancel-running",
      },
    }]
    await expectInvalid(encode({ ...p, pipelines }), "must only use event, inputs and files")
  })

  it("rejects negative holdOnFailureMillis", async () => {
    await expectInvalid(encode(plan([job("check/b", { extra: { holdOnFailureMillis: -1 } })])), "holdOnFailureMillis")
  })

  it("rejects holdOnFailureMillis above 1 hour", async () => {
    await expectInvalid(encode(plan([job("check/b", { extra: { holdOnFailureMillis: 3_600_001 } })])), "holdOnFailureMillis")
  })

  it("rejects holdOnFailureMillis on an isolate job", async () => {
    const j = job("check/brain", {
      steps: [programStep("check/brain/main")],
      extra: { host: "isolate", holdOnFailureMillis: 60_000 },
    })
    await expectInvalid(encode(plan([j])), "must not set holdOnFailureMillis")
  })

  it("rejects previewPort outside 1..65535", async () => {
    await expectInvalid(encode(plan([job("check/b", { extra: { previewPort: 0 } })])), "previewPort")
    await expectInvalid(encode(plan([job("check/b", { extra: { previewPort: 65536 } })])), "previewPort")
  })

  it("rejects previewPort on an isolate job", async () => {
    const j = job("check/brain", {
      steps: [programStep("check/brain/main")],
      extra: { host: "isolate", previewPort: 3000 },
    })
    await expectInvalid(encode(plan([j])), "must not set previewPort")
  })

  it("decodes MergeGroup triggers and preserves digest when new optional job fields are omitted", async () => {
    const base = plan([job("check/build")]) as {
      pipelines: Array<Record<string, unknown>>
    } & Record<string, unknown>
    const decodedWithoutNew = await Effect.runPromise(decodePlan(encode(base)))
    const decodedAgain = await Effect.runPromise(decodePlan(textEncoder.encode(canonicalJson(decodedWithoutNew.plan))))
    expect(decodedAgain.digest).toBe(decodedWithoutNew.digest)

    const withMergeGroup = {
      ...base,
      pipelines: [{
        ...base.pipelines[0],
        on: [{ _tag: "MergeGroup", branches: ["main"] }],
      }],
    }
    const decodedMg = await Effect.runPromise(decodePlan(encode(withMergeGroup)))
    expect(decodedMg.plan.pipelines[0]?.on).toEqual([{ _tag: "MergeGroup", branches: ["main"] }])
  })

  it("rejects empty statusContext, empty commitStatus context, and colliding or duplicate status contexts", async () => {
    const base = plan([job("check/build")]) as {
      pipelines: Array<Record<string, unknown>>
    } & Record<string, unknown>

    await expectInvalid(
      encode({ ...base, pipelines: [{ ...base.pipelines[0], statusContext: "   " }] }),
      "empty statusContext",
    )

    await expectInvalid(
      encode(plan([job("check/build", { extra: { commitStatus: { context: " " } } })])),
      "empty commitStatus context",
    )

    await expectInvalid(
      encode({
        ...base,
        pipelines: [{
          ...base.pipelines[0],
          statusContext: "ci/check",
          jobs: [job("check/build", { extra: { commitStatus: { context: "ci/check" } } })],
        }],
      }),
      'collides with the pipeline statusContext',
    )

    await expectInvalid(
      encode(plan([
        job("check/a", { extra: { commitStatus: { context: "ci/same" } } }),
        job("check/b", { extra: { commitStatus: { context: "ci/same" } } }),
      ])),
      'duplicate commitStatus context "ci/same"',
    )
  })
})

describe("canonicalJson and sha256Hex", () => {
  it("sorts object keys recursively", () => {
    expect(canonicalJson({ b: 1, a: { d: [3, 2], c: null } })).toBe('{"a":{"c":null,"d":[3,2]},"b":1}')
  })

  it("hashes the empty input to the known sha256", async () => {
    expect(await sha256Hex(new Uint8Array([]))).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")
  })
})
