import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { SyncRequest } from "@cf-ci/plan"
import { Plane } from "./support/plane.ts"
import { CLAIM_TOKEN, claim, job, sandboxDir, shell, startRunner, streamText } from "./support/harness.ts"

// A dynamic split's machine runs the job's steps once per batch, asking the Run over `/sync` for the next one until
// it is told `done`. Each test names the silent, destructive defect:
// - a batch never asked for, or run twice: a file that never runs, or one that runs while another machine idles;
// - the same slice run on every batch because the batch's values never reach the steps;
// - a failing batch followed by more work: a machine burning itself on a job that is already lost;
// - test timings sent once for the whole job instead of per batch: a flaky retry cannot name the files that failed.

type Steps = ReadonlyArray<Record<string, unknown>>
type WireEvent = (typeof SyncRequest.Type)["events"][number]
interface Batch { readonly files: ReadonlyArray<string>; readonly values: Record<string, unknown> }

const planes: Plane[] = []

afterEach(async () => {
  for (const p of planes.splice(0)) await p.close()
})

async function plane(steps: Steps, batches: ReadonlyArray<Batch>, options: { dynamic?: boolean } = {}): Promise<Plane> {
  const p = new Plane(CLAIM_TOKEN, claim({
    job: job([...steps], { junit: ["reports/**/*.xml"] }),
    values: {},
    ...(options.dynamic === false ? {} : { dynamic: true }),
  }))
  p.batches.push(...batches)
  planes.push(p)
  await p.listen()
  return p
}

/** A workdir and spool of one test, the workdir already made. */
const sandbox = (): { readonly workdir: string; readonly spool: string } => {
  const root = sandboxDir()
  const workdir = join(root, "work")
  mkdirSync(workdir, { recursive: true })
  return { workdir, spool: join(root, "spool") }
}

const start = (p: Plane): ReturnType<typeof startRunner> => {
  const dir = sandbox()
  return startRunner(p, { CF_CI_WORKDIR: dir.workdir, CF_CI_SPOOL: dir.spool })
}

const args = (text: string): Record<string, unknown> => ({ "t#args/0": text })

/** Echoes the batch's file, and writes a JUnit report naming it: one case, half a second. */
const echoBatch = shell(
  "t",
  `mkdir -p reports && printf '<testsuite name="%s" time="0.5"><testcase classname="c" name="one" time="0.5" /></testsuite>' "$1" > reports/shard.xml && printf '%s\\n' "$1"`,
  { args: [{ _tag: "Element" }] },
)

/** A batched step runs once per batch, so each pass is its own log stream and its offsets restart: read by seq. */
const logText = (p: Plane, step: string): string =>
  p.events.flatMap((e) => (e._tag === "Log" && e.step === step && e.fd === "stdout" ? [e.data] : [])).join("")

const ended = (p: Plane): Extract<WireEvent, { _tag: "JobEnded" }> | undefined =>
  p.events.find((e): e is Extract<WireEvent, { _tag: "JobEnded" }> => e._tag === "JobEnded")

describe("a dynamic split's batches", () => {
  it("runs one pass per batch, in queue order, and nothing once the queue is done", { timeout: 60_000 }, async () => {
    const p = await plane([echoBatch], [
      { files: ["a.test.ts"], values: args("a.test.ts") },
      { files: ["b.test.ts"], values: args("b.test.ts") },
    ])
    const run = start(p)
    expect((await run.exit).code).toBe(0)
    expect(logText(p, "t").trim().split("\n")).toEqual(["a.test.ts", "b.test.ts"])
    // One line per batch, so the balance between machines is readable after the run.
    expect(logText(p, "cf-ci/batch").trim().split("\n").map((line) => line.replace(/ in .*$/, ""))).toEqual([
      "batch 1: 1 file",
      "batch 2: 1 file",
    ])
    // One ask per batch, then the empty queue answers done: three asks, three ids, the last one told `done`.
    expect(p.batchAsks).toHaveLength(3)
    expect(new Set(p.batchAsks).size).toBe(3)
    expect(ended(p)?.report).toMatchObject({ status: "success" })
  })

  it("sends each batch's test timings with the batch, not once for the job", { timeout: 60_000 }, async () => {
    const p = await plane([echoBatch], [
      { files: ["a.test.ts"], values: args("a.test.ts") },
      { files: ["b.test.ts"], values: args("b.test.ts") },
    ])
    const run = start(p)
    expect((await run.exit).code).toBe(0)
    const timed = p.events.filter((e): e is Extract<WireEvent, { _tag: "TestTimes" }> => e._tag === "TestTimes")
    expect(timed.map((t) => Object.keys(t.files))).toEqual([["a.test.ts"], ["b.test.ts"]])
  })

  it("stops after a failing batch and leaves the rest of the queue for other machines", { timeout: 60_000 }, async () => {
    const failing = shell("t", `test "$1" != boom && printf '%s\\n' "$1"`, { args: [{ _tag: "Element" }] })
    const p = await plane([failing], [
      { files: ["a.test.ts"], values: args("ok") },
      { files: ["b.test.ts"], values: args("boom") },
      { files: ["c.test.ts"], values: args("ok") },
    ])
    const run = start(p)
    expect((await run.exit).code).toBe(0)
    expect(streamText(p.events, "t", "stdout").trim().split("\n")).toEqual(["ok"])
    // Two batches asked for; the third is still in the queue for another machine.
    expect(p.batchAsks).toHaveLength(2)
    expect(p.batches).toHaveLength(1)
    expect(ended(p)?.report).toMatchObject({ status: "failure" })
  })

  it("a static job never asks for a batch, even when the queue has some", { timeout: 60_000 }, async () => {
    const p = await plane([shell("t", "printf 'once\\n'")], [{ files: ["a.test.ts"], values: args("a.test.ts") }], { dynamic: false })
    const run = start(p)
    expect((await run.exit).code).toBe(0)
    expect(streamText(p.events, "t", "stdout")).toBe("once\n")
    expect(p.batchAsks).toEqual([])
  })
})
