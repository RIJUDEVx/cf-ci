import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { SyncRequest } from "@cf-ci/plan"
import { archiveCache, cacheRoots, resolveCachePath } from "../src/cache.ts"
import { packDisk } from "../src/disk.ts"
import { Plane } from "./support/plane.ts"
import { CLAIM_TOKEN, allData, claim, commitFiles, gitFixture, gitIn, job, literal, sandboxDir, shell, startRunner, streamText, waitUntil } from "./support/harness.ts"

type WireEvent = (typeof SyncRequest.Type)["events"][number]
const planes: Plane[] = []

async function plane(steps: ReadonlyArray<Record<string, unknown>>, claimInput: Record<string, unknown> = {}, jobExtra: Record<string, unknown> = {}): Promise<Plane> {
  const p = new Plane(CLAIM_TOKEN, claim({ job: job(steps, jobExtra), ...claimInput }))
  planes.push(p)
  await p.listen()
  return p
}

function dirs(): { workdir: string; spool: string; stats: string } {
  const root = sandboxDir()
  return { workdir: join(root, "work"), spool: join(root, "spool"), stats: join(root, "stats.json") }
}

function env(d: { workdir: string; spool: string; stats?: string }): Record<string, string> {
  return { CF_CI_WORKDIR: d.workdir, CF_CI_SPOOL: d.spool, ...(d.stats === undefined ? {} : { CF_CI_STATS_FILE: d.stats }) }
}

afterEach(async () => {
  for (const p of planes.splice(0)) await p.close()
})

describe("job", () => {
  it("redacts a secret split across chunks, in raw, base64 and URL-encoded form", { timeout: 60_000 }, async () => {
    const secret = "p@ss/w0rd+SECRET"
    const p = await plane([
      shell(
        "leak",
        `printf 'raw=p@ss/w0rd'; sleep 0.3; printf '+SECRET\\n'; printf 'b64=%s\\n' "$(printf '%s' '${secret}' | base64 | tr -d '\\n')"; printf 'url=%s\\n' 'p%40ss%2Fw0rd%2BSECRET'; printf 'caf\\xc3'; sleep 0.2; printf '\\xa9\\n'`,
      ),
    ], { redact: [secret] })

    const run = startRunner(p, env(dirs()))
    expect((await run.exit).code).toBe(0)

    const text = streamText(p.events, "leak", "stdout")
    expect(text).toBe("raw=***\nb64=***\nurl=***\ncafé\n")
    expect(allData(p.events)).not.toContain("SECRET")
  })

  it("cancel terminates the step's process group, grandchild included", { timeout: 60_000 }, async () => {
    const d = dirs()
    mkdirSync(d.workdir, { recursive: true })
    const pidFile = join(d.workdir, "grandchild.pid")
    const p = await plane([shell("sleepy", 'sleep 300 & echo $! > "$PIDFILE"; wait')], { env: { PIDFILE: pidFile } })

    const run = startRunner(p, env(d))
    await waitUntil(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "")
    const grandchild = Number(readFileSync(pidFile, "utf8").trim())
    p.cancel = true
    expect((await run.exit).code).toBe(0)

    // The grandchild is reaped by launchd after the group dies; allow that a moment.
    await waitUntil(() => !alive(grandchild), 5_000)
    expect(alive(grandchild)).toBe(false)
    const ended = p.events.find((e): e is Extract<WireEvent, { _tag: "JobEnded" }> => e._tag === "JobEnded")
    expect(ended?.report).toMatchObject({ status: "cancelled" })
  })

  it("the job deadline kills a running step; the verdict is a failure", { timeout: 60_000 }, async () => {
    const p = await plane([shell("slow", "sleep 120")], {}, { timeoutMillis: 1_500 })

    const started = Date.now()
    const run = startRunner(p, env(dirs()))
    expect((await run.exit).code).toBe(0)

    expect(Date.now() - started).toBeLessThan(15_000)
    const ended = p.events.find((e): e is Extract<WireEvent, { _tag: "JobEnded" }> => e._tag === "JobEnded")
    expect(ended?.report).toMatchObject({ status: "failure", reason: "timeout" })
    const stepEnd = p.events.find((e): e is Extract<WireEvent, { _tag: "StepEnded" }> => e._tag === "StepEnded" && e.step === "slow")
    expect(stepEnd?.outcome).toMatchObject({ status: "timeout" })
  })

  it("output past 16 MiB is cut once with a notice, and the spool stays within its memory bound", { timeout: 120_000 }, async () => {
    const d = dirs()
    const p = await plane([shell("flood", "head -c 33554432 /dev/zero | tr '\\0' 'a'")])

    const run = startRunner(p, env({ ...d, stats: d.stats }))
    expect((await run.exit).code).toBe(0)

    const text = streamText(p.events, "flood", "stdout")
    expect(Buffer.byteLength(text)).toBe(16 * 1024 * 1024)
    const notices = p.events.filter((e) => e._tag === "Annotation" && e.message.includes("truncated"))
    expect(notices).toHaveLength(1)
    const stats = JSON.parse(readFileSync(d.stats, "utf8")) as { peakPendingBytes: number }
    expect(stats.peakPendingBytes).toBeLessThanOrEqual(9 * 1024 * 1024)
  })

  it("a restored base skips its steps, and checkout reuses the repository and keeps ignored files", { timeout: 60_000 }, async () => {
    const d = dirs()
    const repo = gitFixture({ "a.txt": "old\n" })
    const newSha = commitFiles(repo.dir, { "a.txt": "new\n", "b.txt": "b\n", ".gitignore": "node_modules/\n" })
    mkdirSync(d.workdir, { recursive: true })
    gitIn(d.workdir, ["init", "--quiet"])
    gitIn(d.workdir, ["fetch", "--quiet", repo.dir, repo.sha])
    mkdirSync(join(d.workdir, "node_modules", "dep"), { recursive: true })
    writeFileSync(join(d.workdir, "node_modules", "dep", "index.js"), "dep\n")
    writeFileSync(join(d.workdir, "junk.txt"), "untracked\n")

    const baseSteps = [shell("base-marker", "touch base-ran")]
    const p = await plane([shell("user", "cat a.txt")], {}, {
      checkout: { _tag: "Commit", depth: 0 },
      base: { name: "deps", key: literal("base-key"), steps: baseSteps },
    })
    p.addGitRepo("repo", repo.dir)
    p.setReply(claim({
      job: job([shell("user", "cat a.txt")], {
        checkout: { _tag: "Commit", depth: 0 },
        base: { name: "deps", key: literal("base-key"), steps: baseSteps },
      }),
      base: { key: "base-key", restored: true, build: false },
      checkout: { url: `${p.origin}/git/repo`, sha: newSha, depth: 0 },
    }))

    const run = startRunner(p, env(d))
    expect((await run.exit).code).toBe(0)

    expect(existsSync(join(d.workdir, "base-ran"))).toBe(false)
    expect(p.events.some((e) => e._tag === "BaseReady")).toBe(false)
    expect(readFileSync(join(d.workdir, "a.txt"), "utf8")).toBe("new\n")
    expect(existsSync(join(d.workdir, "node_modules", "dep", "index.js"))).toBe(true)
    expect(existsSync(join(d.workdir, "junk.txt"))).toBe(false)
    expect(streamText(p.events, "user", "stdout")).toBe("new\n")
    expect(gitIn(d.workdir, ["rev-parse", "HEAD"]).trim()).toBe(newSha)
  })

  it("a builder reports BaseReady after its base, waits for the snapshot, and runs no job step", { timeout: 60_000 }, async () => {
    const steps = [shell("after", "echo after")]
    const baseSteps = [shell("warm", "echo warm")]
    const p = await plane(steps, {}, { base: { name: "deps", key: literal("base-key"), steps: baseSteps } })
    p.setReply(claim({
      job: job(steps, { base: { name: "deps", key: literal("base-key"), steps: baseSteps } }),
      base: { key: "base-key", restored: false, build: true },
    }))
    p.baseSaved = true

    const run = startRunner(p, env(dirs()))
    expect((await run.exit).code).toBe(0)

    const readyAt = p.events.findIndex((e) => e._tag === "BaseReady")
    expect(readyAt).toBeGreaterThan(-1)
    expect(p.events.some((e) => e._tag === "StepStarted" && e.step === "after")).toBe(false)
    expect(p.events.find((e): e is Extract<WireEvent, { _tag: "JobEnded" }> => e._tag === "JobEnded")?.report).toMatchObject({ status: "success", reason: "builder" })
    expect(streamText(p.events, "warm", "stdout")).toBe("warm\n")
  })

  it("a job that is not a builder never sends BaseReady: it runs its steps at once", { timeout: 60_000 }, async () => {
    const steps = [shell("after", "echo after")]
    const p = await plane(steps, {}, { base: { name: "deps", key: literal("base-key"), steps: [shell("warm", "echo warm")] } })
    p.setReply(claim({
      job: job(steps, { base: { name: "deps", key: literal("base-key"), steps: [shell("warm", "echo warm")] } }),
      base: { key: "base-key", restored: false, build: false },
    }))

    const run = startRunner(p, env(dirs()))
    expect((await run.exit).code).toBe(0)

    expect(p.events.some((e) => e._tag === "BaseReady")).toBe(false)
    expect(streamText(p.events, "after", "stdout")).toBe("after\n")
  })

  it.skipIf(!haveTar)("a bake builder whose disks restore publishes BaseReady", { timeout: 60_000 }, async () => {
    // A disk generation to bake: packed by the same path the runner restores.
    const source = sandboxDir()
    mkdirSync(join(source, "data"))
    writeFileSync(join(source, "data", "marker.txt"), "baked\n")
    const scratch = sandboxDir()
    const archivePath = join(scratch, "disk.tar.zst")
    const digest = await packDisk({ path: join(source, "data"), out: archivePath })
    const archive = readFileSync(archivePath)

    // The restore succeeds: the builder publishes the snapshot and ends as a builder.
    const diskDir = join(sandboxDir(), "disk")
    const good = await plane([])
    good.addCacheObject("disk.tar.zst", archive)
    good.setReply(claim({
      job: job([]),
      base: { key: "bake-key", restored: true, build: true },
      disks: [{ name: "data", path: diskDir, gen: 14, hit: { url: `${good.origin}/cache/disk.tar.zst`, sha256: digest.sha256, bytes: digest.bytes }, baked: false, save: false }],
    }))
    good.baseSaved = true

    const runGood = startRunner(good, { ...env(dirs()), ...tarEnv() })
    expect((await runGood.exit).code).toBe(0)

    expect(readFileSync(join(diskDir, "marker.txt"), "utf8")).toBe("baked\n")
    const readyAt = good.events.findIndex((e) => e._tag === "BaseReady")
    expect(readyAt).toBeGreaterThan(-1)
    expect(good.events[readyAt]).toMatchObject({ key: "bake-key" })
    expect(good.events.find((e): e is Extract<WireEvent, { _tag: "JobEnded" }> => e._tag === "JobEnded")?.report).toMatchObject({ status: "success", reason: "builder" })
  })

  it("a bake builder whose disk restore fails does not publish and fails with reason disk", { timeout: 60_000 }, async () => {
    // The restore fails (wrong digest): no snapshot is published, and the verdict names the disk.
    const badDiskDir = join(sandboxDir(), "disk")
    const bad = await plane([])
    bad.setReply(claim({
      job: job([]),
      base: { key: "bake-key", restored: true, build: true },
      disks: [{ name: "data", path: badDiskDir, gen: 14, hit: { url: `${bad.origin}/cache/nope.tar.zst`, sha256: "0".repeat(64), bytes: 10 }, baked: false, save: false }],
    }))
    bad.baseSaved = true

    const runBad = startRunner(bad, env(dirs()))
    expect((await runBad.exit).code).toBe(0)

    expect(bad.events.some((e) => e._tag === "BaseReady")).toBe(false)
    expect(bad.events.find((e): e is Extract<WireEvent, { _tag: "JobEnded" }> => e._tag === "JobEnded")?.report).toMatchObject({ status: "failure", reason: "disk" })
  })

  it("JobEnded is delivered before any cache upload", { timeout: 60_000 }, async () => {
    const p = await plane([shell("build", "mkdir -p out && echo built > out/result.txt")], {}, {})
    p.setReply(claim({
      job: job([shell("build", "mkdir -p out && echo built > out/result.txt")]),
      caches: [{ name: "out", key: "k1", paths: ["out"], save: true }],
    }))

    const run = startRunner(p, env(dirs()))
    expect((await run.exit).code).toBe(0)

    const endedAt = p.events.findIndex((e) => e._tag === "JobEnded")
    expect(endedAt).toBeGreaterThan(-1)
    expect(p.puts).toHaveLength(1)
    const put = p.puts[0]
    expect(put?.key).toBe("cache/out")
    expect(put?.storedAt).toBeGreaterThan(endedAt)
    const saved = p.events.find((e): e is Extract<WireEvent, { _tag: "CacheSaved" }> => e._tag === "CacheSaved")
    expect(saved?.sha256).toBe(put?.sha256)
    expect(put?.sha256).toBe(createHash("sha256").update(put?.body ?? Buffer.alloc(0)).digest("hex"))
  })

  it("a passing producer sends WorkspaceReady and saves caches only after the snapshot is saved", { timeout: 60_000 }, async () => {
    // The destructive case: the snapshot taken while caches are being packed, so a later job sees a half-packed cache.
    const steps = [shell("build", "mkdir -p out && echo built > out/result.txt")]
    const p = await plane(steps)
    p.setReply(claim({
      job: job(steps),
      workspace: true,
      caches: [{ name: "out", key: "k1", paths: ["out"], save: true }],
    }))

    p.failPuts = true
    const run = startRunner(p, env(dirs()))
    await waitUntil(() => p.events.some((e) => e._tag === "WorkspaceReady"))
    expect(p.events.some((e) => e._tag === "CacheSaved")).toBe(false)
    expect(p.puts).toHaveLength(0)
    p.failPuts = false
    p.workspaceSaved = true
    expect((await run.exit).code).toBe(0)

    const endedAt = p.events.findIndex((e) => e._tag === "JobEnded")
    const readyAt = p.events.findIndex((e) => e._tag === "WorkspaceReady")
    expect(readyAt).toBeGreaterThan(endedAt)
    expect(p.events.find((e): e is Extract<WireEvent, { _tag: "CacheSaved" }> => e._tag === "CacheSaved")).toBeDefined()
    expect(p.puts).toHaveLength(1)
    expect(p.puts[0]?.storedAt).toBeGreaterThan(readyAt)
  })

  it.skipIf(!haveTar)("a passing producer under the limit archives the workspace instead of snapshotting", { timeout: 60_000 }, async () => {
    // The destructive case: a snapshot path while the consumer waits for an archive, or an archive the
    // consumer never restores. The archive goes up as kind "workspace" with a WorkspaceArchived event.
    const d = dirs()
    const steps = [shell("build", "mkdir -p out && echo built > out/result.txt")]
    const p = await plane(steps)
    p.setReply(claim({ job: job(steps), workspace: true }))

    const run = startRunner(p, { ...env(d), ...tarEnv() })
    expect((await run.exit).code).toBe(0)

    // No workspaceSaved is ever answered: taking the snapshot path would wait 10 minutes and time this test out.
    expect(p.puts.filter((put) => put.key === "workspace/workspace")).toHaveLength(1)
    const put = p.puts.find((put) => put.key === "workspace/workspace")
    expect(p.events.find((e): e is Extract<WireEvent, { _tag: "WorkspaceArchived" }> => e._tag === "WorkspaceArchived")).toMatchObject({
      sha256: put?.sha256,
      bytes: put?.bytes,
    })
    expect(put?.sha256).toBe(createHash("sha256").update(put?.body ?? Buffer.alloc(0)).digest("hex"))
    expect(p.events.some((e) => e._tag === "WorkspaceReady")).toBe(false)
    const lines = streamText(p.events, "cf-ci/cache-save", "stdout").split("\n").filter((line) => line !== "")
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/^workspace: archived (\d+(?:\.\d+)?) (B|KiB|MiB|GiB) in (\d+\.\d+) s \(pack (\d+\.\d+) s, upload (\d+\.\d+) s\)$/)
  })

  it("a consumer whose archive digest is wrong fails before its steps run", { timeout: 60_000 }, async () => {
    // The destructive case: the steps running on an empty workspace and passing, so the job looks green with no files.
    // The bytes at the URL do not matter: the digest check fails before anything is unpacked, so no tar is needed.
    const steps = [shell("user", "echo should-not-run")]
    const p = await plane(steps)
    const garbage = Buffer.from("not a workspace archive")
    p.addCacheObject("ws.tar.zst", garbage)
    p.setReply(claim({
      job: job(steps),
      fromArchive: { url: `${p.origin}/cache/ws.tar.zst`, sha256: "0".repeat(64), bytes: garbage.length },
    }))

    const run = startRunner(p, env(dirs()))
    expect((await run.exit).code).toBe(0)

    expect(p.events.find((e) => e._tag === "StepEnded" && e.step === "cf-ci/checkout")).toMatchObject({ outcome: { status: "failure" } })
    expect(p.events.find((e): e is Extract<WireEvent, { _tag: "JobEnded" }> => e._tag === "JobEnded")?.report).toMatchObject({ status: "failure" })
    expect(p.events.find((e) => e._tag === "StepEnded" && e.step === "user")).toMatchObject({ outcome: { status: "skipped" } })
    expect(streamText(p.events, "user", "stdout")).toBe("")
  })

  it("a failing producer sends no WorkspaceReady: its disk is never handed to the next job", { timeout: 60_000 }, async () => {
    const steps = [shell("boom", "exit 1")]
    const p = await plane(steps)
    p.setReply(claim({ job: job(steps), workspace: true }))

    const run = startRunner(p, env(dirs()))
    expect((await run.exit).code).toBe(0)

    expect(p.events.find((e): e is Extract<WireEvent, { _tag: "JobEnded" }> => e._tag === "JobEnded")?.report).toMatchObject({ status: "failure" })
    expect(p.events.some((e) => e._tag === "WorkspaceReady")).toBe(false)
    expect(p.puts).toHaveLength(0)
  })

  it("every hit unchanged saves nothing: the cache-save phase never appears", { timeout: 60_000 }, async () => {
    const d = dirs()
    const source = sandboxDir()
    mkdirSync(join(source, "cached"))
    writeFileSync(join(source, "cached", "marker.txt"), "from cache\n")
    const roots = cacheRoots(source, source)
    const scratch = sandboxDir()
    const archivePath = join(scratch, "same.tar.zst")
    await archiveCache({ paths: [resolveCachePath("cached", roots)], roots, stage: join(scratch, "stage"), out: archivePath })
    const archive = readFileSync(archivePath)
    const sha = createHash("sha256").update(archive).digest("hex")
    const p = await plane([shell("read", "cat cached/marker.txt")])
    p.addCacheObject("same.tar.zst", archive)
    p.setReply(claim({
      job: job([shell("read", "cat cached/marker.txt")]),
      caches: [{ name: "same", key: "k1", paths: ["cached"], save: true, hit: { key: "k1", url: `${p.origin}/cache/same.tar.zst`, sha256: sha } }],
    }))

    const run = startRunner(p, env(d))
    expect((await run.exit).code).toBe(0)

    expect(streamText(p.events, "read", "stdout")).toBe("from cache\n")
    expect(p.events.some((e) => e._tag === "JobEnded")).toBe(true)
    expect(allData(p.events)).not.toContain("cache-save")
    expect(p.events.some((e) => e._tag === "CacheSaved")).toBe(false)
    expect(p.puts).toHaveLength(0)
  })

  it("a cache hit is downloaded, verified and extracted; a wrong digest is a miss", { timeout: 60_000 }, async () => {
    const d = dirs()
    const source = sandboxDir()
    mkdirSync(join(source, "cached"))
    writeFileSync(join(source, "cached", "marker.txt"), "from cache\n")
    // The archive is made by the save path itself, so this test follows the archive layout, whatever it is.
    const roots = cacheRoots(source, source)
    const scratch = sandboxDir()
    const archivePath = join(scratch, "good.tar.zst")
    const made = await archiveCache({ paths: [resolveCachePath("cached", roots)], roots, stage: join(scratch, "stage"), out: archivePath })
    expect(made).toBeDefined()
    const archive = readFileSync(archivePath)
    const p = await plane([shell("read", "cat cached/marker.txt; test ! -e wrong/marker.txt && echo no-wrong")])
    p.addCacheObject("good.tar.zst", archive)
    p.addCacheObject("bad.tar.zst", archive)
    const sha = createHash("sha256").update(archive).digest("hex")
    p.setReply(claim({
      job: job([shell("read", "cat cached/marker.txt; test ! -e wrong/marker.txt && echo no-wrong")]),
      caches: [
        { name: "good", key: "g", paths: ["cached"], hit: { key: "g", url: `${p.origin}/cache/good.tar.zst`, sha256: sha }, save: false },
        { name: "wrong", key: "w", paths: ["wrong"], hit: { key: "w", url: `${p.origin}/cache/bad.tar.zst`, sha256: "0".repeat(64) }, save: false },
      ],
    }))

    const run = startRunner(p, env(d))
    expect((await run.exit).code).toBe(0)

    expect(streamText(p.events, "read", "stdout")).toBe("from cache\nno-wrong\n")
    expect(p.events.some((e) => e._tag === "Annotation" && e.message.includes("cache wrong: miss"))).toBe(true)
  })

  it("a hit reports what it cost and a miss reports only a miss", { timeout: 60_000 }, async () => {
    const d = dirs()
    const source = sandboxDir()
    mkdirSync(join(source, "cached"))
    writeFileSync(join(source, "cached", "marker.txt"), "from cache\n")
    const roots = cacheRoots(source, source)
    const scratch = sandboxDir()
    const archivePath = join(scratch, "good.tar.zst")
    await archiveCache({ paths: [resolveCachePath("cached", roots)], roots, stage: join(scratch, "stage"), out: archivePath })
    const archive = readFileSync(archivePath)
    const sha = createHash("sha256").update(archive).digest("hex")
    const p = await plane([shell("read", "cat cached/marker.txt")])
    p.addCacheObject("good.tar.zst", archive)
    p.setReply(claim({
      job: job([shell("read", "cat cached/marker.txt")]),
      caches: [
        { name: "good", key: "g", paths: ["cached"], hit: { key: "g", url: `${p.origin}/cache/good.tar.zst`, sha256: sha }, save: false },
        { name: "absent", key: "a", paths: ["absent"], save: false },
      ],
    }))

    const run = startRunner(p, env(d))
    expect((await run.exit).code).toBe(0)

    expect(streamText(p.events, "read", "stdout")).toBe("from cache\n")
    // The cost lines are log output of the restore phase, not warnings.
    const lines = streamText(p.events, "cf-ci/cache-restore", "stdout").split("\n").filter((line) => line !== "")
    expect(lines).toContain("cache absent: miss")
    const hit = lines.find((line) => line.startsWith("cache good: restored "))
    expect(hit).toBeDefined()
    const match = /^cache good: restored (\d+(?:\.\d+)?) (B|KiB|MiB|GiB) in (\d+\.\d+) s \(download (\d+\.\d+) s, unpack (\d+\.\d+) s\)(?:\. a cache pays for itself only when making these files again takes longer)?$/.exec(hit ?? "")
    expect(match).not.toBeNull()
    // Plausible numbers: the size names this archive, and the total is download + unpack.
    const scale = { B: 1, KiB: 2 ** 10, MiB: 2 ** 20, GiB: 2 ** 30 }[match?.[2] ?? "B"] ?? 1
    expect(Math.abs(Number(match?.[1]) * scale - archive.length) / Math.max(1, archive.length)).toBeLessThan(0.1)
    expect(Math.abs(Number(match?.[3]) - (Number(match?.[4]) + Number(match?.[5])))).toBeLessThan(0.15)
    for (const line of lines) {
      expect(line).not.toContain("http")
      expect(line).not.toContain(CLAIM_TOKEN)
      expect(line).not.toContain("lease-token-9c1e")
    }
    expect(p.events.some((e) => e._tag === "Annotation" && e.message.includes("cache "))).toBe(false)
  })

  it("a cache whose download ends short is a miss: the job runs, and nothing from the short download is extracted", { timeout: 60_000 }, async () => {
    const d = dirs()
    const source = sandboxDir()
    mkdirSync(join(source, "cached"))
    writeFileSync(join(source, "cached", "marker.txt"), "from cache\n")
    const roots = cacheRoots(source, source)
    const scratch = sandboxDir()
    const archivePath = join(scratch, "whole.tar.zst")
    await archiveCache({ paths: [resolveCachePath("cached", roots)], roots, stage: join(scratch, "stage"), out: archivePath })
    const archive = readFileSync(archivePath)
    const sha = createHash("sha256").update(archive).digest("hex")
    const script = "test ! -e cached/marker.txt && echo no-cache"
    const p = await plane([shell("read", script)])
    p.addTruncatedCacheObject("short.tar.zst", archive)
    p.setReply(claim({
      job: job([shell("read", script)]),
      caches: [{ name: "short", key: "s", paths: ["cached"], hit: { key: "s", url: `${p.origin}/cache/short.tar.zst`, sha256: sha }, save: false }],
    }))

    const run = startRunner(p, env(d))
    expect((await run.exit).code).toBe(0)

    expect(streamText(p.events, "read", "stdout")).toBe("no-cache\n")
    expect(p.events.some((e) => e._tag === "Annotation" && e.message.includes("cache short: miss"))).toBe(true)
  })

  it("when defaults to skip after a failure; an explicit value wins; Exec and Summary resolve values", { timeout: 60_000 }, async () => {
    const p = await plane(
      [
        { _tag: "Exec", id: "fails", argv: [literal("sh"), literal("-c"), literal("exit 3")], when: literal(true) },
        { _tag: "Exec", id: "after", argv: [literal("echo"), { _tag: "Event", field: "word" }], when: { _tag: "Event", field: "ready" } },
        { _tag: "Exec", id: "forced", argv: [literal("echo"), literal("forced")], when: literal("always") },
        { _tag: "Exec", id: "unconditional", argv: [literal("echo"), literal("must not run")], when: literal(true) },
        { _tag: "Exec", id: "onfailure", argv: [literal("echo"), literal("cleanup")], when: { _tag: "Event", field: "failed" } },
        { _tag: "Summary", id: "sum", markdown: { _tag: "Event", field: "md" }, when: literal("always") },
      ],
      { values: { "sum#markdown": "# summary" } },
    )

    const run = startRunner(p, env(dirs()))
    expect((await run.exit).code).toBe(0)

    const ended = (step: string): unknown => p.events.find((e) => e._tag === "StepEnded" && e.step === step)
    expect(ended("fails")).toMatchObject({ outcome: { status: "failure", exitCode: 3 } })
    expect(ended("after")).toMatchObject({ outcome: { status: "skipped" } })
    expect(streamText(p.events, "forced", "stdout")).toBe("forced\n")
    expect(ended("unconditional")).toMatchObject({ outcome: { status: "skipped" } })
    expect(streamText(p.events, "onfailure", "stdout")).toBe("cleanup\n")
    expect(p.events.some((e) => e._tag === "Summary" && e.markdown === "# summary")).toBe(true)
  })

  it("a disk whose restore fails still runs its steps, and a failing job never uploads a disk", { timeout: 60_000 }, async () => {
    // The restore fails (nothing at the URL, wrong digest): the folder starts empty, the steps still run, and the verdict is a success.
    const diskDir = join(sandboxDir(), "disk")
    const probe = 'test -d "$DISK" && test -z "$(ls -A "$DISK")" && echo ran'
    const passing = await plane([shell("probe", probe)])
    passing.setReply(claim({
      job: job([shell("probe", probe)]),
      env: { DISK: diskDir },
      disks: [{ name: "data", path: diskDir, gen: 3, hit: { url: `${passing.origin}/cache/nope.tar.zst`, sha256: "0".repeat(64), bytes: 10 }, baked: false, save: false }],
    }))

    const runPassing = startRunner(passing, env(dirs()))
    expect((await runPassing.exit).code).toBe(0)

    expect(streamText(passing.events, "probe", "stdout")).toBe("ran\n")
    expect(passing.events.find((e): e is Extract<WireEvent, { _tag: "JobEnded" }> => e._tag === "JobEnded")?.report).toMatchObject({ status: "success" })
    expect(passing.events.some((e) => e._tag === "Annotation" && e.message.startsWith("disk data: empty:"))).toBe(true)
    expect(passing.puts).toHaveLength(0)

    // A failing job saves nothing: no disk upload and no DiskSaved, even though the disk changed.
    const failingDisk = join(sandboxDir(), "disk")
    mkdirSync(failingDisk, { recursive: true })
    const boom = 'echo changed > "$DISK/marker.txt"; exit 1'
    const failing = await plane([shell("boom", boom)])
    failing.setReply(claim({
      job: job([shell("boom", boom)]),
      env: { DISK: failingDisk },
      disks: [{ name: "data", path: failingDisk, gen: 1, baked: false, save: true }],
    }))

    const runFailing = startRunner(failing, env(dirs()))
    expect((await runFailing.exit).code).toBe(0)

    expect(failing.events.find((e): e is Extract<WireEvent, { _tag: "JobEnded" }> => e._tag === "JobEnded")?.report).toMatchObject({ status: "failure" })
    expect(failing.puts).toHaveLength(0)
    expect(failing.events.some((e) => e._tag === "DiskSaved")).toBe(false)
  })

  it("a failed cache upload is a warning: the verdict is delivered and the runner still exits 0", { timeout: 60_000 }, async () => {
    const p = await plane([shell("build", "mkdir -p out && echo built > out/result.txt")], {
      caches: [{ name: "out", key: "k1", paths: ["out"], save: true }],
    })
    p.failPuts = true

    const run = startRunner(p, env(dirs()))
    expect((await run.exit).code).toBe(0)

    expect(p.events.some((e) => e._tag === "JobEnded")).toBe(true)
    expect(p.events.some((e) => e._tag === "Annotation" && e.message.includes("cache out not saved"))).toBe(true)
    expect(p.puts).toHaveLength(0)
  })

  it("the claim token and lease token are absent from step environments; Turbo's token is passed and redacted", { timeout: 60_000 }, async () => {
    const p = await plane([shell("dump", "env | sort; printf 'turbo=%s\\n' \"$TURBO_TOKEN\"")], {
      env: { APP_SECRET: "app-secret-value-42" },
      redact: ["app-secret-value-42"],
      turbo: { api: "https://turbo.example", token: "turbo-token-abc", team: "team_x", readOnly: true },
    })

    const run = startRunner(p, env(dirs()))
    expect((await run.exit).code).toBe(0)

    const text = streamText(p.events, "dump", "stdout")
    expect(text).toContain("CI=true\n")
    expect(text).toContain("TERM=dumb\n")
    expect(text).toContain("TURBO_TEAM=team_x\n")
    expect(text).toContain("TURBO_REMOTE_CACHE_READ_ONLY=1\n")
    expect(text).not.toContain(CLAIM_TOKEN)
    expect(text).not.toContain("lease-token-9c1e")
    expect(text).not.toContain("CF_CI_CLAIM_TOKEN")
    expect(text).toContain("turbo=***")
    expect(allData(p.events)).not.toContain("turbo-token-abc")
    expect(allData(p.events)).not.toContain("app-secret-value-42")
  })

  it("parallel steps run at once: two sleep 1 steps finish in well under 2 s", { timeout: 60_000 }, async () => {
    const p = await plane([
      shell("a", "sleep 1", { group: 1 }),
      shell("b", "sleep 1", { group: 1 }),
    ])

    const run = startRunner(p, env(dirs()))
    expect((await run.exit).code).toBe(0)

    const ended = (step: string): unknown => p.events.find((e) => e._tag === "StepEnded" && e.step === step)
    expect(ended("a")).toMatchObject({ outcome: { status: "success" } })
    expect(ended("b")).toMatchObject({ outcome: { status: "success" } })
    expect(p.events.find((e): e is Extract<WireEvent, { _tag: "JobEnded" }> => e._tag === "JobEnded")?.report).toMatchObject({ status: "success" })

    const at = (tag: "StepStarted" | "StepEnded", step: string): number => {
      const event = p.events.find((e) => e._tag === tag && e.step === step)
      if (event === undefined || !("at" in event)) throw new Error(`missing ${tag} for ${step}`)
      return event.at
    }
    // The two ran overlapping, and the group's own span is one sleep, not two.
    expect(at("StepStarted", "b")).toBeLessThan(at("StepEnded", "a"))
    expect(at("StepStarted", "a")).toBeLessThan(at("StepEnded", "b"))
    expect(Math.max(at("StepEnded", "a"), at("StepEnded", "b")) - Math.min(at("StepStarted", "a"), at("StepStarted", "b"))).toBeLessThan(1800)
  })

  it("a job with junit sends TestTimes before JobEnded with the file's time", { timeout: 60_000 }, async () => {
    // The destructive case: timings silently lost, so the next run shards blind.
    const xml = `<testsuite name="t/a.test.ts" tests="2" failures="1"><testcase classname="s" name="passes" time="1.5"/><testcase classname="s" name="fails" time="0.25"><failure message="boom"/></testcase></testsuite>`
    const steps = [shell("test", `mkdir -p reports && printf '%s' '${xml}' > reports/junit.xml`)]
    const p = await plane(steps)
    p.setReply(claim({ job: job(steps, { junit: ["reports/**/*.xml"] }) }))

    const run = startRunner(p, env(dirs()))
    expect((await run.exit).code).toBe(0)

    const timesAt = p.events.findIndex((e) => e._tag === "TestTimes")
    const endedAt = p.events.findIndex((e) => e._tag === "JobEnded")
    expect(timesAt).toBeGreaterThan(-1)
    expect(timesAt).toBeLessThan(endedAt)
    expect(p.events[timesAt]).toMatchObject({
      suite: "build",
      files: { "t/a.test.ts": 1750 },
      cases: [
        { id: "t/a.test.ts::passes", file: "t/a.test.ts", status: "passed", ms: 1500 },
        { id: "t/a.test.ts::fails", file: "t/a.test.ts", status: "failed", ms: 250 },
      ],
    })
  })

  it("a failing job with junit still sends TestTimes before JobEnded", { timeout: 60_000 }, async () => {
    const xml = `<testsuite name="t/a.test.ts" tests="1"><testcase classname="s" name="only" time="2"/></testsuite>`
    const steps = [shell("test", `mkdir -p reports && printf '%s' '${xml}' > reports/junit.xml && exit 1`)]
    const p = await plane(steps)
    p.setReply(claim({ job: job(steps, { junit: ["reports/**/*.xml"] }) }))

    const run = startRunner(p, env(dirs()))
    expect((await run.exit).code).toBe(0)

    expect(p.events.find((e): e is Extract<WireEvent, { _tag: "JobEnded" }> => e._tag === "JobEnded")?.report).toMatchObject({ status: "failure" })
    const timesAt = p.events.findIndex((e) => e._tag === "TestTimes")
    const endedAt = p.events.findIndex((e) => e._tag === "JobEnded")
    expect(timesAt).toBeGreaterThan(-1)
    expect(timesAt).toBeLessThan(endedAt)
    expect(p.events[timesAt]).toMatchObject({
      suite: "build",
      files: { "t/a.test.ts": 2000 },
      cases: [{ id: "t/a.test.ts::only", status: "passed", ms: 2000 }],
    })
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

/** GNU tar, the only tar a disk is packed and restored with: `tar` on Linux, `gtar` on macOS for whoever installed it. */
function gnuTar(): string | undefined {
  for (const bin of ["tar", "gtar"]) {
    try {
      if (execFileSync(bin, ["--version"], { encoding: "utf8" }).includes("GNU tar")) return bin
    } catch {
      // Not installed.
    }
  }
  return undefined
}

const TAR = gnuTar()
if (TAR !== undefined && TAR !== "tar") process.env["CF_CI_TAR"] = TAR
const haveTar = TAR !== undefined
/** Extra runner env so the runner child finds GNU tar when it is not `tar` (macOS with `gtar`). */
const tarEnv = (): Record<string, string> => (TAR !== undefined && TAR !== "tar" ? { CF_CI_TAR: TAR } : {})
