import { randomUUID } from "node:crypto"
import { existsSync, type Dirent, type Stats } from "node:fs"
import { cp, lstat, mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { Json } from "effect/Schema"
import type { ClaimReply, NodeId } from "@cf-ci/plan"
import { availableMemoryBytes, createArchiveToMemoryOrFile, downloadOrdered, putFile, putSource } from "./archive.ts"
import {
  archiveCacheSmart,
  cacheRoots,
  resolveCachePath,
  restoreCacheLayers,
  type CacheLayer,
  type CachePath,
  type CacheTreeSnapshot,
  type LayerDownloader,
  type Root,
  type Roots,
} from "./cache.ts"
import { diskChanged, packDisk, restoreDisk } from "./disk.ts"
import { checkout } from "./checkout.ts"
import type { Config } from "./config.ts"
import { startDocker, type StartedDocker } from "./docker.ts"
import { PHASE, nodeId } from "./ids.ts"
import { LogStream, notice } from "./logstream.ts"
import { diffResourceSnapshot, readResourceSnapshot, type ResourceSnapshot } from "./metrics.ts"
import { ensureJobImage, prepareOciRootfs, wrapCommandInOciRootfs, type PreparedOciRootfs } from "./oci-job.ts"
import { ensureServiceImages, type ServiceImage } from "./oci/index.ts"
import { readJUnit } from "./junit.ts"
import { SERVICES_PHASE, startServices, type StartedServices } from "./services.ts"
import { bundleLoader, runProgram, startOidcBridge, type OidcBridge, type ProgramContext, type ProgramOutcome } from "./program.ts"
import type { Redactor } from "./redact.ts"
import { runStep, type PlanStepT, type ShellCommand, type StepCommand, type StepEnv, type StepOutcome, type StepStatus } from "./steps.ts"
import type { Spool } from "./spool.ts"
import type { Syncer } from "./sync.ts"
import { flushDisk, noFsyncLibrary } from "./fastdisk.ts"
import { gatewayTrust } from "./trust.ts"

/** How long a finished base waits for the control plane to snapshot it. After this the job continues without one. */
export const BASE_SAVED_WAIT_MILLIS = 120_000

/** How long a finished producer waits for the control plane to snapshot its disk. After this the job continues with its saves. */
export const WORKSPACE_SAVED_WAIT_MILLIS = 10 * 60_000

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
  const jobStartWall = Date.now()
  const jobStartSnapshot = await readResourceSnapshot()
  const env = stepEnvironment(claim, process.env)
  // The disk is thrown away after the job, so its steps skip fsync unless the job asked for durable writes.
  const noFsync = job.durableWrites === true ? undefined : await noFsyncLibrary(process.env)
  if (noFsync !== undefined) env["LD_PRELOAD"] = env["LD_PRELOAD"] === undefined ? noFsync : `${noFsync} ${env["LD_PRELOAD"]}`
  const jobOidcBridge: OidcBridge | undefined =
    claim.oidc === undefined ? undefined : await startOidcBridge(claim.oidc.url, syncer.leaseToken)
  if (jobOidcBridge !== undefined) {
    env["CF_CI_OIDC_URL"] = jobOidcBridge.url
    env["CF_CI_OIDC_TOKEN"] = jobOidcBridge.token
  }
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
      oidc: claim.oidc === undefined ? undefined : { url: claim.oidc.url, lease: syncer.leaseToken },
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
  const asan = { active: false }
  let commandWrapper: ((cmd: StepCommand) => StepCommand) | undefined
  const stepEnv: StepEnv = {
    values: claim.values,
    artifacts: claim.artifacts,
    env,
    workdir: run.config.workdir,
    spoolDir,
    redactor: run.redactor,
    spool,
    signal,
    shell: run.shell,
    noFsyncLib: noFsync,
    asan,
    commandWrapper: (cmd) => (commandWrapper === undefined ? cmd : commandWrapper(cmd)),
    program,
    publish: (kind, name, file, digest) => syncer.upload(kind, name, digest.sha256, digest.bytes, (url) => putFile(url, file, digest)),
  }
  let stepFailed = false

  // Cache downloads start now and run beside the checkout. Extraction waits for the checkout, because
  // `git clean` would delete untracked files a cache restored before it.
  await spool.append({ _tag: "StepStarted", step: nodeId(PHASE.cacheRestore), at: Date.now() })
  // A builder only exists to make the snapshot: it never saves a disk (saving is after a success verdict
  // of a non-builder). A bake builder restores the claim's disks exactly as a job does.
  const isBuilder = claim.base?.build === true
  const disks = claim.disks ?? []
  const claimMillis = Date.now()
  // Disks live outside the workspace, so their restores start now beside the cache downloads and the
  // checkout, and never wait for it.
  const diskSettles = disks.map(async (disk) => {
    if (disk.baked) return { disk, since: claimMillis, baked: true as const }
    if (disk.hit === undefined) {
      try {
        await mkdir(disk.path, { recursive: true })
        // After the mkdir: making the empty folder is not a change worth saving.
        return { disk, since: Date.now(), empty: true as const }
      } catch (error) {
        return { disk, since: Date.now(), failed: messageOf(error) }
      }
    }
    try {
      const restored = await restoreDisk({ url: disk.hit.url, sha256: disk.hit.sha256, path: disk.path, tmp: spoolDir })
      return { disk, since: Date.now(), restored }
    } catch (error) {
      return { disk, since: Date.now(), failed: messageOf(error) }
    }
  })
  const ociJobPull: Promise<ServiceImage> | undefined =
    job.image._tag === "Oci"
      ? ensureJobImage(job.image.ref, { baseUrl: run.config.url, lease: syncer.leaseToken })
      : undefined
  ociJobPull?.catch(() => undefined)

  // Service images pull now and run beside everything up to the base: a restored job reuses a fresh refs
  // record and a complete unpack, so this is usually no network at all. The promise is awaited after the
  // base phase, and a builder only prefetches (services never run in a builder).
  const serviceSpecs = claim.job.services.map((service) => ({
    name: service.name,
    ref: service.ref,
    env: { ...service.env },
    command: [...service.command],
    readyPort: service.readyPort,
    readyMillis: service.readyMillis,
  }))
  const pulls: Promise<ServiceImage[]> =
    serviceSpecs.length === 0
      ? Promise.resolve([])
      : ensureServiceImages(serviceSpecs, { baseUrl: run.config.url, lease: syncer.leaseToken })
  // An early abort skips the await below; the rejection must still be observed.
  pulls.catch(() => undefined)

  // dockerd starts now and runs beside checkout, restore and pulls, so it costs no time. The base steps and
  // job steps below wait for its socket first. A builder whose base is restored runs nothing and starts none.
  // A disk over /var/lib/docker would be emptied and unpacked under a running daemon, so there the daemon
  // starts only after those restores settle.
  const runsBase = claim.base !== undefined && job.base !== undefined && claim.base.restored !== true
  const wantsDocker = job.nestedContainers && (runsBase || !isBuilder)
  const lateDocker = wantsDocker && disks.some((disk) => touchesDockerDir(disk.path))
  let dockerPending = wantsDocker && !lateDocker ? startDocker({ logFile: join(spoolDir, "dockerd.log"), env, signal }) : undefined
  // Skipped below when the job already halted; the rejection must still be observed.
  dockerPending?.catch(() => undefined)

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
        ...(claim.checkout.pack === undefined ? {} : { pack: claim.checkout.pack }),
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
  } else if (claim.fromArchive !== undefined) {
    // No checkout on this path: the files are already in the archive. A failed restore halts the
    // job like a failed checkout does: the steps expect those files.
    const fromArchive = claim.fromArchive
    await spool.append({ _tag: "StepStarted", step: nodeId(PHASE.checkout), at: Date.now() })
    let status: StepStatus = "success"
    const checkoutLog = new LogStream(PHASE.checkout, "stdout", run.redactor, spool)
    try {
      const restored = await restoreDisk({ url: fromArchive.url, sha256: fromArchive.sha256, path: run.config.workdir, tmp: spoolDir })
      const totalMillis = restored.downloadMillis + restored.unpackMillis
      await checkoutLog.write(
        Buffer.from(`workspace: ${formatBytes(restored.bytes)} restored in ${formatSecs(totalMillis)} (download ${formatSecs(restored.downloadMillis)}, unpack ${formatSecs(restored.unpackMillis)})\n`),
      )
    } catch (error) {
      status = "failure"
      await spool.append(notice(`workspace restore failed: ${run.redactor.text(messageOf(error))}`))
    }
    await checkoutLog.end()
    await spool.append({ _tag: "StepEnded", step: nodeId(PHASE.checkout), at: Date.now(), outcome: { status } })
    if (status !== "success") abort.abort("halted")
  }

  const settledDisks = await Promise.all(diskSettles)
  // The restore's finish (or the claim when nothing was restored) is the `since` for the change check.
  const diskSinces = new Map(settledDisks.map((settled) => [settled.disk.name, settled.since] as const))
  if (lateDocker && dockerPending === undefined && !signal.aborted) {
    dockerPending = startDocker({ logFile: join(spoolDir, "dockerd.log"), env, signal })
    // Skipped below when the job already halted; the rejection must still be observed.
    dockerPending.catch(() => undefined)
  }

  const restoredSnapshots = new Map<string, RestoredCacheState>()
  // Cost lines are ordinary log output of this phase. Only a download or an unpack that failed stays a notice.
  const restoreLog = new LogStream(PHASE.cacheRestore, "stdout", run.redactor, spool)
  if (!signal.aborted) {
    const roots = cacheRoots(run.config.workdir)
    const cacheOutcomes = await Promise.all(
      claim.caches.map((cache) => restoreOneCache(cache, roots, signal, cache.save && cache.key !== cache.hit?.key)),
    )
    for (const outcome of cacheOutcomes) {
      if (outcome.kind === "miss") {
        await restoreLog.write(Buffer.from(`cache ${outcome.name}: miss\n`))
      } else if (outcome.kind === "failed") {
        await spool.append(notice(`cache ${outcome.name}: miss: ${outcome.reason}`))
      } else {
        restoredSnapshots.set(outcome.name, outcome.state)
        const slow = outcome.totalMillis > 10_000 ? ". a cache pays for itself only when making these files again takes longer" : ""
        await restoreLog.write(
          Buffer.from(
            `cache ${outcome.name}: restored ${formatBytes(outcome.bytes)} in ${formatSecs(outcome.totalMillis)} (download ${formatSecs(outcome.downloadMillis)}, unpack ${formatSecs(outcome.unpackMillis)})${slow}\n`,
          ),
        )
      }
    }
    for (const settled of settledDisks) {
      const name = settled.disk.name
      if ("baked" in settled) {
        await restoreLog.write(Buffer.from(`disk ${name}: gen ${settled.disk.gen} on the start snapshot\n`))
      } else if ("empty" in settled) {
        await restoreLog.write(Buffer.from(`disk ${name}: empty\n`))
      } else if ("restored" in settled) {
        const totalMillis = settled.restored.downloadMillis + settled.restored.unpackMillis
        await restoreLog.write(
          Buffer.from(
            `disk ${name}: gen ${settled.disk.gen} ${formatBytes(settled.restored.bytes)} restored in ${formatSecs(totalMillis)} (download ${formatSecs(settled.restored.downloadMillis)}, unpack ${formatSecs(settled.restored.unpackMillis)})\n`,
          ),
        )
      } else {
        await spool.append(notice(`disk ${name}: empty: ${settled.failed}`))
      }
    }
  }
  await restoreLog.end()
  await spool.append({ _tag: "StepEnded", step: nodeId(PHASE.cacheRestore), at: Date.now(), outcome: { status: "success" } })

  // A job whose daemon never starts fails at once: no base step or job step runs without its socket.
  let docker: StartedDocker | undefined
  if (dockerPending !== undefined && !signal.aborted) {
    try {
      docker = await dockerPending
    } catch (error) {
      await spool.append(notice(run.redactor.text(messageOf(error))))
      abort.abort("halted")
    }
  }

  let preparedOci: PreparedOciRootfs | undefined
  if (ociJobPull !== undefined && !signal.aborted) {
    try {
      const ociImage = await ociJobPull
      preparedOci = await prepareOciRootfs({ rootfs: ociImage.rootfs, workdir: run.config.workdir })
      commandWrapper = (cmd) =>
        wrapCommandInOciRootfs({
          rootfs: ociImage.rootfs,
          workdir: run.config.workdir,
          imageConfig: ociImage.config,
          file: cmd.file,
          args: cmd.args,
          cwd: cmd.cwd,
          env: cmd.env,
        })
    } catch (error) {
      await spool.append(notice(`OCI job image setup failed: ${run.redactor.text(messageOf(error))}`))
      abort.abort("halted")
    }
  }

  let baseFailed = false
  let baseRan = false
  if (claim.base !== undefined && job.base !== undefined && !signal.aborted) {
    await spool.append({ _tag: "StepStarted", step: nodeId(PHASE.base), at: Date.now() })
    if (claim.base.restored) {
      await spool.append({ _tag: "StepEnded", step: nodeId(PHASE.base), at: Date.now(), outcome: { status: "skipped", message: "base restored from a snapshot" } })
    } else {
      baseRan = true
      baseFailed = await runStepList(job.base.steps, stepEnv, baseFailed, signal, true)
      await spool.append({ _tag: "StepEnded", step: nodeId(PHASE.base), at: Date.now(), outcome: { status: baseFailed ? "failure" : "success" } })
      if (baseFailed) abort.abort("halted")
    }
  }

  // Service images finish pulling here, after checkout, restore and base. A builder only prefetches and
  // unpacks (so restored jobs start services in under a second); any other job starts its services next.
  let images: ServiceImage[] = []
  if (serviceSpecs.length > 0 && !signal.aborted) {
    await spool.append({ _tag: "StepStarted", step: nodeId(SERVICES_PHASE), at: Date.now() })
    try {
      images = await pulls
      await spool.append({ _tag: "StepEnded", step: nodeId(SERVICES_PHASE), at: Date.now(), outcome: { status: "success" } })
    } catch (error) {
      await spool.append({
        _tag: "StepEnded",
        step: nodeId(SERVICES_PHASE),
        at: Date.now(),
        outcome: { status: "failure", tag: "ServicePull", message: run.redactor.text(messageOf(error)) },
      })
      abort.abort("halted")
    }
  }

  // A builder exists only to make the snapshot: it ends here, with the base's verdict, and runs no job step.
  // Only a builder that ran its base, or a bake builder whose every disk restored, publishes the snapshot and
  // waits for it. A bake builder with a failed restore never publishes: its snapshot would hold an empty folder.
  // A normal job starts its steps at once.
  if (isBuilder) {
    // The daemon stops before the disk is saved, so /var/lib/docker on the snapshot is consistent.
    await docker?.stop()
    // `baked` is already on the start snapshot, so it counts as present; anything else must be a fresh restore.
    const bakeReady =
      claim.base?.restored === true && settledDisks.length > 0 && settledDisks.every((settled) => "restored" in settled || "baked" in settled)
    const bakeFailed = claim.base?.restored === true && settledDisks.length > 0 && !bakeReady
    if (!signal.aborted && ((baseRan && !baseFailed) || bakeReady)) {
      // Writes may still be only in memory (see fastdisk.ts); the snapshot is taken of the disk.
      await flushDisk()
      await spool.append({ _tag: "BaseReady", key: claim.base.key })
      await syncer.waitBaseSaved(BASE_SAVED_WAIT_MILLIS)
    }
    await preparedOci?.cleanup()
    await jobOidcBridge?.close()
    const verdict: Verdict = signal.aborted
      ? decide(signal, false, false)
      : baseFailed
        ? { status: "failure", reason: "base" }
        : bakeFailed
          ? { status: "failure", reason: "disk" }
          : { status: "success", reason: "builder" }
    await emitJobStats(spool, jobStartSnapshot, jobStartWall)
    await spool.append({ _tag: "JobEnded", report: { status: verdict.status, reason: verdict.reason } })
    await wakeReport(spool, syncer)
    return verdict
  }

  let running: StartedServices | undefined
  if (images.length > 0 && !signal.aborted) {
    try {
      running = await startServices(images, {
        spool,
        redactor: run.redactor,
        signal,
        tmpDir: join(spoolDir, "services"),
        onUnexpectedExit: (name, message) => {
          void spool.append(notice(message))
          abort.abort(`service ${JSON.stringify(name)} exited`)
        },
      })
    } catch (error) {
      await spool.append(notice(run.redactor.text(messageOf(error))))
      abort.abort("halted")
    }
  }

  // A dynamic split's files are one queue for the run: the steps run once per batch, and the machine takes the next
  // batch until the queue is empty, so one that starts late or runs fast takes the work of a slow one. A batch that
  // fails stops the loop and the job fails as it does today; other shards keep taking the rest of the queue
  // (`failFast` is off for a dynamic split), so the run still reports every failing file it can.
  const batched = claim.dynamic === true
  const batchLog = batched ? new LogStream(PHASE.batch, "stdout", run.redactor, spool) : undefined
  const passes = async (): Promise<boolean> => {
    if (batchLog === undefined) return runStepList(job.steps, stepEnv, stepFailed, signal, false)
    await spool.append({ _tag: "StepStarted", step: nodeId(PHASE.batch), at: Date.now() })
    try {
      for (let request = randomUUID(); ; request = randomUUID()) {
        const next = await syncer.nextBatch(request, signal)
        if ("done" in next || signal.aborted) return stepFailed
        const started = performance.now()
        stepFailed = await runStepList(job.steps, { ...stepEnv, values: next.values }, stepFailed, signal, false)
        // One line per batch: which machine took how much, and how long it took, is the balance read afterwards.
        await batchLog.write(Buffer.from(`batch ${next.id}: ${next.files.length} file${next.files.length === 1 ? "" : "s"} in ${formatSecs(performance.now() - started)}\n`))
        if (!signal.aborted) await sendTestTimes(run)
        if (stepFailed) return true
      }
    } finally {
      await batchLog.end()
      await spool.append({ _tag: "StepEnded", step: nodeId(PHASE.batch), at: Date.now(), outcome: { status: stepFailed ? "failure" : "success" } })
    }
  }

  try {
    stepFailed = await passes()
    const provisional = decide(signal, stepFailed, job.continueOnError)
    if (
      provisional.status !== "success" &&
      provisional.status !== "cancelled" &&
      job.holdOnFailureMillis !== undefined &&
      job.holdOnFailureMillis > 0 &&
      !signal.aborted &&
      !isBuilder
    ) {
      await spool.append({
        _tag: "JobHeld",
        ...(job.previewPort !== undefined ? { previewPort: job.previewPort } : {}),
        until: Date.now() + job.holdOnFailureMillis,
      })
      await wakeReport(spool, syncer)
      await waitForHoldEnd(syncer, job.holdOnFailureMillis, signal)
    }
  } catch (error) {
    // Only an aborted batch ask gets here; the verdict below reads the abort.
    if (!signal.aborted) throw error
  } finally {
    // Services stop before the verdict: nothing after this point may trust them. The daemon is killed: the verdict does
    // not wait for it to stop its containers one by one, and this disk is not kept.
    await running?.stopAll()
    await docker?.stop(0)
    await preparedOci?.cleanup()
    await jobOidcBridge?.close()
  }

  const verdict = decide(signal, stepFailed, job.continueOnError)
  // Test timings travel with the verdict's run: after the steps (pass or fail, never a builder), before
  // JobEnded, so the control plane reads the suite's weights from the same sync. A missing or unreadable
  // report is an empty report; sending it never fails the job. A dynamic split sends one report per batch, above.
  if (!isBuilder && !batched && verdict.status !== "cancelled") await sendTestTimes(run)
  await emitJobStats(spool, jobStartSnapshot, jobStartWall)
  const report: Json = { status: verdict.status, reason: verdict.reason }
  await spool.append({ _tag: "JobEnded", report })
  await wakeReport(spool, syncer)

  // A producer hands its workspace to a later job. Below 2 GiB the workspace folder is archived and
  // uploaded instead; at or above, or when packing or the upload fails, the disk is snapshotted as before,
  // so a failed archive still leaves the consumer a workspace. The verdict is already delivered, so waiting
  // here delays only the saves. A failed job never publishes.
  let archived: { readonly bytes: number; readonly packMillis: number; readonly uploadMillis: number } | undefined
  if (verdict.status === "success" && claim.workspace === true) {
    archived = await tryArchiveWorkspace(run)
    if (archived === undefined) {
      await flushDisk()
      await spool.append({ _tag: "WorkspaceReady" })
      await wakeReport(spool, syncer)
      if (!(await syncer.waitWorkspaceSaved(WORKSPACE_SAVED_WAIT_MILLIS))) {
        await spool.append(notice("workspace not saved: timed out waiting for workspaceSaved"))
      }
    }
  }

  if (verdict.status === "success" && !isBuilder) await saveAfterSuccess(run, diskSinces, archived, restoredSnapshots)
  return verdict
}

/**
 * One pass's test timings, pass or fail, before the report: the control plane reads the suite's weights and the failed
 * tests from the same sync. A missing or unreadable report sends nothing and never fails the job.
 */
async function sendTestTimes(run: JobRun): Promise<void> {
  const { claim, spool } = run
  if (claim.job.junit.length === 0) return
  try {
    const timings = await readJUnit(run.config.workdir, claim.job.junit)
    if (timings.cases.length > 0) {
      await spool.append({ _tag: "TestTimes", suite: claim.job.id, files: timings.files, cases: timings.cases })
    }
  } catch (error) {
    await spool.append(notice(`test timings not sent: ${messageOf(error)}`))
  }
}

/** 2 GiB: below it the producer archives the workspace folder; at or above it keeps the snapshot path. */
const WORKSPACE_ARCHIVE_LIMIT_BYTES = 2 * 2 ** 30
/**
 * Packs the workspace folder and uploads it as kind "workspace", then reports WorkspaceArchived.
 * Returns the timings for the save-phase log line, or undefined when the snapshot path should run
 * instead (too big, or packing or the upload failed: the consumer still needs a workspace).
 */
async function tryArchiveWorkspace(run: JobRun): Promise<{ readonly bytes: number; readonly packMillis: number; readonly uploadMillis: number } | undefined> {
  const { spool, spoolDir, syncer, config } = run
  let size: number
  try {
    size = await workspaceSize(config.workdir, WORKSPACE_ARCHIVE_LIMIT_BYTES)
  } catch {
    return undefined
  }
  if (size >= WORKSPACE_ARCHIVE_LIMIT_BYTES) return undefined
  const out = join(spoolDir, "workspace.tar.zst")
  try {
    const memoryBudgetBytes = Math.min(1536 * 1024 * 1024, Math.floor(availableMemoryBytes() / 3))
    const packStart = performance.now()
    const packed = await createArchiveToMemoryOrFile({ cwd: config.workdir, paths: ["."], out, memoryBudgetBytes })
    const packMillis = performance.now() - packStart
    const uploadStart = performance.now()
    await syncer.upload("workspace", "workspace", packed.sha256, packed.bytes, (url) =>
      putSource(url, packed.source, { sha256: packed.sha256, bytes: packed.bytes }),
    )
    const uploadMillis = performance.now() - uploadStart
    await spool.append({ _tag: "WorkspaceArchived", sha256: packed.sha256, bytes: packed.bytes })
    await wakeReport(spool, syncer)
    return { bytes: packed.bytes, packMillis, uploadMillis }
  } catch {
    return undefined
  } finally {
    await rm(out, { force: true }).catch(() => undefined)
  }
}

/**
 * The apparent size of the files under `path`, stopping once it passes `limit`. Links are never followed
 * (`lstat`, and a link to a directory is not a directory) and other filesystems are never entered, so a
 * mount cannot blow the budget. A missing folder counts as empty.
 */
async function workspaceSize(path: string, limit: number): Promise<number> {
  let root: Stats
  try {
    root = await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0
    throw error
  }
  const dev = root.dev
  let total = root.isFile() ? root.size : 0
  if (total >= limit) return total
  const stack: string[] = [path]
  while (stack.length > 0) {
    const dir = stack.pop()
    if (dir === undefined) break
    let entries: Dirent[]
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      // Gone mid-walk: its bytes are already counted or never were; keep walking what is left.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue
      throw error
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      let info: Stats
      try {
        info = await lstat(full)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue
        throw error
      }
      if (info.dev !== dev) continue
      if (info.isFile()) {
        total += info.size
        if (total >= limit) return total
      } else if (info.isDirectory()) {
        stack.push(full)
      }
    }
  }
  return total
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
 * Runs steps in order. Consecutive steps with the same group run at once:
 * every member judges `when` against the failure state from before the group,
 * and any failure in the group counts as a failed step after it. Ungrouped
 * steps run exactly as before: the base loop stops after an abort, the job
 * loop runs every step (aborted ones report skipped).
 */
async function runStepList(
  steps: ReadonlyArray<PlanStepT>,
  stepEnv: StepEnv,
  failed: boolean,
  signal: AbortSignal,
  haltOnAbort: boolean,
): Promise<boolean> {
  let index = 0
  while (index < steps.length) {
    const step = steps[index] as PlanStepT
    const group = step.group
    if (group === undefined) {
      const outcome = await runStep(step, stepEnv, failed)
      if (isFailure(outcome)) failed = true
      index += 1
    } else {
      let end = index + 1
      while (end < steps.length && (steps[end] as PlanStepT).group === group) end += 1
      const outcomes = await Promise.all(steps.slice(index, end).map((member) => runStep(member, stepEnv, failed)))
      if (outcomes.some(isFailure)) failed = true
      index = end
    }
    if (haltOnAbort && signal.aborted) break
  }
  return failed
}

/**
 * The step environment: the allowlist (PATH, HOME, LANG, TERM=dumb, CI=true), trust in the network gateway, then the claim's env, then
 * Turbo's settings. Neither the claim token nor the lease token is ever copied in.
 */
export function stepEnvironment(claim: ClaimReply, source: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = { TERM: "dumb", CI: "true" }
  for (const name of ["PATH", "HOME", "LANG"]) {
    const value = source[name]
    if (value !== undefined) env[name] = value
  }
  Object.assign(env, gatewayTrust(source), claim.env)
  if (claim.turbo !== undefined) {
    env["TURBO_API"] = claim.turbo.api
    env["TURBO_TOKEN"] = claim.turbo.token
    env["TURBO_TEAM"] = claim.turbo.team
    env["TURBO_REMOTE_CACHE_READ_ONLY"] = claim.turbo.readOnly ? "1" : "0"
  }
  return env
}

/** Uploads each cache and disk the claim asks to save, after the verdict, in one phase opened at most once. A save that fails is a warning: the verdict is already final. */
async function saveAfterSuccess(
  run: JobRun,
  diskSinces: ReadonlyMap<string, number>,
  workspace: { readonly bytes: number; readonly packMillis: number; readonly uploadMillis: number } | undefined,
  restoredSnapshots: ReadonlyMap<string, RestoredCacheState>,
): Promise<void> {
  const { claim, spool, spoolDir, syncer, config } = run
  const wantedCaches = claim.caches.filter((cache) => cache.save)
  // Every hit unchanged: nothing to save, and the caches stay out of the phase entirely.
  const cachesActive = wantedCaches.length > 0 && !wantedCaches.every((cache) => cache.hit !== undefined && cache.hit.key === cache.key)
  const wantedDisks = (claim.disks ?? []).filter((disk) => disk.save)
  // Nothing to save opens nothing: the phase stays out of the log entirely.
  if (!cachesActive && wantedDisks.length === 0 && workspace === undefined) return
  await spool.append({ _tag: "StepStarted", step: nodeId(PHASE.cacheSave), at: Date.now() })
  // Cost lines are ordinary log output of this phase. Only a save that failed stays a notice.
  const saveLog = new LogStream(PHASE.cacheSave, "stdout", run.redactor, spool)
  if (workspace !== undefined) {
    await saveLog.write(
      Buffer.from(`workspace: archived ${formatBytes(workspace.bytes)} in ${formatSecs(workspace.packMillis + workspace.uploadMillis)} (pack ${formatSecs(workspace.packMillis)}, upload ${formatSecs(workspace.uploadMillis)})\n`),
    )
  }
  if (cachesActive) {
    const roots = cacheRoots(config.workdir)
    for (const [index, cache] of claim.caches.entries()) {
      if (!wantedCaches.includes(cache)) continue
      if (cache.hit !== undefined && cache.hit.key === cache.key) {
        await saveLog.write(Buffer.from(`cache ${cache.name}: not saved: unchanged\n`))
        continue
      }
      const out = join(spoolDir, `save-${index}.tar.zst`)
      try {
        const restored = restoredSnapshots.get(cache.name)
        const packStart = performance.now()
        const res = await archiveCacheSmart({
          paths: resolvePaths(cache.paths, roots),
          roots,
          stage: join(spoolDir, `save-${index}-stage`),
          out,
          captureSnapshot: restored !== undefined,
          ...(restored === undefined ? {} : { deltaFrom: { hitSha256: restored.sha256, hitSnapshot: restored.snapshot, chainDepth: restored.chainDepth } }),
        })
        if (res === undefined) {
          await spool.append(notice(`cache ${cache.name} not saved: none of its paths exist`))
          continue
        }
        if (res.kind === "unchanged") {
          await spool.append({ _tag: "CacheUnchanged", name: cache.name, key: cache.key })
          await saveLog.write(Buffer.from(`cache ${cache.name}: not saved: unchanged\n`))
          continue
        }
        const packMillis = performance.now() - packStart
        const uploadStart = performance.now()
        try {
          await syncer.upload(
            "cache",
            cache.name,
            res.sha256,
            res.bytes,
            (url) => putSource(url, res.source, { sha256: res.sha256, bytes: res.bytes }),
            res.kind === "delta" ? { baseSha256: res.baseSha256, chainDepth: res.chainDepth, deleted: res.deleted } : undefined,
          )
        } finally {
          if (res.source.kind === "file") await rm(res.source.path, { force: true }).catch(() => undefined)
        }
        const uploadMillis = performance.now() - uploadStart
        await spool.append({
          _tag: "CacheSaved",
          name: cache.name,
          key: cache.key,
          sha256: res.sha256,
          bytes: res.bytes,
          ...(res.kind === "delta" ? { baseSha256: res.baseSha256, chainDepth: res.chainDepth, deleted: [...res.deleted] } : {}),
        })
        await saveLog.write(
          Buffer.from(`cache ${cache.name}: saved ${formatBytes(res.bytes)} in ${formatSecs(packMillis + uploadMillis)} (pack ${formatSecs(packMillis)}, upload ${formatSecs(uploadMillis)})\n`),
        )
      } catch (error) {
        await spool.append(notice(`cache ${cache.name} not saved: ${messageOf(error)}`))
      } finally {
        await rm(out, { force: true }).catch(() => undefined)
      }
    }
  }
  for (const [index, disk] of (claim.disks ?? []).entries()) {
    if (!disk.save) continue
    try {
      const since = diskSinces.get(disk.name) ?? 0
      if (!(await diskChanged(disk.path, since))) {
        await saveLog.write(Buffer.from(`disk ${disk.name}: not saved: unchanged\n`))
        continue
      }
      const out = join(spoolDir, `disk-save-${index}.tar.zst`)
      try {
        const packStart = performance.now()
        const digest = await packDisk({ path: disk.path, out })
        const packMillis = performance.now() - packStart
        const uploadStart = performance.now()
        await syncer.upload("disk", disk.name, digest.sha256, digest.bytes, (url) => putFile(url, out, digest))
        const uploadMillis = performance.now() - uploadStart
        await spool.append({ _tag: "DiskSaved", name: disk.name, fromGen: disk.gen, sha256: digest.sha256, bytes: digest.bytes })
        await saveLog.write(
          Buffer.from(`disk ${disk.name}: saved ${formatBytes(digest.bytes)} in ${formatSecs(packMillis + uploadMillis)} (pack ${formatSecs(packMillis)}, upload ${formatSecs(uploadMillis)})\n`),
        )
      } finally {
        await rm(out, { force: true }).catch(() => undefined)
      }
    } catch (error) {
      await spool.append(notice(`disk ${disk.name} not saved: ${messageOf(error)}`))
    }
  }
  await saveLog.end()
  await spool.append({ _tag: "StepEnded", step: nodeId(PHASE.cacheSave), at: Date.now(), outcome: { status: "success" } })
}

/** Whether `path` equals, contains, or sits inside /var/lib/docker: restoring such a disk under a running daemon would unpack under live writes. */
function touchesDockerDir(path: string): boolean {
  const clean = path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path
  const daemon = "/var/lib/docker"
  return clean === daemon || clean.startsWith(`${daemon}/`) || daemon.startsWith(`${clean}/`)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Binary units, one decimal: the archive's own bytes, so a cache slower than its files is visible. */
function formatBytes(bytes: number): string {
  if (bytes >= 2 ** 30) return `${(bytes / 2 ** 30).toFixed(1)} GiB`
  if (bytes >= 2 ** 20) return `${(bytes / 2 ** 20).toFixed(1)} MiB`
  if (bytes >= 2 ** 10) return `${(bytes / 2 ** 10).toFixed(1)} KiB`
  return `${bytes} B`
}

function formatSecs(millis: number): string {
  return `${(millis / 1000).toFixed(1)} s`
}

/** The verdict is on disk before the Syncer is woken, so its next send carries JobEnded at once. */
async function wakeReport(spool: Spool, syncer: Syncer): Promise<void> {
  await spool.waitFlushed()
  syncer.wake()
}

/** A cache's declared paths, resolved. Throws for a path that climbs out of its root. */
function resolvePaths(paths: ReadonlyArray<string>, roots: Roots): CachePath[] {
  return paths.map((path) => resolveCachePath(path, roots))
}

interface RestoredCacheState {
  readonly snapshot: CacheTreeSnapshot
  readonly sha256: string
  readonly chainDepth: number
}

type RestoreCacheOutcome =
  | { readonly kind: "miss"; readonly name: string }
  | { readonly kind: "failed"; readonly name: string; readonly reason: string }
  | {
      readonly kind: "restored"
      readonly name: string
      readonly bytes: number
      readonly downloadMillis: number
      readonly unpackMillis: number
      readonly totalMillis: number
      readonly state: RestoredCacheState
    }

async function restoreOneCache(
  cache: ClaimReply["caches"][number],
  roots: Roots,
  signal: AbortSignal,
  captureSnapshot: boolean,
): Promise<RestoreCacheOutcome> {
  if (cache.hit === undefined) return { kind: "miss", name: cache.name }
  const hit = cache.hit
  let declared: CachePath[]
  try {
    declared = resolvePaths(cache.paths, roots)
  } catch (error) {
    return { kind: "failed", name: cache.name, reason: messageOf(error) }
  }
  const layers: ReadonlyArray<CacheLayer> =
    hit.layers !== undefined && hit.layers.length > 0
      ? hit.layers.map((layer) => ({ url: layer.url, sha256: layer.sha256, bytes: layer.bytes, deleted: layer.deleted }))
      : [{ url: hit.url, sha256: hit.sha256, bytes: hit.bytes }]

  const start = performance.now()
  let lastReachedEnd = start
  let downloadBytes = 0
  const downloader: LayerDownloader = async (layer, write, dlSignal) => {
    const digest = await downloadOrdered({
      url: layer.url,
      expected: layer.sha256,
      write,
      partBytes: 4 * 1024 * 1024,
      ...(dlSignal !== undefined ? { signal: dlSignal } : {}),
      reachedEnd: () => {
        lastReachedEnd = performance.now()
      },
    })
    downloadBytes += digest.bytes
    return digest
  }

  const canStage = declared.length > 0 && declared.every((p) => !existsSync(p.abs))
  try {
    let snapshot: CacheTreeSnapshot
    if (canStage) {
      snapshot = await restoreStaged(declared, roots, layers, downloader, signal, captureSnapshot)
    } else {
      const result = await restoreCacheLayers({ layers, roots, declared, downloader, signal, captureSnapshot })
      snapshot = result.snapshot
    }
    const totalMillis = performance.now() - start
    const downloadMillis = Math.max(0, lastReachedEnd - start)
    const unpackMillis = Math.max(0, totalMillis - downloadMillis)
    return {
      kind: "restored",
      name: cache.name,
      bytes: downloadBytes,
      downloadMillis,
      unpackMillis,
      totalMillis,
      state: {
        snapshot,
        sha256: hit.sha256,
        chainDepth: hit.chainDepth ?? layers.length,
      },
    }
  } catch (error) {
    return { kind: "failed", name: cache.name, reason: messageOf(error) }
  }
}

function deepestExistingDir(dir: string): string {
  let current = dir
  while (current !== "/" && !existsSync(current)) {
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return current
}

async function restoreStaged(
  declared: ReadonlyArray<CachePath>,
  roots: Roots,
  layers: ReadonlyArray<CacheLayer>,
  downloader: LayerDownloader,
  signal: AbortSignal,
  captureSnapshot: boolean,
): Promise<CacheTreeSnapshot> {
  const usedRoots = new Set<Root>(declared.map((p) => p.root))
  const firstAbsolute = declared.find((p) => p.root === "a")
  const stageDirs: Partial<Record<Root, string>> = {}
  const makeStage = async (root: Root): Promise<string> => {
    if (root === "a" && firstAbsolute !== undefined) {
      const sameMount = deepestExistingDir(dirname(firstAbsolute.abs))
      if (sameMount !== "/") {
        try {
          return await mkdtemp(join(sameMount, ".cf-ci-cache-stage-"))
        } catch {
          // Fall back to tmpdir when the mount parent is not writable.
        }
      }
      const fallback = tmpdir()
      await mkdir(fallback, { recursive: true })
      return mkdtemp(join(fallback, ".cf-ci-cache-stage-"))
    }
    const parent = root === "a" ? tmpdir() : roots[root]
    await mkdir(parent, { recursive: true })
    return mkdtemp(join(parent, ".cf-ci-cache-stage-"))
  }
  try {
    for (const root of usedRoots) stageDirs[root] = await makeStage(root)
    const stagedRoots: Roots = {
      w: stageDirs.w ?? roots.w,
      h: stageDirs.h ?? roots.h,
      a: stageDirs.a ?? roots.a,
    }
    const stagedDeclared: CachePath[] = declared.map((p) => ({
      root: p.root,
      rel: p.rel,
      abs: join(stagedRoots[p.root], p.rel),
    }))
    const result = await restoreCacheLayers({
      layers,
      roots: stagedRoots,
      declared: stagedDeclared,
      downloader,
      signal,
      captureSnapshot,
    })
    for (const p of declared) {
      const stagedPath = join(stagedRoots[p.root], p.rel)
      if (!existsSync(stagedPath)) continue
      await mkdir(dirname(p.abs), { recursive: true })
      await renameOrMove(stagedPath, p.abs)
    }
    return result.snapshot
  } finally {
    await Promise.all(
      Object.values(stageDirs).map((dir) => (dir === undefined ? Promise.resolve() : rm(dir, { recursive: true, force: true }).catch(() => undefined))),
    )
  }
}

async function renameOrMove(from: string, to: string): Promise<void> {
  try {
    await rename(from, to)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error
    await cp(from, to, { recursive: true, force: true })
    await rm(from, { recursive: true, force: true })
  }
}

async function emitJobStats(spool: Spool, startSnapshot: ResourceSnapshot, startWall: number): Promise<void> {
  const endSnapshot = await readResourceSnapshot()
  const delta = diffResourceSnapshot(startSnapshot, endSnapshot)
  await spool.append({
    _tag: "JobStats",
    cpuMs: delta.cpuMs,
    userMs: delta.userMs,
    systemMs: delta.systemMs,
    peakMemoryBytes: Math.round(delta.peakMemoryBytes),
    wallMs: Math.max(0, Math.round(Date.now() - startWall)),
  })
}

async function waitForHoldEnd(syncer: Syncer, timeoutMillis: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || syncer.isReleased()) return
  await new Promise<void>((resolve) => {
    let settled = false
    const done = (): void => {
      if (settled) return
      settled = true
      signal.removeEventListener("abort", done)
      resolve()
    }
    signal.addEventListener("abort", done, { once: true })
    void syncer.waitForRelease(timeoutMillis).then(done, done)
  })
}
