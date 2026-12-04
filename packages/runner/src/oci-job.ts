import type { ChildProcess } from "node:child_process"
import { copyFile, mkdir } from "node:fs/promises"
import { join, posix, relative, sep } from "node:path"
import type { OciClientOptions, OciImageConfig } from "./oci/client.ts"
import { ensureServiceImages, type ServiceImage } from "./oci/index.ts"
import { spawnGroup } from "./process.ts"
import { findBinary } from "./services.ts"

export interface OciCommand {
  readonly file: string
  readonly args: ReadonlyArray<string>
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
}

export interface WrapOciCommandOptions {
  readonly rootfs: string
  readonly workdir: string
  readonly imageConfig: OciImageConfig
  readonly file: string
  readonly args: ReadonlyArray<string>
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  readonly unshareBin?: string | undefined
}

export interface PreparedOciRootfs {
  readonly cleanup: () => Promise<void>
}

const CONTROL_TOKENS = new Set(["CF_CI_CLAIM_TOKEN", "CF_CI_LEASE_TOKEN"])

/** Pulls and unpacks a single job OCI image via the control plane's OCI proxy. */
export async function ensureJobImage(ref: string, client: OciClientOptions): Promise<ServiceImage> {
  const images = await ensureServiceImages(
    [{ name: "job", ref, env: {}, command: [], readyPort: undefined, readyMillis: 0 }],
    client,
  )
  const image = images[0]
  if (image === undefined) throw new Error(`OCI image ${JSON.stringify(ref)} produced no image`)
  return image
}

/**
 * Merges the image's `Env` underneath the step's environment, never copying control tokens.
 */
export function mergeOciEnv(
  imageEnv: ReadonlyArray<string>,
  stepEnv: Readonly<Record<string, string>>,
): Record<string, string> {
  const merged: Record<string, string> = {}
  for (const entry of imageEnv) {
    const eq = entry.indexOf("=")
    if (eq <= 0) continue
    const key = entry.slice(0, eq)
    if (CONTROL_TOKENS.has(key)) continue
    merged[key] = entry.slice(eq + 1)
  }
  for (const [key, value] of Object.entries(stepEnv)) {
    if (CONTROL_TOKENS.has(key)) continue
    merged[key] = value
  }
  return merged
}

/**
 * Maps a host `cwd` inside `workdir` to `/workspace/...` inside the OCI rootfs, falling back to
 * `imageConfig.workingDir` (or `/workspace`) when `cwd` is outside `workdir`.
 */
export function mapOciWorkingDir(workdir: string, cwd: string, imageWorkingDir: string): string {
  const rel = relative(workdir, cwd)
  if (rel === "") return "/workspace"
  if (rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith("/")) {
    return posix.join("/workspace", rel.split(sep).join("/"))
  }
  return imageWorkingDir !== "" ? imageWorkingDir : "/workspace"
}

/**
 * Pure command wrapper: runs `file ...args` inside `rootfs` via `unshare --root=<rootfs> --wd=<containerCwd>`.
 */
export function wrapCommandInOciRootfs(options: WrapOciCommandOptions): OciCommand {
  const containerCwd = mapOciWorkingDir(options.workdir, options.cwd, options.imageConfig.workingDir)
  const env = mergeOciEnv(options.imageConfig.env, options.env)
  const unshare = options.unshareBin ?? findBinary("unshare") ?? "unshare"
  return {
    file: unshare,
    args: [`--root=${options.rootfs}`, `--wd=${containerCwd}`, "--", options.file, ...options.args],
    cwd: options.workdir,
    env,
  }
}

/**
 * Prepares mount points inside `rootfs` and bind-mounts `workdir` -> `<rootfs>/workspace` and
 * `hostTmpDir` -> `<rootfs>/tmp` on Linux, returning a `cleanup` handle that unmounts everything.
 */
export async function prepareOciRootfs(options: {
  readonly rootfs: string
  readonly workdir: string
  readonly hostTmpDir?: string | undefined
  readonly extraCaCert?: string | undefined
}): Promise<PreparedOciRootfs> {
  if (process.platform !== "linux") {
    throw new Error(`OCI job images require Linux namespaces, not ${process.platform}`)
  }
  const mount = findBinary("mount") ?? "mount"
  const umount = findBinary("umount") ?? "umount"
  const { rootfs, workdir } = options
  const hostTmp = options.hostTmpDir ?? "/tmp"
  const targetWorkspace = join(rootfs, "workspace")
  const targetTmp = join(rootfs, "tmp")
  const targetEtc = join(rootfs, "etc")
  const targetProc = join(rootfs, "proc")
  const targetDev = join(rootfs, "dev")
  const targetShm = join(rootfs, "dev", "shm")

  await Promise.all([
    mkdir(targetWorkspace, { recursive: true }),
    mkdir(targetTmp, { recursive: true }),
    mkdir(targetEtc, { recursive: true }),
    mkdir(targetProc, { recursive: true }),
    mkdir(targetDev, { recursive: true }),
  ])

  await copyFile("/etc/resolv.conf", join(targetEtc, "resolv.conf")).catch(() => undefined)
  await copyFile("/etc/hosts", join(targetEtc, "hosts")).catch(() => undefined)
  const caCert = options.extraCaCert ?? process.env["NODE_EXTRA_CA_CERTS"]
  if (caCert !== undefined && caCert !== "") {
    const certsDir = join(targetEtc, "ssl", "certs")
    await mkdir(certsDir, { recursive: true })
    await copyFile(caCert, join(certsDir, "cf-ci-gateway.crt")).catch(() => undefined)
  }

  const mounted: string[] = []
  const cleanup = async (): Promise<void> => {
    for (const target of [...mounted].reverse()) {
      await runOk(umount, ["-l", target])
    }
  }

  try {
    await mustRun(mount, ["--bind", workdir, targetWorkspace])
    mounted.push(targetWorkspace)
    await mustRun(mount, ["--bind", hostTmp, targetTmp])
    mounted.push(targetTmp)
    await mustRun(mount, ["-t", "proc", "proc", targetProc])
    mounted.push(targetProc)
    await mustRun(mount, ["--rbind", "/dev", targetDev])
    mounted.push(targetDev)
    await mustRun(mount, ["--make-rslave", targetDev])
    await mkdir(targetShm, { recursive: true })
    await mustRun(mount, ["-t", "tmpfs", "-o", "nosuid,nodev", "tmpfs", targetShm])
    mounted.push(targetShm)
  } catch (error) {
    await cleanup()
    throw error
  }

  return { cleanup }
}

async function mustRun(file: string, args: ReadonlyArray<string>): Promise<void> {
  const ok = await runOk(file, args)
  if (!ok) throw new Error(`OCI rootfs setup command failed: ${file} ${args.join(" ")}`)
}

function runOk(file: string, args: ReadonlyArray<string>): Promise<boolean> {
  return new Promise((resolve) => {
    let child: ChildProcess
    try {
      child = spawnGroup(file, [...args], { stdio: ["ignore", "ignore", "ignore"] })
    } catch {
      resolve(false)
      return
    }
    child.once("error", () => resolve(false))
    child.once("close", (code) => resolve(code === 0))
  })
}
