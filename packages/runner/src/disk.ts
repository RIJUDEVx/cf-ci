import { randomUUID } from "node:crypto"
import type { ChildProcess } from "node:child_process"
import { createWriteStream, type Dirent, type Stats } from "node:fs"
import { lstat, mkdir, readdir, rename, rm, rmdir } from "node:fs/promises"
import { basename, join } from "node:path"
import type { Writable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { createZstdCompress, createZstdDecompress, constants as zlibConstants } from "node:zlib"
import { downloadOrdered, HashCount, onPath, pipeInto, type Digest } from "./archive.ts"
import { spawnGroup, stdinOf, stdoutOf, terminateGroup } from "./process.ts"

/** Compression level for disk archives, the same as for caches and artifacts (see archive.ts). */
const LEVEL = 1
/** `CF_CI_TAR` names the tar binary where GNU tar is not `tar` (macOS developers with `gtar`): the runner itself runs on Linux, where `tar` is GNU tar. */
function tarBin(): string {
  const override = process.env["CF_CI_TAR"]
  return override === undefined || override === "" ? "tar" : override
}

const zstdBinary = onPath("zstd")

/** Fails if the process exits non-zero, with the tail of its stderr: a bare exit code never says which file tar choked on. */
function exited(child: ChildProcess, what: string): Promise<void> {
  const pieces: Buffer[] = []
  child.stderr?.on("data", (chunk: Buffer) => pieces.push(chunk))
  return new Promise((resolve, reject) => {
    child.once("error", reject)
    child.once("close", (code, signal) => {
      if (code === 0) resolve()
      else {
        const tail = Buffer.concat(pieces).toString("utf8").slice(-2000).trim()
        reject(new Error(`${what} failed: ${code === null ? `signal ${signal}` : `exit ${code}`}${tail === "" ? "" : `: ${tail}`}`))
      }
    })
  })
}

/**
 * Saves `path` (one folder, archived whole) as a zstd-compressed GNU tar at `out`: numeric owners, xattrs, ACLs,
 * hard links and devices are kept, because Docker's overlay2 needs its whiteout devices and `trusted.overlay.*`
 * xattrs back intact. Returns the sha256 and byte count of the compressed file, hashed as it is written.
 */
export async function packDisk(options: { readonly path: string; readonly out: string }): Promise<Digest> {
  // COPYFILE_DISABLE stops bsdtar (macOS) from writing `._` metadata entries beside the files: they are not the disk's.
  const env = { ...process.env, COPYFILE_DISABLE: "1" }
  const tar = spawnGroup(tarBin(), ["--create", "-f", "-", "--numeric-owner", "--xattrs", "--xattrs-include=*", "--acls", "-C", options.path, "."], {
    stdio: ["ignore", "pipe", "pipe"],
    env,
  })
  const counter = new HashCount()
  const sink = createWriteStream(options.out)
  const tarDone = exited(tar, "tar")
  if (zstdBinary) {
    const zstd = spawnGroup("zstd", ["-T0", `-${LEVEL}`, "-q", "-c"], { stdio: ["pipe", "pipe", "pipe"] })
    const zstdDone = exited(zstd, "zstd")
    pipeInto(zstd, stdoutOf(tar))
    await Promise.all([pipeline(stdoutOf(zstd), counter, sink), tarDone, zstdDone])
  } else {
    const codec = createZstdCompress({ params: { [zlibConstants.ZSTD_c_compressionLevel]: LEVEL } })
    await Promise.all([pipeline(stdoutOf(tar), codec, counter, sink), tarDone])
  }
  return counter.digest()
}

/** Empties `path` without removing it: it may be a mount point. */
async function emptyDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true })
  const entries = await readdir(path)
  await Promise.all(entries.map((entry) => rm(join(path, entry), { recursive: true, force: true })))
}

/**
 * A decompressing extractor writing into `dest`, fed by `stdin`: zstd and tar end when the stream does. `done` settles
 * when both have exited and fails if either did not; `stop` ends them early. A caller that stops feeding must call it.
 * Owners, xattrs, ACLs and devices are kept: only protected code writes these archives, so restoring devices is fine.
 */
function extractor(dest: string): { readonly stdin: Writable; readonly done: Promise<void>; readonly stop: () => void } {
  const tar = spawnGroup(tarBin(), ["--extract", "-f", "-", "--numeric-owner", "--xattrs", "--xattrs-include=*", "--acls", "--preserve-permissions", "-C", dest], {
    stdio: ["pipe", "ignore", "pipe"],
  })
  const tarDone = exited(tar, "tar")
  if (zstdBinary) {
    const zstd = spawnGroup("zstd", ["-d", "-q", "-c"], { stdio: ["pipe", "pipe", "pipe"] })
    const stdin = stdinOf(zstd)
    // Not swallowed: `writeInto` reads it. A pipe to a child that has died raises 'error' once, and an unhandled one
    // would end the runner process instead of the restore.
    stdin.on("error", () => undefined)
    pipeInto(tar, stdoutOf(zstd))
    const done = Promise.all([tarDone, exited(zstd, "zstd")]).then(() => undefined)
    done.catch(() => undefined)
    return { stdin, done, stop: () => terminateGroup(zstd) }
  }
  const decoder = createZstdDecompress()
  pipeInto(tar, decoder)
  const done = tarDone
  done.catch(() => undefined)
  return {
    stdin: decoder,
    done,
    stop: () => {
      decoder.destroy()
      terminateGroup(tar)
    },
  }
}

/** Writes `chunk` into a child's stdin, waiting for the pipe to take it: the download never runs ahead of the extractor. */
function writeInto(stdin: Writable, chunk: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    if (stdin.errored !== null) {
      reject(stdin.errored)
      return
    }
    if (stdin.destroyed || stdin.writableEnded) {
      reject(new Error("the extractor stopped before the download did"))
      return
    }
    if (stdin.write(chunk)) {
      resolve()
      return
    }
    const settle = (error?: Error): void => {
      stdin.removeListener("drain", drained)
      stdin.removeListener("error", failed)
      if (error === undefined) resolve()
      else reject(error)
    }
    const drained = (): void => settle()
    const failed = (error: Error): void => settle(error)
    stdin.once("drain", drained)
    stdin.once("error", failed)
  })
}

/**
 * Puts the verified tree at `staging`, a folder inside `path`, where `path` expects it: everything else in `path` goes,
 * then each child is renamed up (the same file system, so only metadata moves), then the staging folder itself. A
 * rename inside the target is what makes this work on a folder that is a mount point of its own.
 */
async function swapInto(staging: string, path: string): Promise<void> {
  const name = basename(staging)
  for (const entry of await readdir(path)) {
    if (entry === name) continue
    await rm(join(path, entry), { recursive: true, force: true })
  }
  for (const entry of await readdir(staging)) await rename(join(staging, entry), join(path, entry))
  await rmdir(staging)
}

/**
 * Downloads the disk generation at `url`, extracting it into a folder inside `path` as its parts arrive: the
 * decompressor reads the archive in order instead of waiting for a whole file on disk, so download and unpack overlap
 * and nothing is written twice. The sha256 is checked over exactly the bytes that were extracted; the verified tree
 * replaces `path` only then, and a mismatch or any other failure deletes it and leaves `path` empty rather than
 * half-restored. `tmp` is accepted and unused: nothing lands on disk before it is checked.
 */
export async function restoreDisk(options: { readonly url: string; readonly sha256: string; readonly path: string; readonly tmp: string }): Promise<{
  readonly bytes: number
  readonly downloadMillis: number
  readonly unpackMillis: number
}> {
  const start = performance.now()
  let downloadMillis = 0
  await mkdir(options.path, { recursive: true })
  const staging = join(options.path, `.restoring-${randomUUID()}`)
  await mkdir(staging)
  const extract = extractor(staging)
  try {
    const digest = await downloadOrdered({
      url: options.url,
      expected: options.sha256,
      write: (chunk) => writeInto(extract.stdin, chunk),
      reachedEnd: () => {
        downloadMillis = performance.now() - start
      },
    })
    extract.stdin.end()
    await extract.done
    await swapInto(staging, options.path)
    // `downloadMillis` is up to the last byte; the rest is the decompressor's and tar's tail after it, so the caller's
    // total (their sum) is the wall time even though the two overlap.
    return { bytes: digest.bytes, downloadMillis, unpackMillis: performance.now() - start - downloadMillis }
  } catch (error) {
    extract.stop()
    await extract.done.catch(() => undefined)
    await rm(staging, { recursive: true, force: true }).catch(() => undefined)
    // A failed restore must not leave a mix of old and new files behind: the next attempt starts from an empty folder.
    await emptyDir(options.path).catch(() => undefined)
    throw error
  }
}

/**
 * Whether anything under `path` (including `path` itself, so a deletion counts through its parent's new ctime) has
 * a ctime or mtime at or after `since` (minus a 2 ms allowance). The comparison is `>=`, not `>`, and not exact:
 * `since` is a millisecond epoch from `Date.now()`, while filesystem timestamps and the wall clock can disagree
 * by about a millisecond on virtualized runners (measured on GitHub's: a file created after `since` was taken
 * carried a timestamp 0.05 ms below it). A strict comparison reads such a change as unchanged and the save is
 * skipped silently. The price is a false positive only for changes in the 2 ms before `since` — for a disk that
 * means one unnecessary save, never a missed one.
 * Stops at the first hit. Links are never followed (`lstat`, and a link to a
 * directory is not a directory) and other filesystems are never entered, so a disk cannot report changes from
 * outside itself. A missing `path` never counts as changed.
 */
export async function diskChanged(path: string, sinceInput: number /* ms epoch */): Promise<boolean> {
  const since = sinceInput - 2
  let root: Stats
  try {
    root = await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
    throw error
  }
  if (root.ctimeMs >= since || root.mtimeMs >= since) return true
  const dev = root.dev
  const stack: string[] = [path]
  while (stack.length > 0) {
    const dir = stack.pop()
    if (dir === undefined) break
    let entries: Dirent[]
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      // Gone mid-walk: something changed.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true
      throw error
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      let info: Stats
      try {
        info = await lstat(full)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return true
        throw error
      }
      if (info.dev !== dev) continue
      if (info.ctimeMs >= since || info.mtimeMs >= since) return true
      if (info.isDirectory()) stack.push(full)
    }
  }
  return false
}
