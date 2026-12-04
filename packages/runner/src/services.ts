/**
 * Runs one OCI image per declared service in its own mount and PID namespace, sharing the network
 * namespace so jobs reach them at `localhost`. Each service is `unshare --mount --pid --fork` plus a
 * setup script that mounts `proc`, rbinds `/dev`, mounts a `tmpfs` on `/dev/shm`, copies the host's
 * `resolv.conf` and `hosts`, then enters the unpacked rootfs with the image's Env, User,
 * WorkingDir and Entrypoint/Cmd (the plan's `command` replaces Cmd, never the Entrypoint).
 *
 * Service output goes to the log as step `cf-ci/service/<name>` through the redactor. Readiness is a
 * TCP connect to 127.0.0.1:readyPort until readyMillis; after the first open connect the port must stay
 * open on a second connect 300 ms later, because an image's init server may accept connections during
 * its init and then restart. Without a readyPort, readiness is "still alive after 500 ms". A service
 * that exits or never gets ready fails the job with the service's name and its last 20 lines.
 */
import { accessSync, constants } from "node:fs"
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises"
import { connect } from "node:net"
import { delimiter, join } from "node:path"
import { spawnGroup } from "./process.ts"
import { LogStream } from "./logstream.ts"
import type { Redactor } from "./redact.ts"
import type { Spool } from "./spool.ts"
import { nodeId } from "./ids.ts"
import type { ServiceImage } from "./oci/index.ts"

/** Phase event id for the pull-and-start as a whole; each service also reports its own `cf-ci/service/<name>`. */
export const SERVICES_PHASE = "cf-ci/services"
export const serviceStepId = (name: string): string => `cf-ci/service/${name}`

/** Still-alive delay for a service without a readyPort, and the gap between the two ready connects. */
export const SERVICE_ALIVE_MILLIS = 500
export const SERVICE_STABLE_MILLIS = 300
/** How many output lines a service failure carries. */
export const SERVICE_TAIL_LINES = 20
/** One output line is cut here in a failure report; the log keeps the whole line. */
export const SERVICE_TAIL_WIDTH = 2_000

const EXTRA_PATH_DIRS = ["/usr/local/sbin", "/usr/sbin", "/sbin"]

/** An absolute path for `name`, searching PATH plus the sbin directories. Undefined when absent. */
export function findBinary(name: string): string | undefined {
  for (const dir of [...(process.env["PATH"] ?? "").split(delimiter), ...EXTRA_PATH_DIRS]) {
    if (dir === "") continue
    try {
      accessSync(join(dir, name), constants.X_OK)
      return join(dir, name)
    } catch {
      // Not in this directory.
    }
  }
  return undefined
}

/** Whether this machine can isolate a service (Linux, root, and the namespace tools present). */
export function canIsolate(): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (process.platform !== "linux") return { ok: false, reason: `services need Linux namespaces, not ${process.platform}` }
  try {
    if (typeof process.getuid !== "function" || process.getuid() !== 0) return { ok: false, reason: "services need root" }
  } catch {
    return { ok: false, reason: "services need root" }
  }
  for (const tool of ["unshare", "mount"]) {
    if (findBinary(tool) === undefined) return { ok: false, reason: `services need ${tool} in PATH, /usr/sbin or /sbin` }
  }
  return { ok: true }
}

/** The image's numeric identity for `user` (a name or uid), resolved against the rootfs's own `/etc/passwd`. */
export function resolveServiceUser(passwd: string | undefined, user: string): { readonly uid: number; readonly gid: number } {
  if (user === "") return { uid: 0, gid: 0 }
  if (/^[0-9]+$/.test(user)) {
    const uid = Number.parseInt(user, 10)
    if (passwd !== undefined) {
      for (const line of passwd.split("\n")) {
        const fields = line.split(":")
        if (fields[2] === user && fields[3] !== undefined && /^[0-9]+$/.test(fields[3])) {
          return { uid, gid: Number.parseInt(fields[3], 10) }
        }
      }
    }
    return { uid, gid: uid }
  }
  if (passwd === undefined) throw new Error(`user ${JSON.stringify(user)}: the image has no /etc/passwd`)
  for (const line of passwd.split("\n")) {
    const fields = line.split(":")
    if (fields[0] === user && fields[2] !== undefined && /^[0-9]+$/.test(fields[2])) {
      const uid = Number.parseInt(fields[2], 10)
      const gid = fields[3] !== undefined && /^[0-9]+$/.test(fields[3]) ? Number.parseInt(fields[3], 10) : uid
      return { uid, gid }
    }
  }
  throw new Error(`user ${JSON.stringify(user)} is not in the image's /etc/passwd`)
}

const passwdHome = (passwd: string | undefined, uid: number): string =>
  passwd?.split("\n").map((line) => line.split(":")).find((f) => f[2] === String(uid))?.[5] || "/"

/** Image Env first, then the plan's service env. Never a claim or lease token. */
export function buildServiceEnv(
  imageEnv: ReadonlyArray<string>,
  planEnv: Readonly<Record<string, string>>,
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const entry of imageEnv) {
    const equals = entry.indexOf("=")
    if (equals === -1) continue
    env[entry.slice(0, equals)] = entry.slice(equals + 1)
  }
  for (const [name, value] of Object.entries(planEnv)) {
    if (name === "CF_CI_CLAIM_TOKEN" || name === "CF_CI_LEASE_TOKEN") continue
    env[name] = value
  }
  return env
}

/** Entrypoint plus Cmd, with the plan's `command` replacing Cmd. Throws when the service has no command at all. */
export function serviceArgv(entrypoint: ReadonlyArray<string>, cmd: ReadonlyArray<string>, command: ReadonlyArray<string>): string[] {
  const argv = [...entrypoint, ...(command.length > 0 ? command : cmd)]
  if (argv.length === 0) throw new Error("the image sets no Entrypoint or Cmd and the plan sets no command")
  return argv
}

/** The last lines of a service's output, for a failure message. Display only; the log keeps everything. */
export class TailLines {
  readonly #lines: string[] = []
  #partial = ""
  readonly capacity: number
  readonly width: number
  constructor(capacity: number = SERVICE_TAIL_LINES, width: number = SERVICE_TAIL_WIDTH) {
    this.capacity = capacity
    this.width = width
  }

  push(chunk: Buffer): void {
    this.#partial += chunk.toString("utf8")
    const parts = this.#partial.split("\n")
    this.#partial = parts.pop() ?? ""
    for (const line of parts) this.add(line)
  }

  add(line: string): void {
    this.#lines.push(line.length > this.width ? line.slice(0, this.width) : line)
    while (this.#lines.length > this.capacity) this.#lines.shift()
  }

  finish(): void {
    if (this.#partial !== "") {
      this.add(this.#partial)
      this.#partial = ""
    }
  }

  lines(): string[] {
    return [...this.#lines]
  }
}

export interface ServiceDeps {
  readonly spool: Spool
  readonly redactor: Redactor
  /** Aborted on cancel or timeout: every service stops with it. */
  readonly signal: AbortSignal
  /** Directory for the generated setup scripts. */
  readonly tmpDir: string
  /** Called when a ready service exits while the job is still running: the job must fail. */
  readonly onUnexpectedExit: (service: string, message: string) => void
}

export interface StartedServices {
  /** Service names, in plan order. */
  readonly names: ReadonlyArray<string>
  /** Kills every service and everything it started. Never throws. */
  stopAll(): Promise<void>
}

async function readPasswd(rootfs: string): Promise<string | undefined> {
  try {
    return await readFile(join(rootfs, "etc", "passwd"), "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }
}

function setupScript(mount: string, unshare: string): string {
  return `#!/bin/bash
set -eu
rootfs="$1"; uid="$2"; gid="$3"; workdir="$4"; shift 4
mkdir -p "$rootfs/proc" "$rootfs/dev" "$rootfs/etc" "$rootfs$workdir"
"${mount}" -t proc proc "$rootfs/proc"
"${mount}" --rbind /dev "$rootfs/dev"
"${mount}" --make-rslave "$rootfs/dev"
mkdir -p "$rootfs/dev/shm"
"${mount}" -t tmpfs -o nosuid,nodev tmpfs "$rootfs/dev/shm"
cp -f /etc/resolv.conf "$rootfs/etc/resolv.conf"
cp -f /etc/hosts "$rootfs/etc/hosts"
# No tool of the image is used: it may have none. The environment is the service's own from here on.
vars=(); while [ "$1" != -- ]; do vars+=("$1"); shift; done; shift
exec /usr/bin/env -i "\${vars[@]}" "${unshare}" --root="$rootfs" --wd="$workdir" --setgid="$gid" --setuid="$uid" -- "$@"
`
}

async function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(port, "127.0.0.1")
    const done = (open: boolean): void => {
      socket.destroy()
      resolve(open)
    }
    socket.once("connect", () => done(true))
    socket.once("error", () => done(false))
    socket.setTimeout(2_000, () => done(false))
  })
}

const sleep = (millis: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, millis))

interface ServiceProcess {
  readonly name: string
  readonly pid: number | undefined
  readonly exited: Promise<{ readonly code: number | null; readonly signal: string | null }>
  readonly isExited: () => boolean
  stop(): Promise<void>
}

async function launchService(image: ServiceImage, deps: ServiceDeps, tail: TailLines): Promise<ServiceProcess> {
  const unshare = findBinary("unshare")
  const mount = findBinary("mount")
  if (unshare === undefined || mount === undefined) {
    throw new Error("services need unshare and mount in PATH, /usr/sbin or /sbin")
  }
  const passwd = await readPasswd(image.rootfs)
  const user = image.config.user.trim()
  const { uid, gid } = resolveServiceUser(passwd, user)
  const env = buildServiceEnv(image.config.env, image.env)
  const argv = serviceArgv(image.config.entrypoint, image.config.cmd, image.command)
  const workdir = image.config.workingDir
  if (!workdir.startsWith("/")) throw new Error(`WorkingDir ${JSON.stringify(workdir)} is not absolute`)
  if (env["PATH"] === undefined) env["PATH"] = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
  if (env["HOME"] === undefined) env["HOME"] = passwdHome(passwd, uid)

  await mkdir(deps.tmpDir, { recursive: true })
  const setup = join(deps.tmpDir, `cf-ci-service-${image.name}.sh`)
  await writeFile(setup, setupScript(mount, unshare))
  await chmod(setup, 0o755)

  const step = serviceStepId(image.name)
  const stdout = new LogStream(step, "stdout", deps.redactor, deps.spool)
  const stderr = new LogStream(step, "stderr", deps.redactor, deps.spool)
  const child = spawnGroup(unshare, ["--mount", "--pid", "--fork", "--kill-child=KILL", "--propagation", "private", setup, image.rootfs, String(uid), String(gid), workdir, ...Object.entries(env).map(([name, value]) => `${name}=${value}`), "--", ...argv], {
    env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin" },
    stdio: ["ignore", "pipe", "pipe"],
  })
  let exited = false
  const done = new Promise<{ readonly code: number | null; readonly signal: string | null }>((resolve) => {
    child.once("error", () => {
      exited = true
      resolve({ code: null, signal: null })
    })
    child.once("close", (code, signal) => {
      exited = true
      resolve({ code, signal })
    })
  })
  const pump = async (stream: import("node:stream").Readable | null, log: LogStream): Promise<void> => {
    if (stream === null) return
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      tail.push(chunk)
      await log.write(chunk)
    }
  }
  const drained = Promise.all([pump(child.stdout, stdout), pump(child.stderr, stderr)]).then(async () => {
    await stdout.end()
    await stderr.end()
  })
  void drained

  return {
    name: image.name,
    pid: child.pid,
    exited: done,
    isExited: () => exited,
    // Killed, not asked: the machine ends with the job, and a result must not wait for a database to shut down.
    stop: async () => {
      if (!exited) {
        try { if (child.pid === undefined) child.kill("SIGKILL"); else process.kill(-child.pid, "SIGKILL") } catch { /* already gone */ }
        await done
      }
      await drained
    },
  }
}

function tailText(tail: TailLines): string {
  const lines = tail.lines()
  return lines.length === 0 ? "(no output)" : lines.join("\n")
}

/**
 * Waits until TCP `127.0.0.1:port` accepts and stays open on a second connect `stableMillis` later
 * (an image's init server may accept connections during its init and then restart), until
 * `timeoutMillis`. Throws with a message naming the port when it never steadies. Testable without
 * namespaces: it is only sockets.
 */
export async function waitPortOpen(
  port: number,
  timeoutMillis: number,
  stableMillis: number,
  signal: AbortSignal,
  isExited: () => boolean,
): Promise<void> {
  const deadline = Date.now() + timeoutMillis
  for (;;) {
    if (isExited()) throw new Error(`the process exited before port ${port} opened`)
    if (signal.aborted) throw new Error(`aborted while waiting for port ${port}`)
    if (Date.now() >= deadline) throw new Error(`port ${port} closed after ${timeoutMillis} ms`)
    if (await canConnect(port)) {
      // An image's init server may accept connections during its init and then restart: the port
      // must still be open on a second connect `stableMillis` later.
      await sleep(stableMillis)
      if (isExited()) throw new Error(`the process exited before port ${port} stayed open`)
      if (signal.aborted) throw new Error(`aborted while waiting for port ${port}`)
      if (await canConnect(port)) return
    } else {
      await sleep(100)
    }
  }
}

async function waitReady(
  image: ServiceImage,
  proc: ServiceProcess,
  tail: TailLines,
  signal: AbortSignal,
): Promise<void> {
  tail.finish()
  const port = image.readyPort
  const exited = async (): Promise<{ readonly code: number | null; readonly signal: string | null }> => proc.exited
  if (port === undefined) {
    await sleep(SERVICE_ALIVE_MILLIS)
    if (signal.aborted) throw new Error(`service ${JSON.stringify(image.name)} did not start: the job ended first`)
    if (proc.isExited()) {
      const exit = await exited()
      throw new Error(
        `service ${JSON.stringify(image.name)} exited (code ${exit.code ?? exit.signal ?? "unknown"}) within ${SERVICE_ALIVE_MILLIS} ms\nlast output:\n${tailText(tail)}`,
      )
    }
    return
  }
  try {
    await waitPortOpen(port, image.readyMillis, SERVICE_STABLE_MILLIS, signal, proc.isExited)
  } catch (error) {
    if (signal.aborted) throw new Error(`service ${JSON.stringify(image.name)} did not start: the job ended first`)
    if (proc.isExited()) {
      const exit = await exited()
      throw new Error(
        `service ${JSON.stringify(image.name)} exited (code ${exit.code ?? exit.signal ?? "unknown"}) before port ${port} opened\nlast output:\n${tailText(tail)}`,
      )
    }
    throw new Error(`service ${JSON.stringify(image.name)} is not ready: ${error instanceof Error ? error.message : String(error)}\nlast output:\n${tailText(tail)}`)
  }
}

/**
 * Starts every service in parallel and waits until each is ready. Emits StepStarted/StepEnded per
 * service; a startup failure stops the services that did start and throws with the service's name
 * and its last 20 lines. A service that exits after it was ready fails the job through `onUnexpectedExit`.
 */
export async function startServices(images: ReadonlyArray<ServiceImage>, deps: ServiceDeps): Promise<StartedServices> {
  const procs: ServiceProcess[] = []
  const tails = new Map<string, TailLines>()
  const stopStarted = async (): Promise<void> => {
    await Promise.all(procs.map((proc) => proc.stop().catch(() => undefined)))
  }
  const onAbort = (): void => {
    void stopStarted()
  }
  deps.signal.addEventListener("abort", onAbort, { once: true })
  try {
    await Promise.all(
      images.map(async (image) => {
        const step = serviceStepId(image.name)
        await deps.spool.append({ _tag: "StepStarted", step: nodeId(step), at: Date.now() })
        const tail = new TailLines()
        tails.set(image.name, tail)
        try {
          const proc = await launchService(image, deps, tail)
          procs.push(proc)
          await waitReady(image, proc, tail, deps.signal)
        } catch (error) {
          tail.finish()
          const message = error instanceof Error ? error.message : String(error)
          await deps.spool.append({
            _tag: "StepEnded",
            step: nodeId(step),
            at: Date.now(),
            outcome: { status: "failure", tag: "ServiceNotReady", message: deps.redactor.text(message) },
          })
          throw error
        }
        await deps.spool.append({ _tag: "StepEnded", step: nodeId(step), at: Date.now(), outcome: { status: "success" } })
      }),
    )
  } catch (error) {
    await stopStarted()
    throw error
  } finally {
    deps.signal.removeEventListener("abort", onAbort)
  }

  // A service that exits after it was ready fails the job: nothing after this point may trust it.
  let stopping = false
  for (const proc of procs) {
    const tail = tails.get(proc.name)
    void proc.exited.then((exit) => {
      if (stopping) return
      if (deps.signal.aborted) return
      const message =
        `service ${JSON.stringify(proc.name)} exited (code ${exit.code ?? exit.signal ?? "unknown"}) while the job was running` +
        (tail === undefined ? "" : `\nlast output:\n${tailText(tail)}`)
      deps.onUnexpectedExit(proc.name, message)
    })
  }
  return {
    names: images.map((image) => image.name),
    stopAll: async () => {
      stopping = true
      await stopStarted()
    },
  }
}

