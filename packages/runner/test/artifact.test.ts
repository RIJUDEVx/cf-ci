import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { SyncRequest } from "@cf-ci/plan"
import { zstdCompressSync, zstdDecompressSync } from "node:zlib"
import { execFileSync } from "node:child_process"
import { rawTar } from "./support/tar.ts"
import { Plane } from "./support/plane.ts"
import { CLAIM_TOKEN, allData, claim, job, literal, sandboxDir, shell, startRunner } from "./support/harness.ts"

type WireEvent = (typeof SyncRequest.Type)["events"][number]

// What these tests are for, most harmful first:
// 1. ArtifactGet downloads and extracts a URL the sandbox chose, instead of the control plane's signed object.
// 2. ArtifactPut archives a file outside the workspace, or an empty match uploads an empty artifact as success.
// 3. A `to` that climbs out of the workspace writes outside it; a hostile archive inside it does the same.
// 4. A partial or corrupt download is extracted anyway, or leaves files behind.
// 5. A broken JUnit report fails the step instead of warning.

const planes: Plane[] = []

afterEach(async () => {
  for (const p of planes.splice(0)) await p.close()
})

async function plane(steps: ReadonlyArray<Record<string, unknown>>, claimInput: Record<string, unknown> = {}): Promise<Plane> {
  const p = new Plane(CLAIM_TOKEN, claim({ job: job(steps), ...claimInput }))
  planes.push(p)
  await p.listen()
  return p
}

function dirs(): { workdir: string; spool: string; root: string } {
  const root = sandboxDir()
  return { root, workdir: join(root, "work"), spool: join(root, "spool") }
}

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex")
const put = (path: string, extra: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ _tag: "ArtifactPut", id: "build/pack", name: "report", path: literal(path), when: literal("always"), ...extra })
const get = (id: string, to: string, always = false): Record<string, unknown> =>
  ({ _tag: "ArtifactGet", id, from: literal("ignored"), to, when: always ? literal("always") : literal(true) })
/** An archive whose root holds `files`, as the runner's own archives do. Independent of `createArchive`. */
const fixtureArchive = (files: Record<string, string>): Buffer => {
  const dir = sandboxDir()
  for (const [name, content] of Object.entries(files)) {
    const full = join(dir, name)
    mkdirSync(join(dir, name.split("/").slice(0, -1).join("/")), { recursive: true })
    writeFileSync(full, content)
  }
  const listing = execFileSync("tar", ["-c", "-f", "-", "-C", dir, ...Object.keys(files)], { encoding: "buffer" }) as Buffer
  return Buffer.from(zstdCompressSync(listing))
}

describe("ArtifactPut layouts", () => {
  it("a directory contributes its contents: path out then to dist gives dist/r.txt", { timeout: 60_000 }, async () => {
    const p = await plane([shell("make", "mkdir -p out/nested && echo r > out/r.txt && echo b > out/nested/b.txt"), put("out")])
    const d = dirs()
    const run = startRunner(p, { CF_CI_WORKDIR: d.workdir, CF_CI_SPOOL: d.spool })
    expect((await run.exit).code).toBe(0)

    const upload = p.puts.find((u) => u.key === "artifact/report")
    expect(upload).toBeDefined()
    expect(upload?.sha256).toBe(sha256(upload?.body ?? Buffer.alloc(0)))
    const listing = execFileSync("tar", ["-t", "-f", "-"], { input: zstdDecompressSync(upload?.body ?? Buffer.alloc(0)) }).toString()
    expect(listing.trim().split("\n").sort()).toEqual(["nested/", "nested/b.txt", "r.txt"])
    const ended = p.events.find((e): e is Extract<WireEvent, { _tag: "StepEnded" }> => e._tag === "StepEnded" && e.step === "build/pack")
    expect(ended?.outcome).toMatchObject({ status: "success" })
  })

  it("a glob stores matches relative to its literal prefix; an empty match and a bad name fail the step", { timeout: 60_000 }, async () => {
    const p = await plane([
      shell("make", "mkdir -p out && echo a > out/a.txt && echo b > out/b.log"),
      { _tag: "ArtifactPut", id: "build/glob", name: "texts", path: literal("out/*.txt"), when: literal("always") },
      { _tag: "ArtifactPut", id: "build/empty", name: "none", path: literal("out/*.missing"), when: literal("always") },
      { _tag: "ArtifactPut", id: "build/bad", name: "a/b", path: literal("out/a.txt"), when: literal("always") },
    ])
    const d = dirs()
    const run = startRunner(p, { CF_CI_WORKDIR: d.workdir, CF_CI_SPOOL: d.spool })
    expect((await run.exit).code).toBe(0)

    const glob = p.puts.find((u) => u.key === "artifact/texts")
    expect(glob).toBeDefined()
    const listing = execFileSync("tar", ["-t", "-f", "-"], { input: zstdDecompressSync(glob?.body ?? Buffer.alloc(0)) }).toString()
    expect(listing.trim().split("\n")).toEqual(["a.txt"])
    const outcomes = p.events.filter((e): e is Extract<WireEvent, { _tag: "StepEnded" }> => e._tag === "StepEnded")
    expect(outcomes.find((e) => e.step === "build/empty")?.outcome).toMatchObject({ status: "failure", tag: "EmptyArtifact" })
    expect(outcomes.find((e) => e.step === "build/bad")?.outcome).toMatchObject({ status: "failure", tag: "InvalidName" })
    expect(p.puts.some((u) => u.key === "artifact/none" || u.key === "artifact/a/b")).toBe(false)
  })
})

describe("ArtifactGet", () => {
  it("downloads the control plane's object, verifies it and extracts into `to`, overwriting files and keeping others", { timeout: 60_000 }, async () => {
    const archive = fixtureArchive({ "r.txt": "fresh\n" })
    const setup = shell("make", "mkdir -p dist && echo stale > dist/r.txt && echo keep > dist/keep.txt")
    const p = await plane([setup, get("build/fetch", "dist")])
    p.setReply(claim({
      job: job([setup, get("build/fetch", "dist")]),
      artifacts: { "build/fetch": { url: `${p.origin}/cache/served.tar.zst`, sha256: sha256(archive), name: "report", bytes: archive.length } },
    }))
    p.addCacheObject("served.tar.zst", archive)
    const d = dirs()
    const run = startRunner(p, { CF_CI_WORKDIR: d.workdir, CF_CI_SPOOL: d.spool })
    expect((await run.exit).code).toBe(0)

    expect(readFileSync(join(d.workdir, "dist", "r.txt"), "utf8")).toBe("fresh\n")
    expect(readFileSync(join(d.workdir, "dist", "keep.txt"), "utf8")).toBe("keep\n")
    const ended = p.events.find((e): e is Extract<WireEvent, { _tag: "StepEnded" }> => e._tag === "StepEnded" && e.step === "build/fetch")
    expect(ended?.outcome).toMatchObject({ status: "success" })
  })

  it("without a resolution the step fails and fetches nothing", { timeout: 60_000 }, async () => {
    const p = await plane([get("build/fetch", "dist")])
    const d = dirs()
    const run = startRunner(p, { CF_CI_WORKDIR: d.workdir, CF_CI_SPOOL: d.spool })
    expect((await run.exit).code).toBe(0)

    const ended = p.events.find((e): e is Extract<WireEvent, { _tag: "StepEnded" }> => e._tag === "StepEnded" && e.step === "build/fetch")
    expect(ended?.outcome).toMatchObject({ status: "failure", tag: "Unresolved" })
  })

  it("a digest mismatch fails the step and leaves nothing behind", { timeout: 60_000 }, async () => {
    const archive = fixtureArchive({ "r.txt": "fresh\n" })
    const p = await plane([get("build/fetch", "dist")])
    p.addCacheObject("served.tar.zst", archive)
    p.setReply(claim({
      job: job([get("build/fetch", "dist")]),
      artifacts: { "build/fetch": { url: `${p.origin}/cache/served.tar.zst`, sha256: "0".repeat(64), name: "report", bytes: archive.length } },
    }))
    const d = dirs()
    const run = startRunner(p, { CF_CI_WORKDIR: d.workdir, CF_CI_SPOOL: d.spool })
    expect((await run.exit).code).toBe(0)

    const ended = p.events.find((e): e is Extract<WireEvent, { _tag: "StepEnded" }> => e._tag === "StepEnded" && e.step === "build/fetch")
    expect(ended?.outcome).toMatchObject({ status: "failure", tag: "DownloadFailed" })
    expect(existsSync(join(d.workdir, "dist", "r.txt"))).toBe(false)
  })

  it("a destination that climbs out is refused, and a hostile archive inside `to` is refused", { timeout: 60_000 }, async () => {
    const hostile = Buffer.from(zstdCompressSync(rawTar([{ name: "../escape.txt", body: "pwned" }])))
    const p = await plane([get("build/fetch-out", "../outside", true), get("build/fetch-in", "dist", true)])
    p.addCacheObject("hostile.tar.zst", hostile)
    p.setReply(claim({
      job: job([get("build/fetch-out", "../outside", true), get("build/fetch-in", "dist", true)]),
      artifacts: {
        "build/fetch-out": { url: `${p.origin}/cache/hostile.tar.zst`, sha256: sha256(hostile), name: "report", bytes: hostile.length },
        "build/fetch-in": { url: `${p.origin}/cache/hostile.tar.zst`, sha256: sha256(hostile), name: "report", bytes: hostile.length },
      },
    }))
    const d = dirs()
    mkdirSync(d.workdir, { recursive: true })
    const run = startRunner(p, { CF_CI_WORKDIR: d.workdir, CF_CI_SPOOL: d.spool })
    expect((await run.exit).code).toBe(0)

    const outcomes = p.events.filter((e): e is Extract<WireEvent, { _tag: "StepEnded" }> => e._tag === "StepEnded")
    expect(outcomes.find((e) => e.step === "build/fetch-out")?.outcome).toMatchObject({ status: "failure", tag: "OutsideWorkspace" })
    expect(outcomes.find((e) => e.step === "build/fetch-in")?.outcome).toMatchObject({ status: "failure", tag: "InvalidArchive" })
    expect(existsSync(join(d.root, "outside"))).toBe(false)
    expect(existsSync(join(d.workdir, "outside"))).toBe(false)
  })
})

describe("JUnit reports", () => {
  const junit = `<testsuite tests="3" failures="1" errors="0" skipped="1"><testcase classname="a.B" name="ok"/><testcase classname="a.B" name="bad" file="src/x.ts" line="12"><failure message="boom">trace</failure></testcase><testcase classname="a.B" name="skip"><skipped/></testcase></testsuite>`

  it("failed tests become annotations with file and line, plus a summary", { timeout: 60_000 }, async () => {
    const p = await plane([shell("make", "printf '%s' \"$JUNIT\" > junit.xml"), put("junit.xml", { report: "junit" })], { env: { JUNIT: junit } })
    const d = dirs()
    const run = startRunner(p, { CF_CI_WORKDIR: d.workdir, CF_CI_SPOOL: d.spool })
    expect((await run.exit).code).toBe(0)

    expect(p.events.some((e) => e._tag === "Summary" && e.markdown === "1 passed, 1 failed, 1 skipped")).toBe(true)
    const failures = p.events.filter((e) => e._tag === "Annotation" && (e as { level?: string }).level === "failure")
    expect(failures).toHaveLength(1)
    expect(failures[0]).toMatchObject({ file: "src/x.ts", line: 12, message: expect.stringContaining("boom") })
    const ended = p.events.find((e): e is Extract<WireEvent, { _tag: "StepEnded" }> => e._tag === "StepEnded" && e.step === "build/pack")
    expect(ended?.outcome).toMatchObject({ status: "success" })
  })

  it("a broken report is a warning, never a failure", { timeout: 60_000 }, async () => {
    const p = await plane([
      shell("make", `echo 'not xml at all' > broken.xml && printf "%s" "<!ENTITY x 'boom'><testsuite><testcase name='t'/></testsuite>" > entity.xml`),
      { _tag: "ArtifactPut", id: "build/broken", name: "broken", path: literal("broken.xml"), when: literal("always"), report: "junit" },
      { _tag: "ArtifactPut", id: "build/entity", name: "entity", path: literal("entity.xml"), when: literal("always"), report: "junit" },
    ])
    const d = dirs()
    const run = startRunner(p, { CF_CI_WORKDIR: d.workdir, CF_CI_SPOOL: d.spool })
    expect((await run.exit).code).toBe(0)

    const warnings = p.events.filter((e) => e._tag === "Annotation" && (e as { level?: string }).level === "warning")
    expect(warnings.length).toBeGreaterThanOrEqual(1)
    expect(allData(p.events)).toContain("was not parsed")
    const outcomes = p.events.filter((e): e is Extract<WireEvent, { _tag: "StepEnded" }> => e._tag === "StepEnded" && (e.step === "build/broken" || e.step === "build/entity"))
    expect(outcomes.map((e) => e.outcome)).toEqual([expect.objectContaining({ status: "success" }), expect.objectContaining({ status: "success" })])
  })
})
