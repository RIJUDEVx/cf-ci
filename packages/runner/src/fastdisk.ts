import type { ChildProcess } from "node:child_process"
import { mkdtemp, readdir, stat, writeFile } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { spawnGroup } from "./process.ts"

/**
 * A job machine's disk is thrown away when the job ends, so writing as if it must survive a power cut only costs time.
 * Measured on standard-4 machines: buffered writes 429 → 876 MB/s with dirty pages held in memory, sequential writes
 * 616 → 1065 MB/s with root compression off, and `/tmp` in memory at about 2 GB/s.
 *
 * Only a job machine asks for this (the control plane sets `CF_CI_TUNE_DISK`); a laptop or the test suite never does.
 * Each change is best effort: one that is refused leaves that part of the machine as it was.
 * Returns whether `/tmp` is now in memory, so the runner keeps its large scratch files on the disk.
 */
export interface TuneDiskOptions {
  /** Mount tmpfs on `/tmp`. Default on; `false` skips it. */
  readonly tmpInMemory?: boolean
  /** Mount tmpfs (`size=50%,mode=0755,nosuid,nodev`) on `workdir`, preserving any existing contents. */
  readonly workspaceInMemory?: boolean
  /** Workspace to put in memory when `workspaceInMemory`. */
  readonly workdir?: string
  /** Builders are not given an in-memory workspace. */
  readonly isBuilder?: boolean
}

/** Extra per-call options on top of the `CF_CI_TUNE_DISK` gate; `tuneDisk(source)` still works. */
export async function tuneDisk(
  source: NodeJS.ProcessEnv,
  options?: TuneDiskOptions,
): Promise<{ readonly tmpInMemory: boolean; readonly workspaceInMemory: boolean }> {
  // Everything here tunes a throwaway Linux job machine; off a job machine nothing happens.
  if (process.platform !== "linux" || source["CF_CI_TUNE_DISK"] !== "1") return { tmpInMemory: false, workspaceInMemory: false }

  const [, , tmpInMemory] = await Promise.all([
    // Dirty pages stay in memory for up to an hour, until 80% of memory is dirty; writeback starts at 60%.
    Promise.all(
      Object.entries({ dirty_ratio: "80", dirty_background_ratio: "60", dirty_expire_centisecs: "360000" }).map(([name, value]) =>
        writeFile(`/proc/sys/vm/${name}`, value).catch(() => undefined),
      ),
    ),
    // New writes on the root disk are no longer compressed. What is already there stays as it is.
    run("mount", ["-o", "remount,compress=no", "/"]),
    // A quarter of memory at most, and only what is used counts. Files already in /tmp are hidden, not removed.
    // `tmpInMemory: false` skips this; callers that need scratch off memory keep the disk.
    options?.tmpInMemory === false
      ? Promise.resolve(false)
      : run("mount", ["-t", "tmpfs", "-o", "size=25%,mode=1777,nosuid,nodev", "tmpfs", "/tmp"]),
  ])

  // `/tmp` first: a workspace inside /tmp would otherwise be shadowed by it.
  const workspaceInMemory =
    options?.workspaceInMemory === true && options?.isBuilder !== true && options?.workdir !== undefined
      ? await mountWorkspaceTmpfs(options.workdir)
      : false

  return { tmpInMemory: options?.tmpInMemory === false ? false : tmpInMemory, workspaceInMemory }
}

/** tmpfs mounted over `workdir` for a workspace. */
const WORKSPACE_TMPFS_OPTIONS = "size=50%,mode=0755,nosuid,nodev"

/**
 * Mounts tmpfs (`size=50%,mode=0755,nosuid,nodev`) on `workdir`, returning true only if the mount succeeded.
 * Never loses data: a non-empty `workdir` (e.g. a restored `base` snapshot) is staged to a sibling temp dir, copied
 * back after mounting, and restored on failure; an empty or missing `workdir` is `mkdir` + `mount` in one call.
 * Best effort: any failure rolls back and returns false.
 */
async function mountWorkspaceTmpfs(workdir: string): Promise<boolean> {
  try {
    const normalized = workdir.replace(/\/+$/, "") || workdir
    const before = await stat(normalized).catch(() => undefined)
    if (before !== undefined && !before.isDirectory()) return false
    const existed = before !== undefined

    let entries: ReadonlyArray<string> = []
    if (existed) {
      const listed = await readdir(normalized).catch(() => undefined)
      // Cannot confirm it is empty; do not mount over contents we cannot see.
      if (listed === undefined) return false
      entries = listed
    }

    if (entries.length === 0) {
      // Empty (or missing): mkdir + mount in one fast call; nothing to stage.
      const mounted = await run("sh", [
        "-c",
        `mkdir -p ${shellQuote(normalized)} && mount -t tmpfs -o ${WORKSPACE_TMPFS_OPTIONS} tmpfs ${shellQuote(normalized)}`,
      ])
      if (mounted) return true
      // Roll back anything we created; nothing was mounted.
      if (!existed) await run("rmdir", [normalized])
      return false
    }

    // Non-empty (e.g. restored base snapshot): stage, mount, copy back, clean up; roll back safely on any failure.
    const stage = await mkdtemp(join(dirname(normalized), `.${basename(normalized)}.cf-ci-stage-`))
    const staged = await run("cp", ["-a", `${normalized}/.`, `${stage}/`])
    if (!staged) {
      await run("rm", ["-rf", stage])
      return false
    }
    const mounted = await run("mount", ["-t", "tmpfs", "-o", WORKSPACE_TMPFS_OPTIONS, "tmpfs", normalized])
    if (!mounted) {
      // Nothing mounted; originals untouched underneath.
      await run("rm", ["-rf", stage])
      return false
    }
    const restored = await run("cp", ["-a", `${stage}/.`, `${normalized}/`])
    if (!restored) {
      // Unmount the tmpfs to reveal the untouched originals underneath; drop the staging copy.
      await run("umount", [normalized])
      await run("rm", ["-rf", stage])
      return false
    }
    await run("rm", ["-rf", stage])
    return true
  } catch {
    return false
  }
}

/** Single-quote for `sh -c`. */
function shellQuote(arg: string): string {
  return `'${arg.replaceAll("'", `'\\''`)}'`
}

/**
 * The library that turns fsync into nothing, for the steps of a job that did not ask for `durableWrites`.
 * Found by name, so the toolchain's architecture does not matter; absent, steps keep fsync.
 */
export async function noFsyncLibrary(source: NodeJS.ProcessEnv): Promise<string | undefined> {
  if (process.platform !== "linux" || source["CF_CI_TUNE_DISK"] !== "1") return undefined
  const lib = "/usr/lib"
  const dirs = await readdir(lib).catch(() => [] as Array<string>)
  for (const dir of dirs.filter((d) => d.endsWith("-linux-gnu"))) {
    const files = await readdir(join(lib, dir)).catch(() => [] as Array<string>)
    const found = files.filter((f) => f.startsWith("libeatmydata.so")).sort((a, b) => a.length - b.length)[0]
    if (found !== undefined) return join(lib, dir, found)
  }
  return undefined
}

/**
 * Writes every dirty page to the disk. Called before the control plane snapshots this machine: a snapshot is taken of
 * the disk, and pages that are still only in memory would be missing from it. Never throws.
 */
export async function flushDisk(): Promise<void> {
  if (process.platform !== "linux") return
  await run("sync", [])
}

/** True when the command exited 0. Never throws. */
function run(file: string, args: ReadonlyArray<string>): Promise<boolean> {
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
