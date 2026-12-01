import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process"
import type { Readable, Writable } from "node:stream"
import type { Redactor } from "./redact.ts"
import { LogStream } from "./logstream.ts"
import type { Spool } from "./spool.ts"

/** A child process\u2019s stdin, which must have been created as a pipe. */
export function stdinOf(child: ChildProcess): Writable {
  if (child.stdin === null) throw new Error("child has no stdin pipe")
  return child.stdin
}

/** A child process\u2019s stdout, which must have been created as a pipe. */
export function stdoutOf(child: ChildProcess): Readable {
  if (child.stdout === null) throw new Error("child has no stdout pipe")
  return child.stdout
}

/** Grace between SIGTERM and SIGKILL for a process group. */
export const KILL_GRACE_MILLIS = 10_000

/** Every process this runner started and has not seen exit. Shutdown kills them all. */
const live = new Set<ChildProcess>()

/** Starts a process as the leader of its own process group, so cancel reaches everything it started. */
export function spawnGroup(file: string, args: ReadonlyArray<string>, options: SpawnOptions): ChildProcess {
  const child = spawn(file, [...args], { ...options, detached: true })
  live.add(child)
  const forget = (): void => {
    live.delete(child)
  }
  child.once("close", forget)
  child.once("error", forget)
  return child
}

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return
  try {
    process.kill(-child.pid, signal)
  } catch {
    // The group is already gone.
  }
}

/** SIGTERM to the whole group, SIGKILL after the grace period if anything is still alive. */
export function terminateGroup(child: ChildProcess): void {
  signalGroup(child, "SIGTERM")
  const timer = setTimeout(() => signalGroup(child, "SIGKILL"), KILL_GRACE_MILLIS)
  child.once("close", () => clearTimeout(timer))
}

/** Terminates every live group and waits for them to exit (or for the grace period to end). */
export async function killAll(): Promise<void> {
  const children = [...live]
  for (const child of children) terminateGroup(child)
  const deadline = Date.now() + KILL_GRACE_MILLIS + 1_000
  while (live.size > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50))
}

export interface ProcessResult {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
  readonly spawnError: Error | undefined
}

/**
 * Runs one process, streaming its stdout and stderr to the spool as Log events. Resolves when it has
 * exited and every byte it wrote has been handed to the spool. Aborting the signal terminates its group.
 */
export async function runLogged(options: {
  readonly file: string
  readonly args: ReadonlyArray<string>
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  readonly step: string
  readonly redactor: Redactor
  readonly spool: Spool
  readonly signal: AbortSignal
}): Promise<ProcessResult> {
  const child = spawnGroup(options.file, options.args, {
    cwd: options.cwd,
    env: { ...options.env },
    stdio: ["ignore", "pipe", "pipe"],
  })
  const onAbort = (): void => terminateGroup(child)
  if (options.signal.aborted) onAbort()
  else options.signal.addEventListener("abort", onAbort, { once: true })

  const stdout = new LogStream(options.step, "stdout", options.redactor, options.spool)
  const stderr = new LogStream(options.step, "stderr", options.redactor, options.spool)
  const exited = new Promise<ProcessResult>((resolve) => {
    child.once("error", (spawnError) => resolve({ code: null, signal: null, spawnError }))
    child.once("close", (code, signal) => resolve({ code, signal, spawnError: undefined }))
  })
  await Promise.all([drain(child.stdout, stdout), drain(child.stderr, stderr)])
  const result = await exited
  options.signal.removeEventListener("abort", onAbort)
  await stdout.end()
  await stderr.end()
  return result
}

async function drain(stream: Readable | null, log: LogStream): Promise<void> {
  if (stream === null) return
  for await (const chunk of stream as AsyncIterable<Buffer>) await log.write(chunk)
}
