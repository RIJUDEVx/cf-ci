/**
 * The child half of the runner: `runner --child`. It reads one JSON request on stdin, freezes the clock and random
 * source, imports the bundle, and runs the host it exports. It never imports effect: the host and the plan types
 * live in the bundle, so the program and the pipeline share one instance.
 *
 * Output: stdout and stderr are logs the parent captures. Results and events go on fd 3, one JSON object per line.
 * Neither the request nor fd 3 ever carries a credential the child was not given.
 */
import { Socket } from "node:net"
import { pathToFileURL } from "node:url"
import type { EvaluateRequest, Host, ProgramRequest } from "./host/entry.ts"

const STDIN_LIMIT_BYTES = 16 * 1024 * 1024

/** `reads` learns the declared reads of a bundle that embeds none; it runs the repository's code under the frozen services. */
type ChildRequest =
  | { readonly op: "reads"; readonly bundle: string; readonly commitMillis: number; readonly seed: string }
  | ({ readonly op: "evaluate"; readonly bundle: string } & EvaluateRequest)
  | ({ readonly op: "program"; readonly bundle: string } & ProgramRequest)

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > STDIN_LIMIT_BYTES) throw new Error(`request is larger than ${STDIN_LIMIT_BYTES} bytes`)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString("utf8")
}

/** FNV-1a of the seed: the same algorithm the in-bundle host uses for its Random service. */
function sequenceFor(seed: string): () => number {
  let state = 0x811c9dc5
  for (let i = 0; i < seed.length; i++) {
    state ^= seed.charCodeAt(i)
    state = Math.imul(state, 0x01000193)
  }
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * Freezes `Date` and `Math.random` for everything this process runs, user code included. Must run before the bundle
 * is imported, since a bundle may read the time while it loads.
 */
function freezeTimeAndRandom(commitMillis: number, seed: string): void {
  Math.random = sequenceFor(seed)
  globalThis.Date = new Proxy(Date, {
    construct: (target, args, newTarget) => Reflect.construct(target, args.length === 0 ? [commitMillis] : args, newTarget),
    get: (target, property, receiver) => (property === "now" ? () => commitMillis : Reflect.get(target, property, receiver)),
  })
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

export async function runChild(): Promise<void> {
  const channel = new Socket({ fd: 3, readable: false, writable: true })
  const send = (event: unknown): void => {
    channel.write(`${JSON.stringify(event)}\n`)
  }
  // Flush stdout/stderr before exiting: pipe writes are async in Node, so a
  // child that floods stdout and then exits loses whatever libuv has not yet
  // handed to the kernel — and the parent's output byte cap with it. Writing
  // an empty chunk and awaiting its callback waits until everything queued
  // ahead of it has been flushed. (On macOS enough usually escapes before
  // exit to trip the cap anyway; on Linux the exit reliably wins the race.)
  const flush = (stream: NodeJS.WriteStream): Promise<void> =>
    new Promise((resolve) => {
      try {
        stream.write("", () => resolve())
      } catch {
        resolve()
      }
    })
  const finish = async (): Promise<void> => {
    await Promise.all([flush(process.stdout), flush(process.stderr)])
    channel.end(() => process.exit(0))
  }

  let request: ChildRequest
  try {
    request = JSON.parse(await readStdin()) as ChildRequest
  } catch (error) {
    send({ _tag: "Result", ok: false, tag: "BadRequest", message: messageOf(error) })
    return finish()
  }
  freezeTimeAndRandom(request.commitMillis, request.seed)

  let host: Host
  try {
    const bundle = (await import(pathToFileURL(request.bundle).href)) as { readonly cfCiHost: Host }
    host = bundle.cfCiHost
  } catch (error) {
    send({ _tag: "Result", ok: false, tag: "BundleError", message: messageOf(error), problems: [{ file: "ci/index.ts", line: 0, message: messageOf(error) }] })
    return finish()
  }

  if (request.op === "reads") {
    send({ _tag: "Result", ok: true, reads: host.reads() })
    return finish()
  }
  if (request.op === "evaluate") {
    send({ _tag: "Result", ...(await host.evaluate(request)) })
    return finish()
  }
  // SIGTERM interrupts the step's fiber, so its finalizers run before the result is written.
  const controller = new AbortController()
  process.on("SIGTERM", () => controller.abort())
  send({ _tag: "Result", ...(await host.program(request, send, controller.signal)) })
  return finish()
}
