import { join } from "node:path"
import type { Json } from "effect/Schema"
import type { ClaimReply, NodeId } from "@cf-ci/plan"
import { downloadVerified, putFile } from "./archive.ts"
import { archiveCache, cacheRoots, resolveCachePath, restoreCache, type CachePath, type Roots } from "./cache.ts"
import { checkout } from "./checkout.ts"
import type { Config } from "./config.ts"
import { PHASE, nodeId } from "./ids.ts"
import { LogStream, notice } from "./logstream.ts"
import { bundleLoader, runProgram, type ProgramContext, type ProgramOutcome } from "./program.ts"
import type { Redactor } from "./redact.ts"
import { runStep, type ShellCommand, type StepEnv, type StepOutcome, type StepStatus } from "./steps.ts"
import type { Spool } from "./spool.ts"
import type { Syncer } from "./sync.ts"

/** How long a finished base waits for the control plane to snapshot it. After this the job continues without one. */
export const BASE_SAVED_WAIT_MILLIS = 120_000

export type JobClaim = ClaimReply

export interface JobRun {
  readonly claim: JobClaim
  readonly config: Config
  readonly spool: Spool
  readonly syncer: Syncer
  readonly redactor: Redactor
  /** Aborted with a reason: "cancelled", "timeout", or "halted" (a fatal phase failed). */
  readonly abort: AbortController
  readonly spoolDir: string
  readonly shell: ShellCommand
}

export interface Verdict {
  readonly status: "success" | "failure" | "cancelled"
  readonly reason: string
}

/**
 * Runs one job: cache downloads and checkout, base, job steps, then JobEnded, then cache saves.
 * Saves come after the verdict, so a slow upload never delays the verdict.
 */
export async function runJob(run: JobRun): Promise<Verdict> {
  const { claim, spool, syncer, spoolDir, abort } = run
  const signal = abort.signal
  const job = claim.job
  const env = stepEnvironment(claim, process.env)
  const bundle = bundleLoader({
    local: run.config.bundle,
    digest: claim.bundle,
    url: run.config.url,
    lease: syncer.leaseToken,
    spoolDir,
  })
  const program = (step: NodeId, input: Readonly<Record<string, Json>>): Promise<ProgramOutcome> => {
    if (claim.commitMillis === undefined || claim.seed === undefined) {
      return Promise.resolve({ ok: false, tag: "ProgramUnavailable", message: "the claim carries no commitMillis and seed, so Program steps cannot be re-evaluated" })
    }
    const context: ProgramContext = {
      commitMillis: claim.commitMillis,
      seed: claim.seed,
      repository: claim.repository ?? "",
      sha: claim.checkout?.sha ?? "",
      attempt: claim.attempt ?? 1,
      deploymentId: claim.deploymentId ?? null,
    }
    const stdout = new LogStream(step, "stdout", run.redactor, spool)
    const stderr = new LogStream(step, "stderr", run.redactor, spool)
    return runProgram({
      step,
      input,
      root: run.config.workdir,
      env,
      context,
      secrets: claim.env,
      planDigest: claim.plan,
      bundleDigest: claim.bundle,
      bundle,
      redactor: run.redactor,
      timeoutMillis: job.timeoutMillis,
      signal,
      onEvent: (event) => spool.append(event),
      logs: {
        stdout: (chunk) => stdout.write(chunk),
        stderr: (chunk) => stderr.write(chunk),
        finish: async () => {
          await stdout.end()
          await stderr.end()
        },
      },
    })
  }
  const stepEnv: StepEnv = {
    values: claim.values,
    env,
    workdir: run.config.workdir,
    spoolDir,
    redactor: run.redactor,
    spool,
    signal,
    shell: run.shell,
    program,
    publish: (kind, name, file, digest) => syncer.upload(kind, name, digest.sha256, digest.bytes, (url) => putFile(url, file, digest)),
  }
  let stepFailed = false

  // Cache downloads start now and run beside the checkout. Extraction waits for the checkout, because
  // `git clean` would delete untracked files a cache restored before it.
  await spool.append({ _tag: "StepStarted", step: nodeId(PHASE.cacheRestore), at: Date.now() })
  const downloads = claim.caches.map((cache, index) =>
    cache.hit === undefined ? Promise.resolve(undefined) : downloadCache(cache.name, cache.hit.url, join(spoolDir, `restore-${index}.tar.zst`), cache.hit.sha256, spool),
  )

  if (claim.checkout !== undefined) {
    const started = Date.now()
    await spool.append({ _tag: "StepStarted", step: nodeId(PHASE.checkout), at: started })
    let status: StepStatus = "success"
    try {
      await checkout({
        workdir: run.config.workdir,
        url: claim.checkout.url,
        sha: claim.checkout.sha,
        depth: claim.checkout.depth,
        lease: syncer.leaseToken,
        redactor: run.redactor,
        spool,
        signal,
      })
    } catch (error) {
      status = "failure"
      await spool.append(notice(`checkout failed: ${run.redactor.text(messageOf(error))}`))
    }
    await spool.append({ _tag: "StepEnded", step: nodeId(PHASE.checkout), at: Date.now(), outcome: { status } })
    if (status !== "success") abort.abort("halted")
  }

  const restored = await Promise.all(downloads)
  if (!signal.aborted) {
    const roots = cacheRoots(run.config.workdir)
    for (const [index, cache] of claim.caches.entries()) {
      const file = restored[index]
      if (file === undefined) continue
      try {
        await restoreCache({ file, roots, declared: resolvePaths(cache.paths, roots) })
      } catch (error) {
        await spool.append(notice(`cache ${cache.name} could not be restored: ${messageOf(error)}`))
      }
    }
  }
  await spool.append({ _tag: "StepEnded", step: nodeId(PHASE.cacheRestore), at: Date.now(), outcome: { status: "success" } })

  let baseFailed = false
  if (claim.base !== undefined && job.base !== undefined && !signal.aborted) {
    await spool.append({ _tag: "StepStarted", step: nodeId(PHASE.base), at: Date.now() })
    if (claim.base.restored) {
      await spool.append({ _tag: "StepEnded", step: nodeId(PHASE.base), at: Date.now(), outcome: { status: "skipped", message: "base restored from a snapshot" } })
    } else {
      for (const step of job.base.steps) {
        const outcome = await runStep(step, stepEnv, baseFailed)
        if (isFailure(outcome)) baseFailed = true
        if (signal.aborted) break
      }
      // Only a builder publishes the snapshot and waits for it. A normal job starts its steps at once.
      if (!baseFailed && !signal.aborted && claim.base.build) {
        await spool.append({ _tag: "BaseReady", key: claim.base.key })
        await syncer.waitBaseSaved(BASE_SAVED_WAIT_MILLIS)
      }
      await spool.append({ _tag: "StepEnded", step: nodeId(PHASE.base), at: Date.now(), outcome: { status: baseFailed ? "failure" : "success" } })
      if (baseFailed) abort.abort("halted")
    }
  }

  // A builder exists only to make the snapshot: it ends here, with the base's verdict, and runs no job step.
  if (claim.base?.build === true) {
    const verdict: Verdict = signal.aborted
      ? decide(signal, false, false)
      : baseFailed
        ? { status: "failure", reason: "base" }
        : { status: "success", reason: "builder" }
    await spool.append({ _tag: "JobEnded", report: { status: verdict.status, reason: verdict.reason } })
    return verdict
  }

  for (const step of job.steps) {
    const outcome = await runStep(step, stepEnv, stepFailed)
    if (isFailure(outcome)) stepFailed = true
  }

  const verdict = decide(signal, stepFailed, job.continueOnError)
  const report: Json = { status: verdict.status, reason: verdict.reason }
  await spool.append({ _tag: "JobEnded", report })

  if (verdict.status === "success") await saveCaches(run)
  return verdict
}

function decide(signal: AbortSignal, stepFailed: boolean, continueOnError: boolean): Verdict {
  if (signal.aborted) {
    const reason = typeof signal.reason === "string" ? signal.reason : "aborted"
    return { status: reason === "cancelled" ? "cancelled" : "failure", reason }
  }
  if (stepFailed && !continueOnError) return { status: "failure", reason: "step" }
  return { status: "success", reason: "" }
}

function isFailure(outcome: StepOutcome): boolean {
  return outcome.status === "failure" || outcome.status === "timeout" || outcome.status === "cancelled"
}

/**
 * The step environment: the allowlist (PATH, HOME, LANG, TERM=dumb, CI=true), then the claim's env, then
 * Turbo's settings. Neither the claim token nor the lease token is ever copied in.
 */
export function stepEnvironment(claim: ClaimReply, source: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = { TERM: "dumb", CI: "true" }
  for (const name of ["PATH", "HOME", "LANG"]) {
    const value = source[name]
    if (value !== undefined) env[name] = value
  }
  Object.assign(env, claim.env)
  if (claim.turbo !== undefined) {
    env["TURBO_API"] = claim.turbo.api
    env["TURBO_TOKEN"] = claim.turbo.token
    env["TURBO_TEAM"] = claim.turbo.team
    env["TURBO_REMOTE_CACHE_READ_ONLY"] = claim.turbo.readOnly ? "1" : "0"
  }
  return env
}

async function downloadCache(name: string, url: string, dest: string, sha256: string, spool: Spool): Promise<string | undefined> {
  try {
    await downloadVerified(url, dest, sha256)
    return dest
  } catch (error) {
    await spool.append(notice(`cache ${name} is a miss: ${messageOf(error)}`))
    return undefined
  }
}

/** Uploads each cache the claim asks to save. A save that fails is a warning: the verdict is already final. */
async function saveCaches(run: JobRun): Promise<void> {
  const { claim, spool, spoolDir, syncer, config } = run
  const saves = claim.caches.filter((cache) => cache.save && !(cache.hit !== undefined && cache.hit.key === cache.key))
  if (saves.length === 0) return
  await spool.append({ _tag: "StepStarted", step: nodeId(PHASE.cacheSave), at: Date.now() })
  const roots = cacheRoots(config.workdir)
  for (const [index, cache] of claim.caches.entries()) {
    if (!saves.includes(cache)) continue
    try {
      const out = join(spoolDir, `save-${index}.tar.zst`)
      const digest = await archiveCache({ paths: resolvePaths(cache.paths, roots), roots, stage: join(spoolDir, `save-${index}-stage`), out })
      if (digest === undefined) {
        await spool.append(notice(`cache ${cache.name} not saved: none of its paths exist`))
        continue
      }
      await syncer.upload("cache", cache.name, digest.sha256, digest.bytes, (url) => putFile(url, out, digest))
      await spool.append({ _tag: "CacheSaved", name: cache.name, key: cache.key, sha256: digest.sha256, bytes: digest.bytes })
    } catch (error) {
      await spool.append(notice(`cache ${cache.name} not saved: ${messageOf(error)}`))
    }
  }
  await spool.append({ _tag: "StepEnded", step: nodeId(PHASE.cacheSave), at: Date.now(), outcome: { status: "success" } })
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** A cache's declared paths, resolved. Throws for a path that climbs out of its root. */
function resolvePaths(paths: ReadonlyArray<string>, roots: Roots): CachePath[] {
  return paths.map((path) => resolveCachePath(path, roots))
}
