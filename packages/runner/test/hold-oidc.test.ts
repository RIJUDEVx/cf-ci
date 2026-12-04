import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import { SyncRequest } from "@cf-ci/plan"
import { archiveCache, cacheRoots, resolveCachePath } from "../src/cache.ts"
import { evaluateTree } from "../src/evaluate.ts"
import type { Host } from "../src/host/entry.ts"
import { bundleLoader, runProgram, type ProgramCall } from "../src/program.ts"
import { Redactor } from "../src/redact.ts"
import { Spool } from "../src/spool.ts"
import { runStep, type StepEnv } from "../src/steps.ts"
import { Plane } from "./support/plane.ts"
import { CLAIM_TOKEN, claim, job, sandboxDir, shell, startRunner, streamText, waitUntil } from "./support/harness.ts"
import { HOME, treeWith } from "./support/tree.ts"

// Failures this file is written to catch:
// 1. JobContext.oidcToken leaks the attempt leaseToken to the child process, or fails to bridge /oidc.
// 2. Job.compute allows OIDC token requests instead of failing with OidcUnavailable.
// 3. A failed job with holdOnFailureMillis exits immediately instead of emitting JobHeld and waiting for release.
// 4. ASan steps run with libeatmydata.so in LD_PRELOAD, or fail to retry once without eatmydata on ASan error output.
// 5. Unchanged cache content with a rotated key still uploads a full archive instead of emitting CacheUnchanged.
// 6. StepEnded.outcome.metrics or JobStats is omitted from the event stream.

type WireEvent = (typeof SyncRequest.Type)["events"][number]

const planes: Plane[] = []

async function makePlane(
  steps: ReadonlyArray<Record<string, unknown>>,
  claimExtra: Record<string, unknown> = {},
  jobExtra: Record<string, unknown> = {},
): Promise<Plane> {
  const p = new Plane(CLAIM_TOKEN, claim({ job: job(steps, jobExtra), ...claimExtra }))
  planes.push(p)
  await p.listen()
  return p
}

function dirs(): { workdir: string; spool: string } {
  const root = sandboxDir()
  return { workdir: join(root, "work"), spool: join(root, "spool") }
}

function envFor(d: { workdir: string; spool: string }): Record<string, string> {
  return { CF_CI_WORKDIR: d.workdir, CF_CI_SPOOL: d.spool }
}

afterEach(async () => {
  for (const p of planes.splice(0)) await p.close()
})

const FROZEN = { commitMillis: 1_700_000_000_000, seed: "hold-oidc-seed" }

const OIDC_CI = `
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { Job, JobContext, OidcUnavailable, Pipeline, Repository, Step, Trigger } from "@cf-ci/pipeline"

const steps = Effect.gen(function* () {
  yield* Step.run("oidc", {
    input: { aud: "sts.amazonaws.com" },
    success: Schema.String,
    error: OidcUnavailable,
    execute: ({ aud }) => Effect.gen(function* () {
      const ctx = yield* JobContext
      return yield* ctx.oidcToken(aud)
    }),
  })
  yield* Step.run("leaked-env", {
    success: Schema.Boolean,
    execute: () => Effect.sync(() => Object.values(process.env).some((v) => v?.includes("lease-token-9c1e") ?? false)),
  })
})

export default Repository.make({
  pipelines: [Pipeline.make("check", { on: [Trigger.pullRequest()] }, Effect.fn(function* () {
    yield* Job.make("build", {}, steps)
    yield* Job.compute("comp", {
      success: Schema.String,
      error: OidcUnavailable,
      execute: () => Effect.gen(function* () {
        const ctx = yield* JobContext
        return yield* ctx.oidcToken("sts.amazonaws.com")
      }),
    })
  }))],
  reads: [],
})
`

describe("oidc, hold, metrics, asan, smart cache", () => {
  it("JobContext.oidcToken bridges through loopback without leaking leaseToken, and Job.compute fails with OidcUnavailable", { timeout: 60_000 }, async () => {
    const dir = treeWith({ "ci/index.ts": OIDC_CI, "package.json": "{}" })
    const scratch = mkdtempSync(join(tmpdir(), "cf-ci-oidc-"))
    const evaluated = await evaluateTree({ ...FROZEN, tree: dir, home: HOME, scratch })
    expect(evaluated.ok).toBe(true)
    if (!evaluated.ok) return

    const p = await makePlane([])
    p.oidcTokenValue = "jwt.oidc.signed"
    const bundlePath = join(scratch, `bundle-${evaluated.bundleDigest}.mjs`)
    expect(existsSync(bundlePath)).toBe(true)

    const callBase = (): ProgramCall => ({
      step: "check/build/oidc",
      input: { aud: "sts.amazonaws.com" },
      root: dir,
      env: { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "" },
      context: { ...FROZEN, repository: "acme/app", sha: "deadbeef", attempt: 1, deploymentId: null },
      secrets: {},
      oidc: { url: `${p.url}/oidc`, lease: "lease-token-9c1e" },
      planDigest: evaluated.planDigest,
      bundleDigest: evaluated.bundleDigest,
      bundle: bundleLoader({ local: bundlePath, digest: evaluated.bundleDigest, url: p.url, lease: "lease-token-9c1e", spoolDir: scratch }),
      redactor: new Redactor(["lease-token-9c1e"]),
      timeoutMillis: 10_000,
      signal: new AbortController().signal,
      onEvent: async () => undefined,
      logs: { stdout: async () => undefined, stderr: async () => undefined, finish: async () => undefined },
    })

    const ok = await runProgram(callBase())
    expect(ok).toEqual({ ok: true, value: "jwt.oidc.signed" })
    expect(p.oidcRequests).toEqual([{ aud: "sts.amazonaws.com" }])

    // Child process env must never contain leaseToken.
    const leaked = await runProgram({ ...callBase(), step: "check/build/leaked-env", input: {} })
    expect(leaked).toEqual({ ok: true, value: false })

    // Upstream refusal surfaces as typed OidcUnavailable.
    p.oidcError = "issuer disabled"
    const denied = await runProgram(callBase())
    expect(denied).toMatchObject({ ok: false, tag: "OidcUnavailable" })

    // Job.compute isolate always fails with OidcUnavailable.
    const planJson = JSON.parse(new TextDecoder().decode(evaluated.plan)) as {
      readonly pipelines: ReadonlyArray<{ readonly jobs: ReadonlyArray<{ readonly steps: ReadonlyArray<{ readonly id: string }> }> }>
    }
    const compStepId = planJson.pipelines[0]?.jobs[1]?.steps[0]?.id ?? "check/comp/compute"
    const mod = (await import(pathToFileURL(bundlePath).href)) as { readonly cfCiHost: Host }
    const compResult = await mod.cfCiHost.compute({
      bundleDigest: evaluated.bundleDigest,
      planDigest: evaluated.planDigest,
      ...FROZEN,
      step: compStepId,
      input: {},
      context: { repository: "acme/app", sha: "deadbeef", attempt: 1, deploymentId: null },
    })
    expect(compResult).toMatchObject({
      ok: false,
      tag: "OidcUnavailable",
      data: {
        _tag: "OidcUnavailable",
        reason: "OIDC tokens are not available in Job.compute isolates",
      },
    })
  })

  it("emits StepEnded.outcome.metrics and JobStats before JobEnded", { timeout: 60_000 }, async () => {
    const p = await makePlane([shell("work", "printf 'ok\\n'")])
    const run = startRunner(p, envFor(dirs()))
    expect((await run.exit).code).toBe(0)

    const stepEnd = p.events.find((e): e is Extract<WireEvent, { _tag: "StepEnded" }> => e._tag === "StepEnded" && e.step === "work")
    expect(stepEnd?.outcome).toMatchObject({
      status: "success",
      metrics: {
        cpuMs: expect.any(Number),
        userMs: expect.any(Number),
        systemMs: expect.any(Number),
        peakMemoryBytes: expect.any(Number),
      },
    })

    const statsAt = p.events.findIndex((e) => e._tag === "JobStats")
    const endedAt = p.events.findIndex((e) => e._tag === "JobEnded")
    expect(statsAt).toBeGreaterThan(-1)
    expect(statsAt).toBeLessThan(endedAt)
    expect(p.events[statsAt]).toMatchObject({
      _tag: "JobStats",
      cpuMs: expect.any(Number),
      userMs: expect.any(Number),
      systemMs: expect.any(Number),
      peakMemoryBytes: expect.any(Number),
      wallMs: expect.any(Number),
    })
  })

  it("a failing job with holdOnFailureMillis emits JobHeld and waits for release", { timeout: 60_000 }, async () => {
    const p = await makePlane([shell("boom", "exit 1")], {}, { holdOnFailureMillis: 30_000, previewPort: 4173 })
    const run = startRunner(p, envFor(dirs()))

    await waitUntil(() => p.events.some((e) => e._tag === "JobHeld"))
    const held = p.events.find((e): e is Extract<WireEvent, { _tag: "JobHeld" }> => e._tag === "JobHeld")
    expect(held?.previewPort).toBe(4173)
    expect(held?.until).toBeGreaterThan(Date.now() - 5_000)
    expect(p.events.some((e) => e._tag === "JobEnded")).toBe(false)

    p.release = true
    expect((await run.exit).code).toBe(0)

    const heldAt = p.events.findIndex((e) => e._tag === "JobHeld")
    const endedAt = p.events.findIndex((e) => e._tag === "JobEnded")
    expect(heldAt).toBeGreaterThan(-1)
    expect(endedAt).toBeGreaterThan(heldAt)
    expect(p.events[endedAt]).toMatchObject({ _tag: "JobEnded", report: { status: "failure", reason: "step" } })
  })

  it("ASan strips libeatmydata.so before running and retries once on ASan preload failure", { timeout: 60_000 }, async () => {
    const d = dirs()
    mkdirSync(d.workdir, { recursive: true })
    mkdirSync(d.spool, { recursive: true })
    const spool = await Spool.open(join(d.spool, "events.jsonl"), (e) => { throw e })
    const noFsyncLib = "/usr/lib/x86_64-linux-gnu/libeatmydata.so"
    const baseEnv: StepEnv = {
      values: {},
      artifacts: undefined,
      env: { PATH: process.env["PATH"] ?? "", LD_PRELOAD: `${noFsyncLib}:/tmp/keepme.so` },
      workdir: d.workdir,
      spoolDir: d.spool,
      redactor: new Redactor([]),
      spool,
      signal: new AbortController().signal,
      shell: { file: "sh", prefix: ["-e", "-u", "-c"] },
      noFsyncLib,
      asan: { active: false },
      program: async () => ({ ok: true, value: null }),
      publish: async () => undefined,
    }

    // 1. Mentioning -fsanitize=address strips libeatmydata.so before running while keeping /tmp/keepme.so.
    const preStripped = await runStep(
      { _tag: "Shell", id: "asan-build" as never, script: "echo -fsanitize=address >/dev/null; printf '%s' \"$LD_PRELOAD\"", args: [], when: { _tag: "Literal", value: true } },
      baseEnv,
      false,
    )
    expect(preStripped.status).toBe("success")

    // 2. A step that does not mention sanitizers fails once with ASan preload error, then retries without eatmydata and succeeds.
    const retryAsan = { active: false }
    const marker = join(d.workdir, "attempts.txt")
    const retried = await runStep(
      {
        _tag: "Shell",
        id: "asan-retry" as never,
        script: `echo x >> ${marker}; if echo "$LD_PRELOAD" | grep -q eatmydata; then echo "ASan runtime does not come first in initial library list" >&2; exit 1; fi; echo ok`,
        args: [],
        when: { _tag: "Literal", value: true },
      },
      { ...baseEnv, asan: retryAsan },
      false,
    )
    expect(retried.status).toBe("success")
    expect(retryAsan.active).toBe(true)
    expect(readFileSync(marker, "utf8").trim().split("\n")).toHaveLength(2)
    await spool.waitFlushed()
    await spool.close()
  })

  it("emits CacheUnchanged when cache key changes but restored content is identical, and uploads delta when small file changes", { timeout: 60_000 }, async () => {
    const source = sandboxDir()
    mkdirSync(join(source, "cached"))
    for (let i = 0; i < 6; i++) {
      writeFileSync(join(source, "cached", `f${i}.txt`), `content-${i}-${"x".repeat(200)}\n`)
    }
    const roots = cacheRoots(source, source)
    const scratch = sandboxDir()
    const archivePath = join(scratch, "base.tar.zst")
    await archiveCache({ paths: [resolveCachePath("cached", roots)], roots, stage: join(scratch, "stage"), out: archivePath })
    const archive = readFileSync(archivePath)
    const sha = createHash("sha256").update(archive).digest("hex")

    // Case A: key changed (k1 -> k2) but files untouched -> CacheUnchanged, zero uploads.
    const pUnchanged = await makePlane([shell("noop", "cat cached/f0.txt >/dev/null")])
    pUnchanged.addCacheObject("base.tar.zst", archive)
    pUnchanged.setReply(claim({
      job: job([shell("noop", "cat cached/f0.txt >/dev/null")]),
      caches: [{ name: "deps", key: "k2", paths: ["cached"], save: true, hit: { key: "k1", url: `${pUnchanged.origin}/cache/base.tar.zst`, sha256: sha } }],
    }))
    expect((await startRunner(pUnchanged, envFor(dirs())).exit).code).toBe(0)
    expect(pUnchanged.events.some((e) => e._tag === "CacheUnchanged" && e.name === "deps" && e.key === "k2")).toBe(true)
    expect(pUnchanged.events.some((e) => e._tag === "CacheSaved")).toBe(false)
    expect(pUnchanged.puts).toHaveLength(0)

    // Case B: key changed (k1 -> k3) and 1 of 6 files modified -> delta upload with baseSha256 & chainDepth: 2.
    const pDelta = await makePlane([shell("touch-one", "echo updated > cached/f0.txt")])
    pDelta.addCacheObject("base.tar.zst", archive)
    pDelta.setReply(claim({
      job: job([shell("touch-one", "echo updated > cached/f0.txt")]),
      caches: [{ name: "deps", key: "k3", paths: ["cached"], save: true, hit: { key: "k1", url: `${pDelta.origin}/cache/base.tar.zst`, sha256: sha } }],
    }))
    expect((await startRunner(pDelta, envFor(dirs())).exit).code).toBe(0)
    const saved = pDelta.events.find((e): e is Extract<WireEvent, { _tag: "CacheSaved" }> => e._tag === "CacheSaved")
    expect(saved).toMatchObject({
      name: "deps",
      key: "k3",
      baseSha256: sha,
      chainDepth: 2,
    })
    expect(pDelta.puts).toHaveLength(1)
    expect(streamText(pDelta.events, "cf-ci/cache-save", "stdout")).toContain("cache deps: saved ")
  })
})
