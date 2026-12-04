/**
 * Failure modes this proves:
 * - a daemon that dies or never listens fails the start with its last log lines, instead of hanging
 *   the job or failing the first docker command with no cause;
 * - a missing dockerd names the toolchain fix, instead of failing on a bare ENOENT;
 * - a stale pid file from a saved disk does not stop the next start;
 * - stop escalates to SIGKILL when the daemon ignores SIGTERM, or dockerd and its mounts would
 *   survive onto the saved disk;
 * - the daemon's environment carries no secrets.
 */
import { mkdtemp, readFile, rm, writeFile, chmod } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { DOCKER_MISSING, dockerEnv, startDocker } from "../src/docker.ts"

const FAKE = `#!/usr/bin/env node
const fs = require("node:fs")
const net = require("node:net")
const args = process.argv.slice(2)
const socketPath = args[args.indexOf("-H") + 1].replace(/^unix:\\/\\//, "")
const pidFile = args[args.indexOf("--pidfile") + 1]
fs.writeFileSync(pidFile, String(process.pid))
const mode = "__MODE__"
if (mode === "dies") {
  console.log("fake dockerd: missing iptables chain")
  process.exit(1)
} else if (mode === "never-ready") {
  console.log("fake dockerd: hanging before listen")
  setInterval(() => {}, 1000)
} else {
  const server = net.createServer((socket) => socket.end())
  server.listen(socketPath, () => console.log("listening on " + socketPath))
  if (mode === "ignore-term") {
    process.on("SIGTERM", () => {})
  } else {
    process.on("SIGTERM", () => {
      server.close(() => process.exit(0))
      setTimeout(() => process.exit(0), 100).unref()
    })
  }
}
`

const workdirs: string[] = []
afterEach(async () => {
  for (const dir of workdirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function fakeDockerd(mode = "ready"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cf-ci-docker-"))
  workdirs.push(dir)
  const file = join(dir, "fake-dockerd.js")
  await writeFile(file, FAKE.replaceAll("__MODE__", mode))
  await chmod(file, 0o755)
  return file
}

interface Paths { readonly socket: string; readonly pid: string; readonly log: string }
const paths = (dir: string): Paths => ({ socket: join(dir, "docker.sock"), pid: join(dir, "docker.pid"), log: join(dir, "dockerd.log") })

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** The fake's shebang needs node; production dockerd needs its own tools beside PATH. */
const baseEnv = { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: "/root", LANG: "C" }

describe("dockerd", () => {
  it("starts a daemon whose socket answers, and stops it cleanly", { timeout: 30_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "cf-ci-docker-"))
    workdirs.push(dir)
    const fake = await fakeDockerd()
    const p = paths(dir)
    const docker = await startDocker({ logFile: p.log, env: baseEnv, socketPath: p.socket, pidFile: p.pid, findDockerd: () => fake })
    const pid = Number((await readFile(p.pid, "utf8")).trim())
    expect(alive(pid)).toBe(true)
    expect(await readFile(p.log, "utf8")).toContain("listening")
    await docker.stop()
    expect(alive(pid)).toBe(false)
  })

  it("a daemon that exits carries its last log lines", { timeout: 30_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "cf-ci-docker-"))
    workdirs.push(dir)
    const fake = await fakeDockerd("dies")
    const p = paths(dir)
    await expect(startDocker({
      logFile: p.log, env: baseEnv, socketPath: p.socket, pidFile: p.pid, findDockerd: () => fake,
    })).rejects.toThrow(/missing iptables chain/)
  })

  it("a daemon that never listens fails after the timeout and is killed", { timeout: 30_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "cf-ci-docker-"))
    workdirs.push(dir)
    const fake = await fakeDockerd("never-ready")
    const p = paths(dir)
    await expect(startDocker({
      logFile: p.log, env: baseEnv, socketPath: p.socket, pidFile: p.pid,
      findDockerd: () => fake, readyMillis: 3_000,
    })).rejects.toThrow(/did not answer/)
    expect(await readFile(p.log, "utf8")).toContain("hanging before listen")
    const pid = Number((await readFile(p.pid, "utf8")).trim())
    expect(alive(pid)).toBe(false)
  })

  it("dockerd missing fails with the toolchain fix", { timeout: 30_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "cf-ci-docker-"))
    workdirs.push(dir)
    const p = paths(dir)
    try {
      await startDocker({ logFile: p.log, env: baseEnv, socketPath: p.socket, pidFile: p.pid, findDockerd: () => undefined })
      expect.unreachable()
    } catch (error) {
      expect((error as Error).message).toBe(DOCKER_MISSING)
    }
  })

  it("a stale pid file from a saved disk does not stop the next start", { timeout: 30_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "cf-ci-docker-"))
    workdirs.push(dir)
    const fake = await fakeDockerd()
    const p = paths(dir)
    const stale = process.pid // another process has the number on this machine
    await writeFile(p.pid, `${stale}\n`)
    const docker = await startDocker({ logFile: p.log, env: baseEnv, socketPath: p.socket, pidFile: p.pid, findDockerd: () => fake })
    try {
      const pid = Number((await readFile(p.pid, "utf8")).trim())
      expect(pid).not.toBe(stale)
      expect(alive(pid)).toBe(true)
    } finally {
      await docker.stop()
    }
  })

  it("stop escalates to SIGKILL when the daemon ignores SIGTERM", { timeout: 30_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "cf-ci-docker-"))
    workdirs.push(dir)
    const fake = await fakeDockerd("ignore-term")
    const p = paths(dir)
    const docker = await startDocker({
      logFile: p.log, env: baseEnv, socketPath: p.socket, pidFile: p.pid,
      findDockerd: () => fake, stopMillis: 300,
    })
    const pid = Number((await readFile(p.pid, "utf8")).trim())
    const started = Date.now()
    await docker.stop()
    // Ignoring TERM means only the KILL after the grace period could have ended it.
    expect(Date.now() - started).toBeGreaterThanOrEqual(250)
    expect(alive(pid)).toBe(false)
  })

  it("strips secrets from the daemon environment", () => {
    expect(dockerEnv({
      PATH: "p", HOME: "h", LANG: "l", NODE_EXTRA_CA_CERTS: "e", SSL_CERT_FILE: "c",
      SECRET: "s", TURBO_TOKEN: "t", CF_CI_CLAIM_TOKEN: "x", CF_CI_LEASE_TOKEN: "y", FOO: "z",
    })).toEqual({ PATH: "p", HOME: "h", LANG: "l", NODE_EXTRA_CA_CERTS: "e", SSL_CERT_FILE: "c" })
  })
})
