import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { onPath } from "./archive.ts"
import { readConfig } from "./config.ts"
import { evaluateMain } from "./evaluate.ts"
import { tuneDisk } from "./fastdisk.ts"
import { EXIT, Exit } from "./exit.ts"
import { runJob } from "./job.ts"
import { noCopyOnWrite } from "./nocow.ts"
import { killAll } from "./process.ts"
import { Redactor } from "./redact.ts"
import { Spool } from "./spool.ts"
import { Syncer } from "./sync.ts"
import { claimJob } from "./wire.ts"

/**
 * The sandbox's main process. Claims the attempt, runs its job, and delivers every event. Exit codes:
 * 0 the job reached JobEnded and the spool is acknowledged; 9 another runner holds the claim;
 * 10 the lease was lost and the job is restartable; 2 configuration; 1 internal.
 */
async function main(): Promise<number> {
  const config = readConfig(process.env)
  if (config.mode === "evaluate") {
    await noCopyOnWrite([tmpdir(), config.workdir, homedir()])
    return evaluateMain(config)
  }
  // Pre-claim: overlap VM sysctl + root remount,compress=no with the claim round trip; tmpfs mounts wait for the claim's flags.
  const preTune = tuneDisk(process.env, { tmpInMemory: false, workspaceInMemory: false })
  const claim = await claimJob(config.url, config.claimToken, randomUUID(), Date.now())
  await preTune
  const tuned = await tuneDisk(process.env, {
    ...(claim.job.tmpInMemory !== undefined ? { tmpInMemory: claim.job.tmpInMemory } : {}),
    ...(claim.job.workspaceInMemory !== undefined ? { workspaceInMemory: claim.job.workspaceInMemory } : {}),
    workdir: config.workdir,
    isBuilder: claim.base?.build === true,
  })
  // Cache and disk archives can be gigabytes, more than a /tmp held in memory may take: they stay on the disk, and
  // that folder gets copy-on-write turned off like the rest.
  const scratch = tuned.tmpInMemory ? "/var/tmp" : tmpdir()
  await noCopyOnWrite([...new Set([scratch, tmpdir()]), config.workdir, homedir()])

  const spoolDir = config.spoolDir ?? (await mkdtemp(join(scratch, "cf-ci-")))
  await mkdir(spoolDir, { recursive: true })
  await mkdir(config.workdir, { recursive: true })
  const abort = new AbortController()
  const spool = await Spool.open(join(spoolDir, "events.jsonl"), (error) => void fatal(EXIT.internal, error.message))
  const syncer = new Syncer({
    url: config.url,
    spool,
    lease: claim.leaseToken,
    leaseMillis: claim.leaseMillis,
    restartable: claim.job.effect._tag === "Restartable",
    onCancel: () => abort.abort("cancelled"),
    onLeaseLost: () => void fatal(EXIT.leaseLost, "lease lost; the job is restartable"),
  })
  syncer.start()
  const deadline = setTimeout(() => abort.abort("timeout"), claim.job.timeoutMillis)
  const redactor = new Redactor([...claim.redact, ...(claim.turbo === undefined ? [] : [claim.turbo.token])])
  const shell = onPath("bash")
    ? { file: "bash", prefix: ["-e", "-u", "-o", "pipefail", "-c"] }
    : { file: "sh", prefix: ["-e", "-u", "-c"] }

  const verdict = await runJob({ claim, config, spool, syncer, redactor, abort, spoolDir, shell })
  clearTimeout(deadline)

  await syncer.drain()
  await syncer.stop()
  if (config.statsFile !== undefined) {
    await writeFile(
      config.statsFile,
      JSON.stringify({
        verdict: verdict.status,
        peakPendingBytes: spool.peakPendingBytes,
        peakRssBytes: syncer.peakRssBytes,
        events: spool.appended,
        spoolBytes: spool.flushedBytes,
      }),
    )
  }
  await spool.close()
  if (config.spoolDir === undefined) await rm(spoolDir, { recursive: true, force: true })
  return EXIT.ok
}

/** Ends the process at once, after its child process groups are terminated. */
async function fatal(code: number, message?: string): Promise<never> {
  if (message !== undefined) process.stderr.write(`cf-ci runner: ${message}\n`)
  await killAll()
  process.exit(code)
}

process.on("SIGTERM", () => void fatal(EXIT.terminated, "terminated"))

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    if (error instanceof Exit) void fatal(error.code, error.message)
    else void fatal(EXIT.internal, error instanceof Error ? error.message : String(error))
  },
)
