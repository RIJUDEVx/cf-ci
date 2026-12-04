import { constants, existsSync, type Stats } from "node:fs"
import { lstat, mkdir, open, readdir, readlink, rm, rmdir, symlink, unlink, type FileHandle } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join, relative, sep } from "node:path"
import { PassThrough } from "node:stream"
import {
  availableMemoryBytes,
  createArchive,
  createArchiveToMemoryOrFile,
  decompressed,
  decompressStream,
  downloadOrdered,
  type Digest,
  type UploadSource,
} from "./archive.ts"
import { forEachTarEntry, type TarBody, type TarEntry } from "./tar.ts"

/**
 * Cache paths. A declared path is one of three forms, and an archive stores each under the root it came from, so the same
 * declaration restores to the same place on any runner:
 *   `w/<rel>`  a path relative to the workspace (`node_modules/.cache`)
 *   `h/<rel>`  a path under the home directory, declared as `~/<rel>` (`~/.cache/turbo`)
 *   `a/<rel>`  an absolute path, declared with its leading `/` (`/root/.cache/turbo`)
 * A path that climbs out with `..` is refused, as is one that names its root itself.
 */
export type Root = "w" | "h" | "a"
export type Roots = Readonly<Record<Root, string>>

export interface CachePath {
  readonly root: Root
  /** Normalised, with no leading or trailing `/`, no `.`, no `..`. Never empty. */
  readonly rel: string
  /** Where the path is on this runner. */
  readonly abs: string
}

/** The roots a cache resolves against: the workspace, the home directory, and the file system root. */
export function cacheRoots(workdir: string, home: string = process.env["HOME"] ?? homedir()): Roots {
  return { w: workdir, h: home, a: "/" }
}

export function resolveCachePath(declared: string, roots: Roots): CachePath {
  if (declared === "" || declared.includes("\0")) throw new Error(`cache path ${JSON.stringify(declared)} is not a path`)
  let root: Root = "w"
  let rest = declared
  if (declared === "~" || declared.startsWith("~/")) {
    if (declared === "~") throw new Error(`cache path "~" names the home directory itself`)
    root = "h"
    rest = declared.slice(2)
  } else if (declared.startsWith("/")) {
    root = "a"
    rest = declared.slice(1)
  }
  const segments = rest.split("/").filter((segment) => segment !== "" && segment !== ".")
  if (segments.includes("..")) throw new Error(`cache path ${JSON.stringify(declared)} climbs out of its root with ..`)
  if (segments.length === 0) throw new Error(`cache path ${JSON.stringify(declared)} names its root itself`)
  const rel = segments.join("/")
  return { root, rel, abs: join(roots[root], rel) }
}

async function withRootStage<T>(
  paths: ReadonlyArray<CachePath>,
  roots: Roots,
  stage: string,
  run: () => Promise<T>,
): Promise<T> {
  const usedRoots = [...new Set(paths.map((path) => path.root))]
  await mkdir(stage, { recursive: true })
  try {
    for (const root of usedRoots) await symlink(roots[root], join(stage, root))
    return await run()
  } finally {
    for (const root of usedRoots) await unlink(join(stage, root)).catch(() => undefined)
    await rmdir(stage).catch(() => undefined)
  }
}

/**
 * Archives the paths that exist, each under its root. A staging directory holds a symbolic link per root used, pointing at
 * the root, so `tar` names entries `w/…`, `h/…` or `a/…`. The staging directory is removed link by link, never recursively:
 * a link followed by a recursive delete would delete the workspace. Returns undefined when none of the paths exists.
 */
export async function archiveCache(options: { readonly paths: ReadonlyArray<CachePath>; readonly roots: Roots; readonly stage: string; readonly out: string }): Promise<Digest | undefined> {
  const present = options.paths.filter((path) => existsSync(path.abs))
  if (present.length === 0) return undefined
  return await withRootStage(present, options.roots, options.stage, () =>
    createArchive({ cwd: options.stage, paths: present.map((path) => `${path.root}/${path.rel}`), out: options.out }),
  )
}

export interface CacheTreeEntry {
  readonly type: "file" | "directory" | "symlink"
  readonly size: number
  readonly mtimeMs: number
  readonly mode: number
  readonly target?: string
}

export interface CacheTreeSnapshot {
  readonly entries: Readonly<Record<string, CacheTreeEntry>>
  readonly totalBytes: number
  readonly fileCount: number
}

export interface CacheTreeDiff {
  readonly unchanged: boolean
  readonly changedPaths: ReadonlyArray<string>
  readonly deleted: ReadonlyArray<string>
  readonly changedBytes: number
}

export interface DeltaFromOptions {
  readonly hitSha256: string
  readonly hitSnapshot: CacheTreeSnapshot
  readonly chainDepth: number
}

export type SmartArchiveResult =
  | { readonly kind: "unchanged" }
  | {
      readonly kind: "full"
      readonly source: UploadSource
      readonly sha256: string
      readonly bytes: number
      readonly snapshot: CacheTreeSnapshot
    }
  | {
      readonly kind: "delta"
      readonly source: UploadSource
      readonly sha256: string
      readonly bytes: number
      readonly baseSha256: string
      readonly chainDepth: number
      readonly deleted: ReadonlyArray<string>
      readonly snapshot: CacheTreeSnapshot
    }

const STAT_CONCURRENCY = 32
const MAX_DELTA_CHAIN = 8

/** Checks `target` under `base` with `lstat` on every intermediate segment, never following symlinks. */
async function safeLstatTarget(base: string, target: string): Promise<Stats | undefined> {
  const rel = relative(base, target)
  const segments = rel === "" ? [] : rel.split(sep).filter((s) => s !== "" && s !== ".")
  let current = base
  for (let index = 0; index < segments.length; index++) {
    current = join(current, segments[index] as string)
    const info = await lstatOrUndefined(current)
    if (info === undefined) return undefined
    const isLast = index === segments.length - 1
    if (!isLast && info.isSymbolicLink()) return undefined
    if (isLast) return info
  }
  return await lstatOrUndefined(base)
}

/**
 * Fast `lstat` walk of `paths` under `roots`, recording deterministic archive-relative paths (`w/...`, `h/...`, `a/...`).
 * Skips missing paths/roots safely and never follows symlinks outside `roots`.
 */
export async function snapshotCachePaths(paths: ReadonlyArray<CachePath>, roots: Roots): Promise<CacheTreeSnapshot> {
  const collected = new Map<string, CacheTreeEntry>()
  let totalBytes = 0
  let fileCount = 0

  const record = async (relKey: string, absPath: string, info: Stats): Promise<string | undefined> => {
    const mode = info.mode & 0o7777
    if (info.isSymbolicLink()) {
      try {
        const target = await readlink(absPath)
        collected.set(relKey, { type: "symlink", size: info.size, mtimeMs: info.mtimeMs, mode, target })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
        throw error
      }
      return undefined
    }
    if (info.isFile()) {
      collected.set(relKey, { type: "file", size: info.size, mtimeMs: info.mtimeMs, mode })
      totalBytes += info.size
      fileCount += 1
      return undefined
    }
    if (info.isDirectory()) {
      collected.set(relKey, { type: "directory", size: 0, mtimeMs: info.mtimeMs, mode })
      return absPath
    }
    return undefined
  }

  const walkDir = async (dirRel: string, dirAbs: string): Promise<void> => {
    const queue: Array<{ readonly rel: string; readonly abs: string }> = [{ rel: dirRel, abs: dirAbs }]
    while (queue.length > 0) {
      const current = queue.pop()
      if (current === undefined) break
      let names: string[]
      try {
        names = await readdir(current.abs)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue
        throw error
      }
      for (let offset = 0; offset < names.length; offset += STAT_CONCURRENCY) {
        const batch = names.slice(offset, offset + STAT_CONCURRENCY)
        await Promise.all(
          batch.map(async (name) => {
            const childAbs = join(current.abs, name)
            const childRel = `${current.rel}/${name}`
            const info = await lstatOrUndefined(childAbs)
            if (info === undefined) return
            const subDir = await record(childRel, childAbs, info)
            if (subDir !== undefined) queue.push({ rel: childRel, abs: subDir })
          }),
        )
      }
    }
  }

  for (const path of paths) {
    const base = path.root === "a" ? dirname(path.abs) : roots[path.root]
    const info = await safeLstatTarget(base, path.abs)
    if (info === undefined) continue
    const rootRel = `${path.root}/${path.rel}`
    const subDir = await record(rootRel, path.abs, info)
    if (subDir !== undefined) await walkDir(rootRel, subDir)
  }

  const entries: Record<string, CacheTreeEntry> = {}
  for (const key of [...collected.keys()].sort()) {
    const value = collected.get(key)
    if (value !== undefined) entries[key] = value
  }
  return { entries, totalBytes, fileCount }
}

function isSafeArchiveRelPath(path: string): boolean {
  if (path === "" || path.includes("\0") || path.startsWith("/") || path.endsWith("/")) return false
  const [prefix, ...segments] = path.split("/")
  if (prefix !== "w" && prefix !== "h" && prefix !== "a") return false
  return segments.length > 0 && !segments.some((segment) => segment === "" || segment === "." || segment === "..")
}

function entryChanged(before: CacheTreeEntry, after: CacheTreeEntry): boolean {
  if (before.type !== after.type || before.mode !== after.mode) return true
  if (after.type === "file") return before.size !== after.size || before.mtimeMs !== after.mtimeMs
  if (after.type === "symlink") return before.target !== after.target
  return false
}

/**
 * Computes a deterministic diff between `before` and `after` snapshots.
 * All returned paths are sanitized archive-relative paths without `..`.
 */
export function diffCacheSnapshots(before: CacheTreeSnapshot, after: CacheTreeSnapshot): CacheTreeDiff {
  const changedPaths: string[] = []
  const deleted: string[] = []
  let changedBytes = 0

  for (const [path, afterEntry] of Object.entries(after.entries)) {
    if (!isSafeArchiveRelPath(path)) continue
    const beforeEntry = before.entries[path]
    if (beforeEntry === undefined) {
      changedPaths.push(path)
      if (afterEntry.type === "file") changedBytes += afterEntry.size
      continue
    }
    if (entryChanged(beforeEntry, afterEntry)) {
      if (beforeEntry.type === "directory" && afterEntry.type !== "directory") deleted.push(path)
      changedPaths.push(path)
      if (afterEntry.type === "file") changedBytes += afterEntry.size
    }
  }

  for (const path of Object.keys(before.entries)) {
    if (!isSafeArchiveRelPath(path)) continue
    if (after.entries[path] === undefined) deleted.push(path)
  }

  changedPaths.sort()
  deleted.sort()
  return {
    unchanged: changedPaths.length === 0 && deleted.length === 0,
    changedPaths,
    deleted,
    changedBytes,
  }
}

/**
 * Smart cache archiver: skips unchanged caches, creates `--no-recursion` delta layers when worthwhile,
 * and packs into memory up to `memoryBudgetBytes` before spilling to `out`.
 */
export async function archiveCacheSmart(options: {
  readonly paths: ReadonlyArray<CachePath>
  readonly roots: Roots
  readonly stage: string
  readonly out: string
  readonly memoryBudgetBytes?: number
  readonly deltaFrom?: DeltaFromOptions
  readonly captureSnapshot?: boolean
}): Promise<SmartArchiveResult | undefined> {
  const present = options.paths.filter((path) => existsSync(path.abs))
  if (present.length === 0 && options.deltaFrom === undefined) return undefined

  const shouldSnapshot = options.deltaFrom !== undefined || options.captureSnapshot !== false
  let after: CacheTreeSnapshot
  if (shouldSnapshot) {
    after = await snapshotCachePaths(options.paths, options.roots)
    if (after.fileCount === 0 && Object.keys(after.entries).length === 0 && options.deltaFrom === undefined) return undefined
  } else {
    let anyTarget = false
    for (const path of present) {
      const base = path.root === "a" ? dirname(path.abs) : options.roots[path.root]
      if ((await safeLstatTarget(base, path.abs)) !== undefined) {
        anyTarget = true
        break
      }
    }
    if (!anyTarget) return undefined
    after = { entries: {}, totalBytes: 0, fileCount: 0 }
  }

  const memoryBudgetBytes = options.memoryBudgetBytes ?? Math.min(1536 * 1024 * 1024, Math.floor(availableMemoryBytes() / 3))

  if (options.deltaFrom !== undefined) {
    const diff = diffCacheSnapshots(options.deltaFrom.hitSnapshot, after)
    if (diff.unchanged) return { kind: "unchanged" }

    const nextDepth = options.deltaFrom.chainDepth + 1
    const baseBytes = options.deltaFrom.hitSnapshot.totalBytes
    const baseFiles = options.deltaFrom.hitSnapshot.fileCount
    const changedFiles = diff.changedPaths.filter((p) => after.entries[p]?.type === "file").length
    const worthwhile =
      options.deltaFrom.chainDepth < MAX_DELTA_CHAIN - 1 &&
      nextDepth <= MAX_DELTA_CHAIN &&
      ((baseBytes > 0 && diff.changedBytes <= baseBytes * 0.5) ||
        (baseFiles > 0 && changedFiles <= baseFiles * 0.5) ||
        (baseBytes === 0 && baseFiles === 0))

    if (worthwhile) {
      const stagePaths = options.paths.filter((p) =>
        diff.changedPaths.some((changed) => changed === `${p.root}/${p.rel}` || changed.startsWith(`${p.root}/${p.rel}/`)),
      )
      const packed = await withRootStage(stagePaths.length > 0 ? stagePaths : present, options.roots, options.stage, () =>
        createArchiveToMemoryOrFile({
          cwd: options.stage,
          paths: diff.changedPaths,
          out: options.out,
          memoryBudgetBytes,
          noRecursion: true,
        }),
      )
      return {
        kind: "delta",
        source: packed.source,
        sha256: packed.sha256,
        bytes: packed.bytes,
        baseSha256: options.deltaFrom.hitSha256,
        chainDepth: nextDepth,
        deleted: diff.deleted,
        snapshot: after,
      }
    }
  }

  if (present.length === 0) return undefined
  const packed = await withRootStage(present, options.roots, options.stage, () =>
    createArchiveToMemoryOrFile({
      cwd: options.stage,
      paths: present.map((path) => `${path.root}/${path.rel}`),
      out: options.out,
      memoryBudgetBytes,
    }),
  )
  return {
    kind: "full",
    source: packed.source,
    sha256: packed.sha256,
    bytes: packed.bytes,
    snapshot: after,
  }
}

export interface RestoreStats {
  readonly files: number
  readonly bytes: number
}

/**
 * Restores a decompressed tar stream into `options.roots`, enforcing all path/symlink/type safety checks.
 */
export async function restoreCacheStream(options: {
  readonly bytes: AsyncIterable<Uint8Array>
  readonly roots: Roots
  readonly declared: ReadonlyArray<CachePath>
  readonly done?: Promise<void>
  readonly close?: () => void
}): Promise<RestoreStats> {
  // Directories this restore verified or created: nothing the restore does removes one or turns one into something
  // else (replacing a directory is refused), so a verified directory is still one for every later entry.
  const known = new Set<string>()
  // Small-file writes in flight, each already opened in archive order. Bounded so buffered bodies stay small; the
  // pool never touches a path, only a handle, so a link a later entry plants cannot divert a write already queued.
  const inFlight = new Set<Promise<void>>()
  let writeError: unknown
  let files = 0
  let bytes = 0

  const flushInFlight = async (): Promise<void> => {
    if (inFlight.size > 0) await Promise.all([...inFlight])
    if (writeError !== undefined) throw writeError
  }

  const enqueue = async (handle: FileHandle, data: Buffer): Promise<void> => {
    while (inFlight.size >= FILE_WRITES) await Promise.race(inFlight)
    const tracked = writeBuffered(handle, data).then(
      () => {
        inFlight.delete(tracked)
      },
      (error: unknown) => {
        writeError ??= error
        inFlight.delete(tracked)
      },
    )
    inFlight.add(tracked)
  }

  try {
    await forEachTarEntry(options.bytes, async (entry, body) => {
      if (entry.type === "directory") await flushInFlight()
      await restoreEntry(entry, body, options, known, enqueue)
      if (entry.type === "file") {
        files += 1
        bytes += entry.size
      }
    })
    // The archive's trailer is padding; draining it lets the decompressor finish, so its exit status can be read.
    for await (const chunk of options.bytes) void chunk
    if (options.done !== undefined) await options.done
  } catch (error) {
    options.close?.()
    // Entries before the refused one stay written, as in a sequential restore: their writes are all inside declared
    // paths, so they finish before the refusal is reported.
    await Promise.all(inFlight)
    throw error
  }
  await flushInFlight()
  return { files, bytes }
}

/**
 * Restores an archive made by archiveCache. Each entry is checked before anything is written:
 *  - its name starts with a root, and no segment is empty, `.` or `..`;
 *  - it lands inside one of the declared paths of this cache, under the same root;
 *  - no existing component between the root and the entry is a symbolic link: nothing is written through a link, whether the
 *    link came from the checkout or from this archive. A link is replaced, not followed;
 *  - a symbolic link's target stays inside the declared path it sits in, and is relative;
 *  - only regular files, directories and symbolic links are restored: a hard link or a device is refused.
 * The first refused entry ends the restore with an error; entries before it stay written, all inside declared paths.
 */
export async function restoreCache(options: { readonly file: string; readonly roots: Roots; readonly declared: ReadonlyArray<CachePath> }): Promise<void> {
  const stream = decompressed(options.file)
  await restoreCacheStream({
    bytes: stream.bytes,
    roots: options.roots,
    declared: options.declared,
    done: stream.done,
    close: stream.close,
  })
}

export interface CacheLayer {
  readonly url: string
  readonly sha256: string
  readonly bytes?: number | undefined
  readonly deleted?: ReadonlyArray<string> | undefined
}

export type LayerDownloader = (
  layer: CacheLayer,
  write: (chunk: Buffer) => Promise<void>,
  signal?: AbortSignal,
) => Promise<Digest>

function writeIntoStream(stream: PassThrough, chunk: Buffer): Promise<void> {
  if (stream.write(chunk)) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const onDrain = (): void => {
      cleanup()
      resolve()
    }
    const onError = (error: Error): void => {
      cleanup()
      reject(error)
    }
    const cleanup = (): void => {
      stream.removeListener("drain", onDrain)
      stream.removeListener("error", onError)
    }
    stream.once("drain", onDrain)
    stream.once("error", onError)
  })
}

async function deleteEntrySafely(rawPath: string, roots: Roots, declared: ReadonlyArray<CachePath>): Promise<void> {
  const { dest, base } = validateEntryPath(rawPath, roots, declared)
  const parent = dirname(dest)
  const rel = relative(base, parent)
  let current = base
  for (const part of rel === "" ? [] : rel.split(sep).filter((segment) => segment !== "")) {
    current = join(current, part)
    const info = await lstatOrUndefined(current)
    if (info === undefined) return
    if (info.isSymbolicLink()) refuse(`${relative(base, current)} is a symbolic link; nothing is deleted through it`)
    if (!info.isDirectory()) return
  }
  await rm(dest, { recursive: true, force: true })
}

/**
 * Restores 1-N cache layers in order (`layers[0]..layers[n-1]`), applying any `layer.deleted` removals safely
 * inside `roots` before streaming and extracting that layer's overlay via `restoreCacheStream`.
 */
export async function restoreCacheLayers(options: {
  readonly layers: ReadonlyArray<CacheLayer>
  readonly roots: Roots
  readonly declared: ReadonlyArray<CachePath>
  readonly downloader?: LayerDownloader
  readonly signal?: AbortSignal
  readonly captureSnapshot?: boolean
}): Promise<{
  readonly snapshot: CacheTreeSnapshot
  readonly restoredFiles: number
  readonly restoredBytes: number
}> {
  const download: LayerDownloader =
    options.downloader ??
    ((layer, write, signal) =>
      downloadOrdered({
        url: layer.url,
        expected: layer.sha256,
        write,
        partBytes: 4 * 1024 * 1024,
        ...(signal !== undefined ? { signal } : {}),
      }))

  let restoredFiles = 0
  let restoredBytes = 0

  for (const layer of options.layers) {
    if (options.signal?.aborted) throw options.signal.reason
    for (const deletedPath of layer.deleted ?? []) {
      await deleteEntrySafely(deletedPath, options.roots, options.declared)
    }
    const compressed = new PassThrough({ highWaterMark: 32 * 1024 * 1024 })
    const decompressedStream = decompressStream(compressed)
    const downloading = download(layer, (chunk) => writeIntoStream(compressed, chunk), options.signal).then(
      (digest) => {
        compressed.end()
        return digest
      },
      (error: unknown) => {
        compressed.destroy(error instanceof Error ? error : new Error(String(error)))
        throw error
      },
    )
    const extracting = restoreCacheStream({
      bytes: decompressedStream.bytes,
      roots: options.roots,
      declared: options.declared,
      done: decompressedStream.done,
      close: decompressedStream.close,
    })
    const [, stats] = await Promise.all([downloading, extracting])
    restoredFiles += stats.files
    restoredBytes += stats.bytes
  }

  const snapshot =
    options.captureSnapshot === false
      ? { entries: {}, totalBytes: restoredBytes, fileCount: restoredFiles }
      : await snapshotCachePaths(options.declared, options.roots)
  return { snapshot, restoredFiles, restoredBytes }
}

function validateEntryPath(
  rawName: string,
  roots: Roots,
  declared: ReadonlyArray<CachePath>,
): { readonly root: Root; readonly dest: string; readonly owner: CachePath; readonly base: string } {
  const name = rawName.endsWith("/") ? rawName.slice(0, -1) : rawName
  if (name.includes("\0")) refuse("an entry name contains NUL")
  const [prefix, ...segments] = name.split("/")
  if (prefix !== "w" && prefix !== "h" && prefix !== "a") refuse(`entry ${JSON.stringify(rawName)} names no cache root`)
  if (segments.length === 0 || segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    refuse(`entry ${JSON.stringify(rawName)} has an empty, . or .. segment`)
  }
  const root = prefix as Root
  const dest = join(roots[root], ...segments)
  const owner = declared.find((path) => path.root === root && (dest === path.abs || dest.startsWith(path.abs + sep)))
  if (owner === undefined) refuse(`entry ${JSON.stringify(rawName)} is outside the declared paths`)
  const base = root === "a" ? dirname(owner.abs) : roots[root]
  return { root, dest, owner, base }
}

function refuse(reason: string): never {
  throw new Error(`cache archive refused: ${reason}`)
}

const CHUNK = 1024 * 1024
/** Bodies this size or smaller are buffered and their writes overlap later entries; larger ones stream. */
const SMALL_FILE = 1024 * 1024
/** Small-file writes in flight at once: enough to keep the file system busy, few enough to bound memory. */
const FILE_WRITES = 16
/** Bytes gathered before one `writev`: fewer system calls, without copying the chunks together. */
const GATHER = 1024 * 1024

async function restoreEntry(
  entry: TarEntry,
  body: TarBody,
  options: { readonly roots: Roots; readonly declared: ReadonlyArray<CachePath> },
  known: Set<string>,
  enqueue: (handle: FileHandle, data: Buffer) => Promise<void>,
): Promise<void> {
  if (entry.type === "other") refuse(`entry ${JSON.stringify(entry.name)} has type ${JSON.stringify(entry.typeflag)}, which a cache may not carry`)
  // Links are checked from the first component the cache owns: the workspace or home directory for those roots, the declared
  // path's own parent for an absolute one. Above that, the machine's own links (macOS's /var) are not the checkout's to refuse.
  const { dest, owner, base } = validateEntryPath(entry.name, options.roots, options.declared)

  if (entry.type === "directory") {
    await ensureDirectory(base, dest, known)
    return
  }
  if (entry.type === "symlink") {
    if (entry.linkname === "" || entry.linkname.includes("\0") || entry.linkname.startsWith("/")) refuse(`symbolic link ${JSON.stringify(entry.name)} has an absolute or empty target`)
    const target = join(dirname(dest), entry.linkname)
    if (target !== owner.abs && !target.startsWith(owner.abs + sep)) refuse(`symbolic link ${JSON.stringify(entry.name)} points outside its declared path`)
    await ensureDirectory(base, dirname(dest), known)
    await replaceEntry(dest, entry.name)
    await symlink(entry.linkname, dest)
    return
  }
  // A regular file. The open happens here, in archive order, so a pooled write below holds a handle to the
  // file the checks approved: a link an entry after this one plants cannot divert it.
  await ensureDirectory(base, dirname(dest), known)
  const mode = (entry.mode & 0o777) | 0o600
  if (entry.size <= SMALL_FILE) {
    const parts: Buffer[] = []
    while (body.remaining > 0) parts.push(await body.take(Math.min(CHUNK, body.remaining)))
    await enqueue(await openNew(dest, entry.name, mode), Buffer.concat(parts))
    return
  }
  const handle = await openNew(dest, entry.name, mode)
  try {
    let pending: Buffer[] = []
    let pendingBytes = 0
    while (body.remaining > 0) {
      const chunk = await body.take(Math.min(CHUNK, body.remaining))
      pending.push(chunk)
      pendingBytes += chunk.length
      if (body.remaining === 0 || pendingBytes >= GATHER) {
        await writeBuffers(handle, pending)
        pending = []
        pendingBytes = 0
      }
    }
  } finally {
    await handle.close()
  }
}

/** Writes one small file's body and closes it. A failure is reported by the restore, not by the pool. */
async function writeBuffered(handle: FileHandle, data: Buffer): Promise<void> {
  try {
    // An empty file has no body to write: opening it created it.
    if (data.length > 0) await writeBuffers(handle, [data])
  } finally {
    await handle.close()
  }
}

/** Writes every buffer through `handle` with one `writev` at a time, continued past short writes. */
async function writeBuffers(handle: FileHandle, buffers: ReadonlyArray<Buffer>): Promise<void> {
  let index = 0
  let offset = 0
  while (index < buffers.length) {
    const { bytesWritten } = await handle.writev([(buffers[index] as Buffer).subarray(offset), ...buffers.slice(index + 1)])
    if (bytesWritten === 0) throw new Error("cache restore stalled writing its archive")
    let left = bytesWritten
    while (left > 0) {
      const piece = (buffers[index] as Buffer).length - offset
      if (left < piece) {
        offset += left
        break
      }
      left -= piece
      index += 1
      offset = 0
    }
  }
}

/**
 * Opens `dest` for a new entry, `O_EXCL` so an existing link is never followed. The common case, nothing already
 * there, opens at once; otherwise whatever is there is removed first, or a directory refuses the entry.
 */
async function openNew(dest: string, name: string, mode: number): Promise<FileHandle> {
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL
  try {
    return await open(dest, flags, mode)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
  }
  await replaceEntry(dest, name)
  return await open(dest, flags, mode)
}

/** Removes what is at `dest` so a new entry can take its place. A directory is refused; a file or a link is unlinked, never followed. */
async function replaceEntry(dest: string, name: string): Promise<void> {
  const existing = await lstatOrUndefined(dest)
  if (existing === undefined) return
  if (existing.isDirectory()) refuse(`entry ${JSON.stringify(name)} would replace a directory`)
  await unlink(dest)
}

/** Creates `dir` and its missing parents below `base`. Every component that exists must be a real directory. */
async function ensureDirectory(base: string, dir: string, known: Set<string>): Promise<void> {
  // `base` comes from the plan's declared path, never from the archive. On a fresh disk its parents may not exist.
  // It is created once per restore: nothing the restore does removes it, and the archive never names it.
  if (!known.has(base)) {
    await mkdir(base, { recursive: true })
    known.add(base)
  }
  let current = base
  for (const part of relative(base, dir).split(sep).filter((segment) => segment !== "")) {
    current = join(current, part)
    if (known.has(current)) continue
    const info = await lstatOrUndefined(current)
    if (info === undefined) {
      await mkdir(current)
    } else if (info.isSymbolicLink()) {
      refuse(`${relative(base, current)} is a symbolic link; nothing is written through it`)
    } else if (!info.isDirectory()) {
      refuse(`${relative(base, current)} is not a directory`)
    }
    known.add(current)
  }
}

async function lstatOrUndefined(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }
}
