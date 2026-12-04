import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import * as Effect from "effect/Effect"
import { SyncRequest, decodePlan } from "@cf-ci/plan"
import { zstdDecompressSync } from "node:zlib"
import { evaluateTree } from "../src/evaluate.ts"
import { Plane } from "./support/plane.ts"
import { HOME, SIMPLE_CI, treeWith } from "./support/tree.ts"
import { CLAIM_TOKEN, allData, claim, gitFixture, job, literal, sandboxDir, shell, startRunner, waitUntil } from "./support/harness.ts"

type WireEvent = (typeof SyncRequest.Type)["events"][number]

// What these tests are for, most harmful first:
// 1. A job runs code that is not the planned bundle, or a result is accepted from a runner without the lease.
// 2. Evaluate mode posts a plan that does not decode, or whose bundle digest is not the bundle it posts.
// 3. ArtifactPut archives a file outside the workspace (through `..` or a symbolic link).
// 4. A cancelled step that ignores SIGTERM is never killed, so the job never ends.

const FROZEN = { commitMillis: 1_700_000_000_000, seed: "tree-id-integration" }
const planes: Plane[] = []

afterEach(async () => {
  for (const p of planes.splice(0)) await p.close()
})

async function plane(steps: ReadonlyArray<Record<string, unknown>>, claimInput: Record<string, unknown> = {}, jobExtra: Record<string, unknown> = {}): Promise<Plane> {
  const p = new Plane(CLAIM_TOKEN, claim({ job: job(steps, jobExtra), ...claimInput }))
  planes.push(p)
  await p.listen()
  return p
}

function dirs(): { workdir: string; spool: string; root: string } {
  const root = sandboxDir()
  return { root, workdir: join(root, "work"), spool: join(root, "spool") }
}

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex")

describe("evaluate mode, over the protocol", () => {
  it("claims, checks out, evaluates, and posts a plan whose bundle is the one it posts", { timeout: 120_000 }, async () => {
    const repo = gitFixture({ "ci/index.ts": SIMPLE_CI, "package.json": "{}" })
    const p = await plane([shell("unused", "true")])
    p.addGitRepo("repo", repo.dir)
    p.setEvaluateReply({
      leaseToken: "evaluate-lease-5c2d",
      checkout: { url: `${p.origin}/git/repo`, sha: repo.sha, depth: 0 },
      commitMillis: FROZEN.commitMillis,
      seed: FROZEN.seed,
    })
    const d = dirs()

    const run = startRunner(p, { CF_CI_MODE: "evaluate", CF_CI_HOME: HOME, CF_CI_WORKDIR: d.workdir, CF_CI_SPOOL: d.spool })
    expect((await run.exit).code).toBe(0)

    expect(p.evaluateResults).toHaveLength(1)
    const body = p.evaluateResults[0] as { planBase64: string; bundleBase64: string }
    const bundle = Buffer.from(body.bundleBase64, "base64")
    const decoded = await Effect.runPromise(decodePlan(Buffer.from(body.planBase64, "base64")))
    expect(decoded.plan.pipelines.map((pipeline) => pipeline.name)).toEqual(["check"])
    expect(decoded.plan.bundle).toBe(sha256(bundle))
  })

  it("a repository whose evaluation fails posts the problems, and still exits 0", { timeout: 120_000 }, async () => {
    const repo = gitFixture({ "ci/index.ts": 'throw new Error("no plan for you")\n', "package.json": "{}" })
    const p = await plane([shell("unused", "true")])
    p.addGitRepo("repo", repo.dir)
    p.setEvaluateReply({ leaseToken: "evaluate-lease-9e1a", checkout: { url: `${p.origin}/git/repo`, sha: repo.sha, depth: 0 }, commitMillis: FROZEN.commitMillis, seed: FROZEN.seed })
    const d = dirs()

    const run = startRunner(p, { CF_CI_MODE: "evaluate", CF_CI_HOME: HOME, CF_CI_WORKDIR: d.workdir, CF_CI_SPOOL: d.spool })
    expect((await run.exit).code).toBe(0)
    const body = p.evaluateResults[0] as { problems: Array<{ message: string }> }
    expect(body.problems.map((problem) => problem.message).join("\n")).toContain("no plan for you")
  })
})

describe("program step, inside a job", () => {
  const PROGRAM_CI = `
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { Job, Pipeline, Repository, Step, Trigger } from "@cf-ci/pipeline"
const steps = Effect.gen(function* () {
  yield* Step.run("double", { input: { n: 21 }, success: Schema.Number, execute: ({ n }) => Effect.succeed(n * 2) })
})
export default Repository.make({
  pipelines: [Pipeline.make("check", { on: [Trigger.pullRequest()] }, Effect.fn(function* () {
    yield* Job.make("build", {}, steps)
  }))],
  reads: [],
})
`
  const programStep = { _tag: "Program", id: "check/build/double", input: { n: literal(21) }, success: { type: "number" }, when: literal(true) }

  async function evaluated(): Promise<{ planDigest: string; bundleDigest: string; bundle: Buffer }> {
    const tree = treeWith({ "ci/index.ts": PROGRAM_CI, "package.json": "{}" })
    const outcome = await evaluateTree({ tree, home: HOME, scratch: sandboxDir(), ...FROZEN })
    if (!outcome.ok) throw new Error(JSON.stringify(outcome.problems))
    return { planDigest: outcome.planDigest, bundleDigest: outcome.bundleDigest, bundle: Buffer.from(outcome.bundle) }
  }

  it("downloads the planned bundle under the lease, verifies it, and reports the step's value", { timeout: 120_000 }, async () => {
    const built = await evaluated()
    const p = await plane([programStep], {
      plan: built.planDigest,
      bundle: built.bundleDigest,
      commitMillis: FROZEN.commitMillis,
      seed: FROZEN.seed,
    })
    p.addBundle(built.bundleDigest, built.bundle)
    const d = dirs()

    const run = startRunner(p, { CF_CI_WORKDIR: d.workdir, CF_CI_SPOOL: d.spool })
    expect((await run.exit).code).toBe(0)

    const ended = p.events.find((e): e is Extract<WireEvent, { _tag: "StepEnded" }> => e._tag === "StepEnded" && e.step === "check/build/double")
    expect(ended?.outcome).toMatchObject({ status: "success", outputs: 42 })
  })

  it("a claim whose plan digest is not what the bundle plans is PlanDrift, and the step's value is not reported", { timeout: 120_000 }, async () => {
    const built = await evaluated()
    const p = await plane([programStep], { plan: "0".repeat(64), bundle: built.bundleDigest, commitMillis: FROZEN.commitMillis, seed: FROZEN.seed })
    p.addBundle(built.bundleDigest, built.bundle)
    const d = dirs()

    const run = startRunner(p, { CF_CI_WORKDIR: d.workdir, CF_CI_SPOOL: d.spool })
    expect((await run.exit).code).toBe(0)

    const ended = p.events.find((e): e is Extract<WireEvent, { _tag: "StepEnded" }> => e._tag === "StepEnded" && e.step === "check/build/double")
    expect(ended?.outcome).toMatchObject({ status: "failure", tag: "PlanDrift" })
    expect(allData(p.events)).not.toContain('"outputs":42')
  })

  it("a bundle the control plane serves under the wrong digest is refused before any step code runs", { timeout: 120_000 }, async () => {
    const built = await evaluated()
    const p = await plane([programStep], { plan: built.planDigest, bundle: built.bundleDigest, commitMillis: FROZEN.commitMillis, seed: FROZEN.seed })
    p.addBundle(built.bundleDigest, Buffer.from("// not the planned bundle\n"))
    const d = dirs()

    const run = startRunner(p, { CF_CI_WORKDIR: d.workdir, CF_CI_SPOOL: d.spool })
    expect((await run.exit).code).toBe(0)
    const ended = p.events.find((e): e is Extract<WireEvent, { _tag: "StepEnded" }> => e._tag === "StepEnded" && e.step === "check/build/double")
    expect(ended?.outcome).toMatchObject({ status: "failure", tag: "PlanDrift" })
  })
})

describe("ArtifactPut", () => {
  // `"always"` runs after an earlier failure; a plain `true` would be skipped, since it means "unless something failed".
  const put = (path: string) => ({ _tag: "ArtifactPut", id: "build/pack", name: "report", path: literal(path), when: literal("always") })

  it("archives the file, uploads it under its name, and the upload's digest is the archive's", { timeout: 60_000 }, async () => {
    const p = await plane([shell("make", "mkdir -p out && echo report > out/report.txt"), put("out/report.txt")])
    const d = dirs()
    const run = startRunner(p, { CF_CI_WORKDIR: d.workdir, CF_CI_SPOOL: d.spool })
    expect((await run.exit).code).toBe(0)

    const upload = p.puts.find((u) => u.key === "artifact/report")
    expect(upload).toBeDefined()
    expect(upload?.sha256).toBe(sha256(upload?.body ?? Buffer.alloc(0)))
    const listing = execFileSync("tar", ["-t", "-f", "-"], { input: zstdDecompressSync(upload?.body ?? Buffer.alloc(0)) }).toString()
    expect(listing.trim().split("\n")).toContain("report.txt")
  })

  it("a missing path is NotFound; a path that climbs out of the workspace is refused", { timeout: 60_000 }, async () => {
    const root = dirs()
    writeFileSync(join(root.root, "outside.txt"), "outside\n")
    mkdirSync(root.workdir, { recursive: true })
    const p = await plane([put("nope.txt"), put("../outside.txt")])
    const run = startRunner(p, { CF_CI_WORKDIR: root.workdir, CF_CI_SPOOL: root.spool })
    expect((await run.exit).code).toBe(0)

    const outcomes = p.events.filter((e): e is Extract<WireEvent, { _tag: "StepEnded" }> => e._tag === "StepEnded" && e.step === "build/pack")
    expect(outcomes.map((e) => e.outcome)).toEqual([
      expect.objectContaining({ status: "failure", tag: "NotFound" }),
      expect.objectContaining({ status: "failure", tag: "OutsideWorkspace" }),
    ])
    expect(p.puts).toHaveLength(0)
  })

  it("a symbolic link inside the workspace that points outside it is refused", { timeout: 60_000 }, async () => {
    const root = dirs()
    const outsideDir = mkdtempSync(join(tmpdir(), "cf-ci-artifact-outside-"))
    writeFileSync(join(outsideDir, "secret.txt"), "outside\n")
    mkdirSync(root.workdir, { recursive: true })
    symlinkSync(outsideDir, join(root.workdir, "link"))
    const p = await plane([put("link/secret.txt")])
    const run = startRunner(p, { CF_CI_WORKDIR: root.workdir, CF_CI_SPOOL: root.spool })
    expect((await run.exit).code).toBe(0)

    const ended = p.events.find((e): e is Extract<WireEvent, { _tag: "StepEnded" }> => e._tag === "StepEnded" && e.step === "build/pack")
    expect(ended?.outcome).toMatchObject({ status: "failure", tag: "OutsideWorkspace" })
    expect(p.puts).toHaveLength(0)
  })
})

describe("cancel escalation", () => {
  it("a step that ignores SIGTERM is killed with SIGKILL after the grace period; the job ends cancelled", { timeout: 90_000 }, async () => {
    const d = dirs()
    mkdirSync(d.workdir, { recursive: true })
    const pidFile = join(d.workdir, "sleeper.pid")
    const p = await plane([shell("stubborn", 'trap "" TERM; sleep 60 & echo $! > "$PIDFILE"; wait')], { env: { PIDFILE: pidFile } })

    const run = startRunner(p, { CF_CI_WORKDIR: d.workdir, CF_CI_SPOOL: d.spool })
    await waitUntil(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "")
    const sleeper = Number(readFileSync(pidFile, "utf8").trim())
    p.cancel = true
    const cancelledAt = Date.now()
    expect((await run.exit).code).toBe(0)
    const elapsed = Date.now() - cancelledAt

    // SIGTERM is ignored, so the runner must wait out the grace period before the SIGKILL. Nothing else ends this step.
    expect(elapsed).toBeGreaterThanOrEqual(9_000)
    expect(elapsed).toBeLessThan(30_000)
    expect(alive(sleeper)).toBe(false)
    const ended = p.events.find((e): e is Extract<WireEvent, { _tag: "JobEnded" }> => e._tag === "JobEnded")
    expect(ended?.report).toMatchObject({ status: "cancelled" })
  })
})

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
