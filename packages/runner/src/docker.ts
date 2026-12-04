/**
 * dockerd for a job with nested containers. A normal job runs as root in its own microVM and can already run
 * `dockerd` (Docker 26, overlay2) with no extra rights. The daemon starts beside the checkout in its own process
 * group with its output to a file, and the job waits until its socket answers. It stops (SIGTERM, then SIGKILL
 * after the grace period) before a base disk is saved, so /var/lib/docker on the saved disk is consistent, and
 * at job end. A stale pid file from a saved disk never stops the next start.
 */
import { open, readFile, rm } from "node:fs/promises"
import { connect } from "node:net"
import { dirname, join } from "node:path"
import { spawnGroup } from "./process.ts"
import { TailLines, findBinary } from "./services.ts"

/** dockerd is absent: the install cannot run nested containers at all. */
export const DOCKER_MISSING = "this install has no Docker: add docker.io, docker-cli, docker-buildx and iptables to toolchain.apt"
export const DOCKER_SOCKET = "/var/run/docker.sock"
export const DOCKER_PIDFILE = "/var/run/docker.pid"
/** How long steps wait for the daemon's socket before the job fails. A cold daemon is up in seconds. */
export const DOCKER_READY_MILLIS = 30_000
/** Grace between SIGTERM and SIGKILL when stopping the daemon. */
export const DOCKER_STOP_MILLIS = 10_000

export interface DockerDeps {
  /** The daemon's stdout and stderr go here; its last lines name a daemon that never started. */
  readonly logFile: string
  /** The step environment, stripped to the allowlist below before the daemon sees it. */
  readonly env: Readonly<Record<string, string>>
  readonly socketPath?: string
  readonly pidFile?: string
  readonly readyMillis?: number
  readonly stopMillis?: number
  /** Aborting while waiting kills the daemon and fails the start. */
  readonly signal?: AbortSignal
  /** Defaults to dockerd on PATH; tests point it at a fake. */
  readonly findDockerd?: () => string | undefined
}

export interface StartedDocker {
  /** SIGTERM, then SIGKILL after the grace period (0: at once). Never throws. */
  stop(graceMillis?: number): Promise<void>
}

/**
 * What dockerd may see: PATH, HOME, LANG and the gateway trust bundle (mirrors trust.ts). The step
 * environment may hold secrets (claim env, Turbo token), and none of them reaches the daemon.
 */
const DOCKER_ENV_ALLOW = new Set([
  "PATH",
  "HOME",
  "LANG",
  "NODE_EXTRA_CA_CERTS",
  "DENO_CERT",
  "SSL_CERT_FILE",
  "CURL_CA_BUNDLE",
  "GIT_SSL_CAINFO",
  "REQUESTS_CA_BUNDLE",
  "PIP_CERT",
  "CARGO_HTTP_CAINFO",
  "AWS_CA_BUNDLE",
])

export function dockerEnv(env: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(env)) {
    if (DOCKER_ENV_ALLOW.has(name)) out[name] = value
  }
  return out
}

const sleep = (millis: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, millis))

function alivePid(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function canConnectUnix(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(path)
    const done = (open: boolean): void => {
      socket.destroy()
      resolve(open)
    }
    socket.once("connect", () => done(true))
    socket.once("error", () => done(false))
    socket.setTimeout(2_000, () => done(false))
  })
}

async function waitSocket(socketPath: string, readyMillis: number, signal: AbortSignal | undefined, isExited: () => boolean): Promise<void> {
  const deadline = Date.now() + readyMillis
  for (;;) {
    if (isExited()) throw new Error(`dockerd exited before ${socketPath} answered`)
    if (signal?.aborted === true) throw new Error("aborted while waiting for dockerd")
    if (await canConnectUnix(socketPath)) return
    if (Date.now() >= deadline) throw new Error(`dockerd did not answer on ${socketPath} after ${readyMillis} ms`)
    await sleep(100)
  }
}

async function tailLog(logFile: string): Promise<string> {
  try {
    const tail = new TailLines()
    tail.push(await readFile(logFile))
    tail.finish()
    const lines = tail.lines()
    return lines.length === 0 ? "(no output)" : lines.join("\n")
  } catch {
    return "(no output)"
  }
}

/** SIGTERM, then SIGKILL after the grace period. The group covers containerd and everything it started. */
async function stopPid(pid: number, stopMillis: number): Promise<void> {
  const target = -pid
  try {
    process.kill(target, "SIGTERM")
  } catch {
    return
  }
  const deadline = Date.now() + stopMillis
  while (Date.now() < deadline) {
    if (!alivePid(pid)) return
    await sleep(50)
  }
  try {
    process.kill(target, "SIGKILL")
  } catch {
    // Already gone.
  }
  for (let i = 0; i < 40 && alivePid(pid); i++) await sleep(50)
}

/**
 * Starts dockerd and waits until its socket answers. Throws the missing-Docker message when dockerd is not
 * installed, and the daemon's last log lines when it dies or never answers.
 */
export async function startDocker(deps: DockerDeps): Promise<StartedDocker> {
  const socketPath = deps.socketPath ?? DOCKER_SOCKET
  const pidFile = deps.pidFile ?? DOCKER_PIDFILE
  const readyMillis = deps.readyMillis ?? DOCKER_READY_MILLIS
  const stopMillis = deps.stopMillis ?? DOCKER_STOP_MILLIS
  const dockerd = (deps.findDockerd ?? (() => findBinary("dockerd")))()
  if (dockerd === undefined) throw new Error(DOCKER_MISSING)
  // A machine starts without a daemon, so these are a saved disk's leftovers. Their pids may be anyone's here.
  await Promise.all([pidFile, socketPath, join(dirname(pidFile), "docker")].map((path) => rm(path, { recursive: true, force: true })))
  const log = await open(deps.logFile, "a")
  // Docker Hub refuses anonymous pulls from addresses many share; its mirror is asked first.
  const child = spawnGroup(dockerd, ["-H", `unix://${socketPath}`, "--pidfile", pidFile, "--registry-mirror", "https://mirror.gcr.io"], {
    env: dockerEnv(deps.env),
    stdio: ["ignore", log.fd, log.fd],
  })
  let exited = false
  const done = new Promise<void>((resolve) => {
    child.once("error", () => {
      exited = true
      resolve()
    })
    child.once("close", () => {
      exited = true
      resolve()
    })
  })
  const pid = child.pid
  try {
    await waitSocket(socketPath, readyMillis, deps.signal, () => exited)
  } catch (error) {
    try {
      if (pid !== undefined) process.kill(-pid, "SIGKILL")
      else child.kill("SIGKILL")
    } catch {
      // Already gone.
    }
    await done
    await log.close().catch(() => undefined)
    throw new Error(`${error instanceof Error ? error.message : String(error)}\nlast output:\n${await tailLog(deps.logFile)}`)
  }
  let stopped = false
  return {
    stop: async (grace = stopMillis) => {
      if (stopped) return
      stopped = true
      try {
        if (pid !== undefined) await stopPid(pid, grace)
      } finally {
        await done
        await log.close().catch(() => undefined)
      }
    },
  }
}
