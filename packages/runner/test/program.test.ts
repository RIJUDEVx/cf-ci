import { existsSync, mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import type { PlanDigest, BundleDigest } from "@cf-ci/plan"
import { evaluateTree, type EvaluateOutcome } from "../src/evaluate.ts"
import { bundleLoader, runProgram, type ProgramCall, type ProgramEvent, type ProgramOutcome } from "../src/program.ts"
import { Redactor } from "../src/redact.ts"
import { HOME, treeWith } from "./support/tree.ts"

// Failures this file is written to catch:
// 1. A step runs a bundle other than the one that was planned (PlanDrift must stop it before user code runs).
// 2. A typed failure loses its tag or data, or a defect leaks a secret in its message.
// 3. The step's environment carries the claim or lease token, or a secret outside JobContext.secret.
// 4. A cancelled step's finalizers do not run: a sandboxed resource is left behind.
// 5. A step's output carries a secret back into the plan's outputs or annotations, unredacted.

const FROZEN = { commitMillis: 1_700_000_000_000, seed: "tree-id-program" }
const TOKEN = "tok-secret-abc"
const PASSWORD = "secret-PASSWORD"

const PROGRAM_CI = `
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as Redacted from "effect/Redacted"
import { Job, JobContext, Pipeline, Repository, Step, Trigger } from "@cf-ci/pipeline"
import { writeFileSync } from "node:fs"

class Boom extends Schema.TaggedError<Boom>()("Boom", { message: Schema.String }) {}

const steps = Effect.gen(function* () {
  yield* Step.run("double", { input: { n: 21 }, success: Schema.Number, execute: ({ n }) => Effect.succeed(n * 2) })
  yield* Step.run("boom", { input: { code: "x" }, success: Schema.Void, error: Boom, execute: ({ code }) => Effect.fail(new Boom({ message: "nope " + code })) })
  yield* Step.run("crash", { success: Schema.Void, execute: () => Effect.die(new Error("defect with secret-PASSWORD")) })
  yield* Step.run("env", { success: Schema.Array(Schema.String), execute: () => Effect.sync(() => Object.keys(process.env)) })
  yield* Step.run("token", {
    success: Schema.String,
    execute: () => Effect.gen(function* () {
      const context = yield* JobContext
      const token = yield* context.secret("TOKEN")
      yield* context.annotate({ level: "notice", file: "ci/index.ts", line: 1, message: "using " + Redacted.value(token) })
      return Redacted.value(token)
    }),
  })
  yield* Step.run("slow", {
    input: { marker: "" },
    success: Schema.Void,
    execute: ({ marker }) => Effect.addFinalizer(() => Effect.sync(() => writeFileSync(marker, "finalized"))).pipe(Effect.andThen(Effect.sleep("60 seconds"))),
  })
})

export default Repository.make({
  pipelines: [Pipeline.make("check", { on: [Trigger.pullRequest()] }, Effect.fn(function* () {
    yield* Job.make("build", {}, steps)
  }))],
  reads: [],
})
`

const OTHER_CI = PROGRAM_CI.replace('n: 21 }, success: Schema.Number, execute: ({ n }) => Effect.succeed(n * 2)', 'n: 21 }, success: Schema.Number, execute: ({ n }) => Effect.succeed(n * 3)')

interface Built {
  readonly tree: string
  readonly scratch: string
  readonly outcome: Extract<EvaluateOutcome, { ok: true }>
  readonly bundlePath: string
}

async function build(source: string): Promise<Built> {
  const tree = treeWith({ "ci/index.ts": source, "package.json": "{}" })
  const scratch = mkdtempSync(join(tmpdir(), "cf-ci-program-"))
  const outcome = await evaluateTree({ tree, home: HOME, scratch, ...FROZEN })
  if (!outcome.ok) throw new Error(`evaluation failed: ${JSON.stringify(outcome.problems)}`)
  return { tree, scratch, outcome, bundlePath: join(scratch, `bundle-${outcome.bundleDigest}.mjs`) }
}

interface Capture {
  readonly events: ProgramEvent[]
  readonly stdout: string[]
  readonly stderr: string[]
}

function callFor(built: Built, step: string, input: Record<string, string | number | boolean>, capture: Capture, extra: Partial<ProgramCall> = {}): ProgramCall {
  const bundleDigest: BundleDigest = built.outcome.bundleDigest
  const planDigest: PlanDigest = built.outcome.planDigest
  return {
    step,
    input,
    root: built.tree,
    env: { PATH: process.env["PATH"] ?? "" },
    context: { commitMillis: FROZEN.commitMillis, seed: FROZEN.seed, repository: "owner/repo", sha: "a".repeat(40), attempt: 1, deploymentId: null },
    secrets: { TOKEN },
    planDigest,
    bundleDigest,
    bundle: bundleLoader({ local: built.bundlePath, digest: bundleDigest, url: "", lease: "", spoolDir: built.scratch }),
    redactor: new Redactor([TOKEN, PASSWORD]),
    timeoutMillis: 30_000,
    signal: new AbortController().signal,
    onEvent: async (event) => {
      capture.events.push(event)
    },
    logs: {
      stdout: async (chunk) => {
        capture.stdout.push(chunk.toString("utf8"))
      },
      stderr: async (chunk) => {
        capture.stderr.push(chunk.toString("utf8"))
      },
      finish: async () => undefined,
    },
    ...extra,
  }
}

const capture = (): Capture => ({ events: [], stdout: [], stderr: [] })

const stepId = (name: string): string => `check/build/${name}`

function failedWith(outcome: ProgramOutcome): Extract<ProgramOutcome, { ok: false }> {
  if (outcome.ok) throw new Error(`expected a failure, got ${JSON.stringify(outcome.value)}`)
  return outcome
}

describe("program step", () => {
  it("a success returns its encoded value, through the planned bundle and digests", { timeout: 60_000 }, async () => {
    const built = await build(PROGRAM_CI)
    const outcome = await runProgram(callFor(built, stepId("double"), { n: 21 }, capture()))
    expect(outcome).toEqual({ ok: true, value: 42 })
  })

  it("a typed failure keeps its tag and its encoded data", { timeout: 60_000 }, async () => {
    const built = await build(PROGRAM_CI)
    const outcome = failedWith(await runProgram(callFor(built, stepId("boom"), { code: "x" }, capture())))
    expect(outcome.tag).toBe("Boom")
    expect(outcome.message).toBe("nope x")
    expect(outcome.data).toEqual({ _tag: "Boom", message: "nope x" })
  })

  it("a defect is reported with its message, redacted", { timeout: 60_000 }, async () => {
    const built = await build(PROGRAM_CI)
    const outcome = failedWith(await runProgram(callFor(built, stepId("crash"), {}, capture())))
    expect(outcome.tag).toBe("Defect")
    expect(outcome.message).toContain("defect with ***")
    expect(outcome.message).not.toContain(PASSWORD)
  })

  it("the step's environment carries no claim or lease token, only what the call gives it", { timeout: 60_000 }, async () => {
    process.env["CF_CI_CLAIM_TOKEN"] = "claim-token-must-not-leak"
    process.env["CF_CI_LEASE"] = "lease-token-must-not-leak"
    try {
      const built = await build(PROGRAM_CI)
      const outcome = await runProgram(callFor(built, stepId("env"), {}, capture()))
      expect(outcome.ok).toBe(true)
      const keys = outcome.ok ? (outcome.value as string[]) : []
      expect(keys).not.toContain("CF_CI_CLAIM_TOKEN")
      expect(keys).not.toContain("CF_CI_LEASE")
      // macOS CoreFoundation adds this one to every process; it is not ours to pass or to strip.
      expect(keys.filter((key) => key !== "__CF_USER_TEXT_ENCODING").sort()).toEqual(["PATH"])
    } finally {
      delete process.env["CF_CI_CLAIM_TOKEN"]
      delete process.env["CF_CI_LEASE"]
    }
  })

  it("a secret reaches the step through JobContext, and its value is redacted wherever it leaves the child", { timeout: 60_000 }, async () => {
    const built = await build(PROGRAM_CI)
    const seen = capture()
    const outcome = await runProgram(callFor(built, stepId("token"), {}, seen))
    expect(outcome).toEqual({ ok: true, value: "***" })
    expect(seen.events).toEqual([{ _tag: "Annotation", level: "notice", file: "ci/index.ts", line: 1, message: "using ***" }])
  })

  it("a plan that differs from the claim is PlanDrift, and the step's code does not run", { timeout: 60_000 }, async () => {
    const planned = await build(PROGRAM_CI)
    const different = await build(OTHER_CI)
    // The claim names the planned plan, but the bundle offered is the other one, with its own digest.
    const offered = { ...planned, outcome: { ...different.outcome }, bundlePath: different.bundlePath }
    const drift = failedWith(await runProgram(callFor(offered, stepId("double"), { n: 21 }, capture(), { planDigest: planned.outcome.planDigest })))
    expect(drift.tag).toBe("PlanDrift")
    expect(drift.data).toEqual({ expected: planned.outcome.planDigest, actual: different.outcome.planDigest })
  })

  it("a bundle whose bytes are not the planned digest is PlanDrift before anything runs", { timeout: 60_000 }, async () => {
    const built = await build(PROGRAM_CI)
    const wrong = "0".repeat(64) as BundleDigest
    const outcome = failedWith(await runProgram(callFor(built, stepId("double"), { n: 21 }, capture(), { bundleDigest: wrong, bundle: bundleLoader({ local: built.bundlePath, digest: wrong, url: "", lease: "", spoolDir: built.scratch }) })))
    expect(outcome.tag).toBe("PlanDrift")
  })

  it("a cancelled step's finalizers run before the child exits", { timeout: 60_000 }, async () => {
    const built = await build(PROGRAM_CI)
    const marker = join(built.scratch, "finalized.txt")
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 1_500)
    const started = Date.now()
    const outcome = failedWith(await runProgram(callFor(built, stepId("slow"), { marker }, capture(), { signal: controller.signal })))
    expect(outcome.tag).toBe("Interrupted")
    expect(Date.now() - started).toBeLessThan(20_000)
    expect(existsSync(marker)).toBe(true)
    expect(readFileSync(marker, "utf8")).toBe("finalized")
  })

  it("the step's own stdout is a log, not the protocol: a forged result line there changes nothing", { timeout: 60_000 }, async () => {
    const forging = PROGRAM_CI.replace(
      'yield* Step.run("double"',
      'yield* Step.run("forge", { success: Schema.Number, execute: () => Effect.sync(() => { console.log(JSON.stringify({ _tag: "Result", ok: true, value: 999 })); return 1 }) })\n  yield* Step.run("double"',
    )
    const built = await build(forging)
    const seen = capture()
    const outcome = await runProgram(callFor(built, stepId("forge"), {}, seen))
    expect(outcome).toEqual({ ok: true, value: 1 })
    expect(seen.stdout.join("")).toContain('"value":999')
  })
})

describe("program step and reads", () => {
  const READS_CI = `
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { Job, Pipeline, PlanFiles, Repository, Step, Trigger } from "@cf-ci/pipeline"

export default Repository.make({
  pipelines: [Pipeline.make("check", { on: [Trigger.pullRequest()] }, Effect.fn(function* () {
    const files = yield* PlanFiles
    const version = (yield* files.readText("version.txt")).trim()
    const steps = Effect.gen(function* () {
      yield* Step.run("version", { success: Schema.String, execute: () => Effect.succeed(version) })
    })
    yield* Job.make("build", {}, steps)
  }))],
  reads: ["version.txt"],
})
`

  it("a checkout whose reads file changed after planning still runs the Program step with the planned contents", { timeout: 60_000 }, async () => {
    const planned = treeWith({ "ci/index.ts": READS_CI, "package.json": "{}", "version.txt": "1.0\n" })
    const scratch = mkdtempSync(join(tmpdir(), "cf-ci-program-reads-"))
    const outcome = await evaluateTree({ tree: planned, home: HOME, scratch, ...FROZEN })
    if (!outcome.ok) throw new Error(`evaluation failed: ${JSON.stringify(outcome.problems)}`)
    const built: Built = { tree: planned, scratch, outcome, bundlePath: join(scratch, `bundle-${outcome.bundleDigest}.mjs`) }

    // The checkout the step runs in now says 2.0. Its plan digest must still be the one the claim carries.
    const drifted = treeWith({ "ci/index.ts": READS_CI, "package.json": "{}", "version.txt": "2.0\n" })
    const result = await runProgram(callFor(built, stepId("version"), {}, capture(), { root: drifted }))
    expect(result).toEqual({ ok: true, value: "1.0" })
  })
})
