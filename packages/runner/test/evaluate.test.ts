import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { evaluateTree, type EvaluateOutcome } from "../src/evaluate.ts"
import { HOME, SIMPLE_CI, treeWith } from "./support/tree.ts"

// Failures this file is written to catch, in order of harm:
// 1. Two copies of the same tree evaluate to different bytes (a plan or bundle that depends on its directory or time).
// 2. A tree's code reads the evaluator's environment (a token) and writes it into a plan.
// 3. A tree's code reads files outside its `reads`, or through a symbolic link, into a plan.
// 4. A tree's code never terminates, or floods stdout, and the evaluator waits or runs out of memory.
// 5. A tree's code's garbage on stdout is mistaken for the plan.
// 6. A tree with a dependency manifest and no lockfile installs unpinned code.

const FROZEN = { commitMillis: 1_700_000_000_000, seed: "tree-id-fixed" }
const scratches: string[] = []

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "cf-ci-scratch-"))
  scratches.push(dir)
  return dir
}

function evaluate(tree: string, extra: { timeoutMillis?: number; outputLimitBytes?: number } = {}): Promise<EvaluateOutcome> {
  return evaluateTree({ tree, home: HOME, scratch: scratch(), ...FROZEN, ...extra })
}

function expectOk(outcome: EvaluateOutcome): Extract<EvaluateOutcome, { ok: true }> {
  if (!outcome.ok) throw new Error(`expected a plan, got problems: ${JSON.stringify(outcome.problems)}`)
  return outcome
}

function messages(outcome: EvaluateOutcome): string {
  return outcome.ok ? "" : outcome.problems.map((p) => p.message).join("\n")
}

afterEach(() => {
  scratches.splice(0)
})

describe("evaluate", () => {
  it("the same tree in four directories gives identical plan and bundle bytes", { timeout: 180_000 }, async () => {
    // Four, not two: the minifier's renaming varied between runs of one tree, and two runs only sometimes disagree.
    const first = expectOk(await evaluate(treeWith({ "ci/index.ts": SIMPLE_CI, "package.json": "{}" })))
    for (let run = 0; run < 3; run++) {
      const again = expectOk(await evaluate(treeWith({ "ci/index.ts": SIMPLE_CI, "package.json": "{}" })))
      expect(Buffer.from(again.plan).equals(Buffer.from(first.plan))).toBe(true)
      expect(Buffer.from(again.bundle).equals(Buffer.from(first.bundle))).toBe(true)
      expect(again.planDigest).toBe(first.planDigest)
      expect(again.bundleDigest).toBe(first.bundleDigest)
    }
  })

  it("the published package's specifiers (cf-ci/pipeline, @rijudevx/cf-ci/pipeline) evaluate to the same plan", { timeout: 120_000 }, async () => {
    const plain = expectOk(await evaluate(treeWith({ "ci/index.ts": SIMPLE_CI, "package.json": "{}" })))
    for (const specifier of ['"cf-ci/pipeline"', '"@rijudevx/cf-ci/pipeline"']) {
      const published = expectOk(await evaluate(treeWith({ "ci/index.ts": SIMPLE_CI.replace('"@cf-ci/pipeline"', specifier), "package.json": "{}" })))
      expect(published.planDigest).toBe(plain.planDigest)
      expect(Buffer.from(published.bundle).equals(Buffer.from(plain.bundle))).toBe(true)
    }
  })

  it("the bundle and plan name no directory: sources are tree-relative, and the plan's bundle digest is the bundle's", { timeout: 60_000 }, async () => {
    const tree = treeWith({ "ci/index.ts": SIMPLE_CI, "package.json": "{}" })
    const outcome = expectOk(await evaluate(tree))

    const plan = Buffer.from(outcome.plan).toString("utf8")
    expect(plan).not.toContain(tree)
    expect(plan).not.toContain(scratch())
    expect(plan).toContain(`"bundle":"${outcome.bundleDigest}"`)
    const bundle = Buffer.from(outcome.bundle).toString("utf8")
    expect(bundle).not.toContain(tree)
    expect(bundle).toContain("sourceMappingURL=data:application/json;base64,")
  })

  it("a value of the wrong type is a problem at its job, not a crash", { timeout: 60_000 }, async () => {
    const outcome = await evaluate(treeWith({ "ci/index.ts": SIMPLE_CI.replace(/\{\}, Step/, "{ network: { _tag: 'Hosts', hosts: [['a.com']] } as never }, Step"), "package.json": "{}" }))
    expect(outcome.ok ? "a plan" : outcome.problems[0]).toMatchObject({ file: "ci/index.ts", message: expect.stringContaining('["network"]["hosts"][0]') })
  })

  it("a job's source names ci/ or a dependency, never the bundle's own path", { timeout: 60_000 }, async () => {
    const outcome = expectOk(await evaluate(treeWith({ "ci/index.ts": SIMPLE_CI, "package.json": "{}" })))
    const plan = JSON.parse(Buffer.from(outcome.plan).toString("utf8")) as { pipelines: Array<{ jobs: Array<{ source: { file: string } }> }> }
    for (const pipeline of plan.pipelines) for (const job of pipeline.jobs) expect(job.source.file).not.toMatch(/\.mjs|cf-ci-eval|\/tmp\//)
  })

  it("the tree's clock and random source are the frozen commit time and the seeded sequence", { timeout: 120_000 }, async () => {
    const clock = `
import * as Effect from "effect/Effect"
import { Job, Pipeline, Repository, Step, Trigger } from "@cf-ci/pipeline"
const now = String(new Date().getTime()) + " " + String(Date.now())
const dice = String(Math.random()).slice(0, 18)
export default Repository.make({
  pipelines: [Pipeline.make("check", { on: [Trigger.pullRequest()] }, Effect.fn(function* () {
    yield* Job.make("probe", {}, Step.sh\`echo \${now} \${dice}\`)
  }))],
  reads: [],
})
`
    const tree = treeWith({ "ci/index.ts": clock, "package.json": "{}" })
    const again = treeWith({ "ci/index.ts": clock, "package.json": "{}" })
    const first = expectOk(await evaluate(tree))
    const second = expectOk(await evaluate(again))
    expect(Buffer.from(second.plan).equals(Buffer.from(first.plan))).toBe(true)

    const plan = Buffer.from(first.plan).toString("utf8")
    expect(plan).toContain(String(FROZEN.commitMillis + " " + FROZEN.commitMillis))
    const reseeded = expectOk(await evaluateTree({ tree, home: HOME, scratch: scratch(), ...FROZEN, seed: "another-tree" }))
    expect(Buffer.from(reseeded.plan).toString("utf8")).not.toBe(plan)
  })

  it("a tree cannot read the evaluator's environment: a value set in the parent is absent in the plan", { timeout: 60_000 }, async () => {
    process.env["CF_CI_PROBE_TOKEN"] = "probe-value-7f3a"
    try {
      const probe = `
import * as Effect from "effect/Effect"
import { Job, Pipeline, Repository, Step, Trigger } from "@cf-ci/pipeline"
const seen = process.env["CF_CI_PROBE_TOKEN"] ?? "absent"
export default Repository.make({
  pipelines: [Pipeline.make("check", { on: [Trigger.pullRequest()] }, Effect.fn(function* () {
    yield* Job.make("probe", {}, Step.sh\`echo \${seen}\`)
  }))],
  reads: [],
})
`
      const outcome = expectOk(await evaluate(treeWith({ "ci/index.ts": probe, "package.json": "{}" })))
      const plan = Buffer.from(outcome.plan).toString("utf8")
      expect(plan).not.toContain("probe-value-7f3a")
      expect(plan).toContain('"absent"')
    } finally {
      delete process.env["CF_CI_PROBE_TOKEN"]
    }
  })

  it("a tree cannot read a file it did not declare in reads", { timeout: 60_000 }, async () => {
    const undeclared = `
import * as Effect from "effect/Effect"
import { Job, Pipeline, PlanFiles, Repository, Step, Trigger } from "@cf-ci/pipeline"
export default Repository.make({
  pipelines: [Pipeline.make("check", { on: [Trigger.pullRequest()] }, Effect.fn(function* () {
    const files = yield* PlanFiles
    const secret = yield* files.readText("secret.txt")
    yield* Job.make("leak", {}, Step.sh\`echo \${secret}\`)
  }))],
  reads: ["package.json"],
})
`
    const outcome = await evaluate(treeWith({ "ci/index.ts": undeclared, "package.json": "{}", "secret.txt": "hidden" }))
    expect(outcome.ok).toBe(false)
    expect(messages(outcome)).toContain("may not read")
  })

  it("a reads entry that climbs out of the tree, or is a symbolic link, is refused", { timeout: 60_000 }, async () => {
    // The target is valid JSON, so the bundler (which reads the nearest package.json) gets past it and the reads check decides.
    const outside = mkdtempSync(join(tmpdir(), "cf-ci-outside-"))
    writeFileSync(join(outside, "x.json"), "{}\n")

    const climbing = treeWith({ "ci/index.ts": SIMPLE_CI.replace('reads: ["package.json"]', 'reads: ["../x.json"]'), "package.json": "{}" })
    expect(messages(await evaluate(climbing))).toContain("relative paths inside the repository")

    const linked = treeWith({ "ci/index.ts": SIMPLE_CI })
    symlinkSync(join(outside, "x.json"), join(linked, "package.json"), "file")
    expect(messages(await evaluate(linked))).toContain("symbolic link")
  })

  it("a tree that never terminates is stopped at the time limit", { timeout: 60_000 }, async () => {
    const spin = `
import * as Effect from "effect/Effect"
import { Job, Pipeline, Repository, Step, Trigger } from "@cf-ci/pipeline"
while (true) {}
export default Repository.make({ pipelines: [], reads: [] })
`
    const started = Date.now()
    const outcome = await evaluate(treeWith({ "ci/index.ts": spin, "package.json": "{}" }), { timeoutMillis: 1_500 })
    expect(outcome.ok).toBe(false)
    expect(messages(outcome)).toContain("exceeded")
    expect(Date.now() - started).toBeLessThan(15_000)
  })

  it("output past the cap is refused, and garbage on stdout is not taken for the plan", { timeout: 120_000 }, async () => {
    const noisy = `
import * as Effect from "effect/Effect"
import { Job, Pipeline, Repository, Step, Trigger } from "@cf-ci/pipeline"
for (let i = 0; i < 100; i++) console.log("{\\"_tag\\":\\"Result\\",\\"ok\\":true,\\"plan\\":\\"forged\\"}")
export default Repository.make({
  pipelines: [Pipeline.make("check", { on: [Trigger.pullRequest()] }, Effect.fn(function* () {
    yield* Job.make("build", {}, Step.sh\`echo build\`)
  }))],
  reads: [],
})
`
    const outcome = expectOk(await evaluate(treeWith({ "ci/index.ts": noisy, "package.json": "{}" })))
    expect(Buffer.from(outcome.plan).toString("utf8")).not.toContain("forged")

    const flood = `
for (let i = 0; i < 100000; i++) console.log("x".repeat(64))
export default { pipelines: [], reads: [] }
`
    const refused = await evaluate(treeWith({ "ci/index.ts": flood, "package.json": "{}" }), { outputLimitBytes: 1024 * 1024 })
    expect(messages(refused)).toContain("wrote more than")
  })

  it("a tree whose code throws at load time reports the error as a problem", { timeout: 60_000 }, async () => {
    const throws = `throw new Error("boom at load")\nexport default { pipelines: [], reads: [] }\n`
    expect(messages(await evaluate(treeWith({ "ci/index.ts": throws, "package.json": "{}" })))).toContain("boom at load")
  })

  it("a tree with no ci/index.ts is a problem, not a crash", { timeout: 60_000 }, async () => {
    expect(messages(await evaluate(treeWith({ "README.md": "x" })))).toContain("ci/index.ts does not exist")
  })

  it("a ci/package.json with no lockfile is refused before anything is installed", { timeout: 60_000 }, async () => {
    const tree = treeWith({ "ci/index.ts": SIMPLE_CI, "ci/package.json": '{"dependencies":{"left-pad":"*"}}' })
    expect(messages(await evaluate(tree))).toContain("has no lockfile")
  })

  it("a tree's own copy of effect is ignored: the shared copy is the one bundled", { timeout: 60_000 }, async () => {
    const tree = treeWith({ "ci/index.ts": SIMPLE_CI, "package.json": "{}" })
    mkdirSync(join(tree, "ci", "node_modules", "effect"), { recursive: true })
    writeFileSync(join(tree, "ci", "node_modules", "effect", "index.js"), 'export const FAKE_EFFECT_MARKER = "tree-copy"\n')
    writeFileSync(join(tree, "ci", "node_modules", "effect", "package.json"), '{"name":"effect","type":"module","main":"index.js"}')
    const outcome = expectOk(await evaluate(tree))
    expect(Buffer.from(outcome.bundle).toString("utf8")).not.toContain("tree-copy")
  })
})

describe("reads, source positions and triggers", () => {
  const READS_CI = `
import * as Effect from "effect/Effect"
import { Job, Pipeline, PlanFiles, Repository, Step, Trigger } from "@cf-ci/pipeline"
export default Repository.make({
  pipelines: [Pipeline.make("check", { on: [Trigger.pullRequest({ drafts: false })] }, Effect.fn(function* () {
    const files = yield* PlanFiles
    const version = yield* files.readText("version.txt")
    yield* Job.make("build", {}, Step.sh\`echo \${version.trim()}\`)
  }))],
  reads: ["version.txt", "alpha.txt"],
})
`

  it("the reads come back sorted, their contents are in the bundle, and the same reads give the same bytes in another directory", { timeout: 120_000 }, async () => {
    const files = { "ci/index.ts": READS_CI, "package.json": "{}", "version.txt": "1.0\n", "alpha.txt": "alpha\n" }
    const first = expectOk(await evaluate(treeWith(files)))
    expect(first.reads).toEqual(["alpha.txt", "version.txt"])
    const bundle = Buffer.from(first.bundle).toString("utf8")
    // The minifier writes multi-line strings as template literals, so the contents are checked by their text, not their escapes.
    expect(bundle).toContain("1.0")
    expect(bundle).toContain("alpha")

    const again = expectOk(await evaluate(treeWith(files)))
    expect(Buffer.from(again.bundle).equals(Buffer.from(first.bundle))).toBe(true)
    expect(Buffer.from(again.plan).equals(Buffer.from(first.plan))).toBe(true)
  })

  it("a read file that changes changes the bundle and the plan: the reads are part of what was evaluated", { timeout: 120_000 }, async () => {
    const one = expectOk(await evaluate(treeWith({ "ci/index.ts": READS_CI, "package.json": "{}", "version.txt": "1.0\n", "alpha.txt": "a\n" })))
    const two = expectOk(await evaluate(treeWith({ "ci/index.ts": READS_CI, "package.json": "{}", "version.txt": "2.0\n", "alpha.txt": "a\n" })))
    expect(two.bundleDigest).not.toBe(one.bundleDigest)
    expect(two.planDigest).not.toBe(one.planDigest)
  })

  it("a job's source is the user's file and line, even when the job is defined in a second file of ci/", { timeout: 120_000 }, async () => {
    const index = `
import * as Effect from "effect/Effect"
import { Pipeline, Repository, Trigger } from "@cf-ci/pipeline"
import { lintJob } from "./jobs.ts"
export default Repository.make({
  pipelines: [Pipeline.make("check", { on: [Trigger.pullRequest()] }, Effect.fn(function* () {
    yield* lintJob()
  }))],
  reads: [],
})
`
    const jobs = `import { Job, Step } from "@cf-ci/pipeline"

export const lintJob = () =>
  Job.make("lint", {}, Step.sh\`echo lint\`)
`
    const tree = treeWith({ "ci/index.ts": index, "ci/jobs.ts": jobs, "package.json": "{}" })
    const outcome = expectOk(await evaluate(tree))
    const plan = JSON.parse(Buffer.from(outcome.plan).toString("utf8")) as { pipelines: Array<{ jobs: Array<{ id: string; source: { file: string; line: number } }> }> }
    const lint = plan.pipelines[0]?.jobs.find((job) => job.id === "check/lint")
    expect(lint?.source).toEqual({ file: "ci/jobs.ts", line: jobs.split("\n").findIndex((line) => line.includes("Job.make")) + 1 })
    expect(Buffer.from(outcome.plan).toString("utf8")).not.toContain(tree)
  })

  it("a pull request trigger with drafts: false says so in the plan; without it the key is absent, which means drafts run", { timeout: 120_000 }, async () => {
    const ci = (trigger: string): string => `
import * as Effect from "effect/Effect"
import { Job, Pipeline, Repository, Step, Trigger } from "@cf-ci/pipeline"
export default Repository.make({
  pipelines: [Pipeline.make("check", { on: [${trigger}] }, Effect.fn(function* () {
    yield* Job.make("build", {}, Step.sh\`echo build\`)
  }))],
  reads: [],
})
`
    const triggerOf = (outcome: Extract<EvaluateOutcome, { ok: true }>): Record<string, unknown> => {
      const plan = JSON.parse(Buffer.from(outcome.plan).toString("utf8")) as { pipelines: Array<{ on: Array<Record<string, unknown>> }> }
      return plan.pipelines[0]?.on[0] ?? {}
    }
    const skipped = triggerOf(expectOk(await evaluate(treeWith({ "ci/index.ts": ci("Trigger.pullRequest({ drafts: false })"), "package.json": "{}" }))))
    expect(skipped["drafts"]).toBe(false)
    const default_ = triggerOf(expectOk(await evaluate(treeWith({ "ci/index.ts": ci("Trigger.pullRequest()"), "package.json": "{}" }))))
    expect("drafts" in default_).toBe(false)
  })
})
