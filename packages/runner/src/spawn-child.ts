import { existsSync } from "node:fs"
import type { Readable } from "node:stream"
import { fileURLToPath } from "node:url"
import { spawnGroup, terminateGroup } from "./process.ts"

/**
 * Where the child re-enters this program: the entry that dispatches `--child`. From source that is `main.ts`, beside this
 * file. In the bundle there is no `main.ts`, and the bundle itself is the entry.
 */
const SELF = (() => {
  const source = fileURLToPath(new URL("./main.ts", import.meta.url))
  return existsSync(source) ? source : fileURLToPath(import.meta.url)
})()

export interface ChildOptions {
  /** The request, written to stdin and then closed. Never placed in argv or the environment. */
  readonly stdin: string
  /** The child's whole environment. It inherits nothing. */
  readonly env: Readonly<Record<string, string>>
  readonly cwd: string
  readonly timeoutMillis: number
  /** Aborting terminates the child's process group: SIGTERM, then SIGKILL after the grace period. */
  readonly signal?: AbortSignal
  /** Stdout, stderr and fd 3 bytes together. Past this the child is terminated and `overLimit` is set. */
  readonly outputLimitBytes: number
  readonly onStdout: (chunk: Buffer) => Promise<void> | void
  readonly onStderr: (chunk: Buffer) => Promise<void> | void
  /** One complete line from fd 3. */
  readonly onLine: (line: string) => Promise<void> | void
}

export interface ChildOutcome {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
  readonly timedOut: boolean
  readonly cancelled: boolean
  readonly overLimit: boolean
  readonly spawnError: string | undefined
}

/**
 * Runs `runner --child`. The child gets fd 0 (request), 1 and 2 (logs) and 3 (results and events). Callbacks run in
 * order, one at a time, and are awaited before this resolves.
 */
export async function runChild(options: ChildOptions): Promise<ChildOutcome> {
  const child = spawnGroup(process.execPath, [SELF, "--child"], {
    cwd: options.cwd,
    env: { ...options.env },
    stdio: ["pipe", "pipe", "pipe", "pipe"],
  })

  let timedOut = false
  let cancelled = false
  let overLimit = false
  let spent = 0
  let chain: Promise<void> = Promise.resolve()
  const queue = (work: () => Promise<void> | void): void => {
    chain = chain.then(work)
  }

  const charge = (bytes: number): boolean => {
    spent += bytes
    if (spent <= options.outputLimitBytes || overLimit) return true
    overLimit = true
    terminateGroup(child)
    return false
  }

  const timer = setTimeout(() => {
    timedOut = true
    terminateGroup(child)
  }, options.timeoutMillis)
  const onAbort = (): void => {
    cancelled = true
    terminateGroup(child)
  }
  if (options.signal !== undefined) {
    if (options.signal.aborted) onAbort()
    else options.signal.addEventListener("abort", onAbort, { once: true })
  }

  child.stdin?.on("error", () => undefined)
  child.stdin?.end(options.stdin)

  child.stdout?.on("data", (chunk: Buffer) => {
    if (charge(chunk.length)) queue(() => options.onStdout(chunk))
  })
  child.stderr?.on("data", (chunk: Buffer) => {
    if (charge(chunk.length)) queue(() => options.onStderr(chunk))
  })
  let pending: Buffer = Buffer.alloc(0)
  const results = child.stdio[3] as Readable | null | undefined
  results?.on("data", (chunk: Buffer) => {
    if (!charge(chunk.length)) return
    pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk])
    for (;;) {
      const newline = pending.indexOf(10)
      if (newline === -1) break
      const line = pending.subarray(0, newline).toString("utf8")
      pending = pending.subarray(newline + 1)
      queue(() => options.onLine(line))
    }
  })

  const outcome = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; spawnError: string | undefined }>((resolve) => {
    child.once("error", (error) => resolve({ code: null, signal: null, spawnError: error.message }))
    child.once("close", (code, signal) => resolve({ code, signal, spawnError: undefined }))
  })
  clearTimeout(timer)
  options.signal?.removeEventListener("abort", onAbort)
  await chain
  return { ...outcome, timedOut, cancelled, overLimit }
}
