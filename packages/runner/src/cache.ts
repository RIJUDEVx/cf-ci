import { constants, existsSync, type Stats } from "node:fs"
import { lstat, mkdir, open, rmdir, symlink, unlink } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join, relative, sep } from "node:path"
import { createArchive, decompressed, type Digest } from "./archive.ts"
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

/**
 * Archives the paths that exist, each under its root. A staging directory holds a symbolic link per root used, pointing at
 * the root, so `tar` names entries `w/…`, `h/…` or `a/…`. The staging directory is removed link by link, never recursively:
 * a link followed by a recursive delete would delete the workspace. Returns undefined when none of the paths exists.
 */
export async function archiveCache(options: { readonly paths: ReadonlyArray<CachePath>; readonly roots: Roots; readonly stage: string; readonly out: string }): Promise<Digest | undefined> {
  const present = options.paths.filter((path) => existsSync(path.abs))
  if (present.length === 0) return undefined
  const roots = [...new Set(present.map((path) => path.root))]
  await mkdir(options.stage, { recursive: true })
  try {
    for (const root of roots) await symlink(options.roots[root], join(options.stage, root))
    return await createArchive({ cwd: options.stage, paths: present.map((path) => `${path.root}/${path.rel}`), out: options.out })
  } finally {
    for (const root of roots) await unlink(join(options.stage, root)).catch(() => undefined)
    await rmdir(options.stage).catch(() => undefined)
  }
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
  try {
    await forEachTarEntry(stream.bytes, (entry, body) => restoreEntry(entry, body, options))
    // The archive's trailer is padding; draining it lets the decompressor finish, so its exit status can be read.
    for await (const chunk of stream.bytes) void chunk
    await stream.done
  } catch (error) {
    stream.close()
    throw error
  }
}

function refuse(reason: string): never {
  throw new Error(`cache archive refused: ${reason}`)
}

const CHUNK = 1024 * 1024

async function restoreEntry(entry: TarEntry, body: TarBody, options: { readonly roots: Roots; readonly declared: ReadonlyArray<CachePath> }): Promise<void> {
  if (entry.type === "other") refuse(`entry ${JSON.stringify(entry.name)} has type ${JSON.stringify(entry.typeflag)}, which a cache may not carry`)
  const name = entry.name.endsWith("/") ? entry.name.slice(0, -1) : entry.name
  if (name.includes("\0")) refuse("an entry name contains NUL")
  const [prefix, ...segments] = name.split("/")
  if (prefix !== "w" && prefix !== "h" && prefix !== "a") refuse(`entry ${JSON.stringify(entry.name)} names no cache root`)
  if (segments.length === 0 || segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    refuse(`entry ${JSON.stringify(entry.name)} has an empty, . or .. segment`)
  }
  const root = prefix as Root
  const dest = join(options.roots[root], ...segments)
  const owner = options.declared.find((path) => path.root === root && (dest === path.abs || dest.startsWith(path.abs + sep)))
  if (owner === undefined) refuse(`entry ${JSON.stringify(entry.name)} is outside the declared paths`)
  // Links are checked from the first component the cache owns: the workspace or home directory for those roots, the declared
  // path's own parent for an absolute one. Above that, the machine's own links (macOS's /var) are not the checkout's to refuse.
  const base = root === "a" ? dirname(owner.abs) : options.roots[root]

  if (entry.type === "directory") {
    await ensureDirectory(base, dest)
    return
  }
  if (entry.type === "symlink") {
    if (entry.linkname === "" || entry.linkname.includes("\0") || entry.linkname.startsWith("/")) refuse(`symbolic link ${JSON.stringify(entry.name)} has an absolute or empty target`)
    const target = join(dirname(dest), entry.linkname)
    if (target !== owner.abs && !target.startsWith(owner.abs + sep)) refuse(`symbolic link ${JSON.stringify(entry.name)} points outside its declared path`)
    await ensureDirectory(base, dirname(dest))
    await replaceEntry(dest, entry.name)
    await symlink(entry.linkname, dest)
    return
  }
  // A regular file.
  await ensureDirectory(base, dirname(dest))
  await replaceEntry(dest, entry.name)
  const handle = await open(dest, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, (entry.mode & 0o777) | 0o600)
  try {
    while (body.remaining > 0) {
      const chunk = await body.take(CHUNK)
      let offset = 0
      while (offset < chunk.length) {
        const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset)
        offset += bytesWritten
      }
    }
  } finally {
    await handle.close()
  }
}

/** Removes what is at `dest` so a new entry can take its place. A directory is refused; a file or a link is unlinked, never followed. */
async function replaceEntry(dest: string, name: string): Promise<void> {
  const existing = await lstatOrUndefined(dest)
  if (existing === undefined) return
  if (existing.isDirectory()) refuse(`entry ${JSON.stringify(name)} would replace a directory`)
  await unlink(dest)
}

/** Creates `dir` and its missing parents below `base`. Every component that exists must be a real directory. */
async function ensureDirectory(base: string, dir: string): Promise<void> {
  // `base` comes from the plan's declared path, never from the archive. On a fresh disk its parents may not exist.
  await mkdir(base, { recursive: true })
  let current = base
  for (const part of relative(base, dir).split(sep).filter((segment) => segment !== "")) {
    current = join(current, part)
    const info = await lstatOrUndefined(current)
    if (info === undefined) {
      await mkdir(current)
    } else if (info.isSymbolicLink()) {
      refuse(`${relative(base, current)} is a symbolic link; nothing is written through it`)
    } else if (!info.isDirectory()) {
      refuse(`${relative(base, current)} is not a directory`)
    }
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
