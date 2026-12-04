/**
 * Applies OCI layer tarballs onto a root filesystem, in order. Layers are `tar`, `tar+gzip` or `tar+zstd`
 * (sniffed, not trusted from the media type). Regular files, directories, symbolic links, hard links and
 * FIFOs are applied; whiteouts (`.wh.<name>`) remove what lower layers left, and `.wh..wh..opq` makes a
 * directory opaque. Character and block devices are ignored: a service never needs them, and creating
 * them would hand out the host's devices. Numeric owners and full modes (setuid included) are applied.
 *
 * Security: nothing in a layer is written outside the rootfs. `..` in a name is refused, links are resolved inside
 * the rootfs (see `scoped`), and files are created with `O_EXCL | O_NOFOLLOW`. A failed unpack is never marked done.
 */
import { constants, createReadStream } from "node:fs"
import { chmod, lchown, lstat, mkdir, open, readdir, readlink, rm, symlink, unlink, link } from "node:fs/promises"
import { dirname, join } from "node:path"
import { createGunzip, createZstdDecompress } from "node:zlib"

export interface LayerEntry {
  readonly type: "file" | "directory" | "symlink" | "hardlink" | "skipped"
  /** The raw typeflag byte, for messages (`3` for a character device, …). */
  readonly typeflag: string
  readonly name: string
  readonly linkname: string
  readonly mode: number
  readonly uid: number
  readonly gid: number
  readonly size: number
}

export interface LayerBody {
  take(max: number): Promise<Buffer>
  readonly remaining: number
}

type LayerVisitor = (entry: LayerEntry, body: LayerBody) => Promise<void>

const BLOCK = 512
const CHUNK = 1024 * 1024
const GZIP_MAGIC = Buffer.from([0x1f, 0x8b])
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

class Bytes {
  readonly #iterator: AsyncIterator<Uint8Array>
  #pending: Buffer = Buffer.alloc(0)

  constructor(source: AsyncIterable<Uint8Array>) {
    this.#iterator = source[Symbol.asyncIterator]()
  }

  async take(max: number): Promise<Buffer> {
    while (this.#pending.length === 0) {
      const next = await this.#iterator.next()
      if (next.done === true) return Buffer.alloc(0)
      this.#pending = Buffer.from(next.value.buffer, next.value.byteOffset, next.value.byteLength)
    }
    const out = this.#pending.subarray(0, max)
    this.#pending = this.#pending.subarray(out.length)
    return out
  }

  /** Exactly `length` bytes; null at a clean end of stream, an error on a short read. */
  async exact(length: number): Promise<Buffer | null> {
    const parts: Buffer[] = []
    let got = 0
    while (got < length) {
      const part = await this.take(length - got)
      if (part.length === 0) {
        if (got === 0) return null
        throw new Error("layer archive is truncated")
      }
      parts.push(part)
      got += part.length
    }
    return Buffer.concat(parts)
  }
}

class EntryBody implements LayerBody {
  readonly #bytes: Bytes
  #remaining: number

  constructor(bytes: Bytes, size: number) {
    this.#bytes = bytes
    this.#remaining = size
  }

  get remaining(): number {
    return this.#remaining
  }

  async take(max: number): Promise<Buffer> {
    const want = Math.min(max, this.#remaining, CHUNK)
    if (want === 0) return Buffer.alloc(0)
    const part = await this.#bytes.take(want)
    if (part.length === 0) throw new Error("layer archive is truncated inside an entry")
    this.#remaining -= part.length
    return part
  }
}

const field = (header: Buffer, start: number, length: number): string => {
  const slice = header.subarray(start, start + length)
  const nul = slice.indexOf(0)
  return (nul === -1 ? slice : slice.subarray(0, nul)).toString("utf8")
}

function numeric(bytes: Buffer, what: string): number {
  if (((bytes[0] ?? 0) & 0x80) !== 0) {
    let value = (bytes[0] ?? 0) & 0x7f
    for (const byte of bytes.subarray(1)) value = value * 256 + byte
    return value
  }
  const text = field(bytes, 0, bytes.length).trim()
  if (text === "") return 0
  if (!/^[0-7]+$/.test(text)) throw new Error(`layer tar header has a malformed numeric field (${what})`)
  return Number.parseInt(text, 8)
}

function checksumOk(header: Buffer): boolean {
  let sum = 0
  for (let index = 0; index < BLOCK; index++) sum += index >= 148 && index < 156 ? 0x20 : (header[index] ?? 0)
  return sum === numeric(header.subarray(148, 156), "checksum")
}

function paxRecords(body: Buffer): Record<string, string> {
  const records: Record<string, string> = {}
  let at = 0
  while (at < body.length) {
    const space = body.indexOf(0x20, at)
    const length = space === -1 ? Number.NaN : Number(body.subarray(at, space).toString("ascii"))
    if (!Number.isSafeInteger(length) || length <= 0 || at + length > body.length) throw new Error("layer pax record is malformed")
    const text = body.subarray(space + 1, at + length - 1).toString("utf8")
    const equals = text.indexOf("=")
    if (equals === -1) throw new Error("layer pax record has no key")
    records[text.slice(0, equals)] = text.slice(equals + 1)
    at += length
  }
  return records
}

/** Every visitor must read the body to its end; the reader skips whatever is left. */
async function forEachLayerEntry(source: AsyncIterable<Uint8Array>, visit: LayerVisitor): Promise<void> {
  const bytes = new Bytes(source)
  let overridePath: string | undefined
  let overrideLink: string | undefined
  let overrideSize: number | undefined
  for (;;) {
    const header = await bytes.exact(BLOCK)
    if (header === null) return
    if (header.every((byte) => byte === 0)) return
    if (!checksumOk(header)) throw new Error("layer tar header checksum does not match")

    const typeflag = String.fromCharCode(header[156] ?? 0)
    const headerSize = numeric(header.subarray(124, 136), "size")
    const extension = typeflag === "x" || typeflag === "g" || typeflag === "L" || typeflag === "K"
    const size = extension ? headerSize : (overrideSize ?? headerSize)
    const padded = Math.ceil(size / BLOCK) * BLOCK
    let name = field(header, 0, 100)
    if (field(header, 257, 6) === "ustar") {
      const prefix = field(header, 345, 155)
      if (prefix !== "") name = `${prefix}/${name}`
    }
    const linkname = field(header, 157, 100)

    if (extension) {
      const record = await bytes.exact(padded)
      if (record === null) throw new Error("layer archive is truncated inside an extension record")
      const body = record.subarray(0, size)
      if (typeflag === "x") {
        const records = paxRecords(body)
        overridePath = records["path"] ?? overridePath
        overrideLink = records["linkpath"] ?? overrideLink
        overrideSize = records["size"] === undefined ? overrideSize : Number(records["size"])
        if (overrideSize !== undefined && (!Number.isSafeInteger(overrideSize) || overrideSize < 0)) {
          throw new Error("layer pax record has a malformed size")
        }
      } else if (typeflag === "L") {
        overridePath = field(body, 0, body.length)
      } else if (typeflag === "K") {
        overrideLink = field(body, 0, body.length)
      }
      continue
    }

    const type: LayerEntry["type"] =
      typeflag === "0" || typeflag === "\0" ? "file"
      : typeflag === "5" ? "directory"
      : typeflag === "2" ? "symlink"
      : typeflag === "1" ? "hardlink"
      : "skipped"
    if (type === "skipped" && typeflag !== "3" && typeflag !== "4" && typeflag !== "6") {
      throw new Error(`layer entry ${JSON.stringify(overridePath ?? name)} has unsupported type ${JSON.stringify(typeflag)}`)
    }
    const entry: LayerEntry = {
      type,
      typeflag,
      name: overridePath ?? name,
      linkname: overrideLink ?? linkname,
      mode: numeric(header.subarray(100, 108), "mode"),
      uid: numeric(header.subarray(108, 116), "uid"),
      gid: numeric(header.subarray(116, 124), "gid"),
      size,
    }
    overridePath = undefined
    overrideLink = undefined
    overrideSize = undefined

    const body = new EntryBody(bytes, size)
    await visit(entry, body)
    let skip = body.remaining + (padded - size)
    while (skip > 0) {
      const part = await bytes.take(Math.min(skip, CHUNK))
      if (part.length === 0) throw new Error("layer archive is truncated")
      skip -= part.length
    }
  }
}

/** Refuses a layer that would write outside the rootfs or through a link. */
function refuse(reason: string): never {
  throw new Error(`layer refused: ${reason}`)
}

/** The entry's path segments. `./` and a leading `/` mean the image's root, as Docker reads them; `..` is refused. */
function segmentsOf(name: string): string[] {
  const segments = name.split("/").filter((segment) => segment !== "" && segment !== ".")
  if (segments.includes("..") || name.includes("\0")) refuse(`entry ${JSON.stringify(name)} has a .. segment or a NUL`)
  return segments
}

async function lstatOrUndefined(path: string): Promise<import("node:fs").Stats | undefined> {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }
}

/**
 * The real directory `segments` names inside the image. Links on the way are followed as the image itself would see
 * them: an absolute target starts at the image's root, and `..` stops there. So a layer may write under `lib` when
 * `lib` is a link to `usr/lib`, and no link leads out. Undefined when it does not exist and `create` is false.
 */
async function scoped(rootfs: string, segments: ReadonlyArray<string>, create: boolean): Promise<string | undefined> {
  const pending = [...segments]
  let at: string[] = []
  for (let links = 0; pending.length > 0;) {
    const part = pending.shift() ?? ""
    if (part === "" || part === ".") continue
    if (part === "..") { at.pop(); continue }
    const path = join(rootfs, ...at, part)
    const info = await lstatOrUndefined(path)
    if (info === undefined) {
      if (!create) return undefined
      await mkdir(path)
    } else if (info.isSymbolicLink()) {
      if (++links > 40) refuse(`${JSON.stringify(segments.join("/"))} has too many links`)
      const target = await readlink(path)
      if (target.startsWith("/")) at = []
      pending.unshift(...target.split("/"))
      continue
    } else if (!info.isDirectory()) {
      if (!create) return undefined
      refuse(`${JSON.stringify(part)} is not a directory`)
    }
    at.push(part)
  }
  return join(rootfs, ...at)
}

/** Removes what is at `dest` so a new entry can take its place. Directories go recursively; links are unlinked, never followed. */
async function removeEntry(dest: string): Promise<void> {
  const existing = await lstatOrUndefined(dest)
  if (existing === undefined) return
  if (existing.isDirectory() && !existing.isSymbolicLink()) {
    await rm(dest, { recursive: true, force: false })
  } else {
    await unlink(dest)
  }
}

/** Numeric ownership. Ignores EPERM so the unsafe-path tests run unprivileged; the runner is root, where it applies. */
async function own(path: string, uid: number, gid: number): Promise<void> {
  try {
    await lchown(path, uid, gid)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") return
    throw error
  }
}

async function applyWhiteout(rootfs: string, dir: string | undefined, base: string, written: ReadonlySet<string>): Promise<void> {
  if (dir === undefined) return
  if (base !== ".wh..wh..opq") {
    const name = base.slice(".wh.".length)
    if (name === "" || name === "." || name === "..") refuse(`whiteout ${JSON.stringify(base)} names nothing`)
    await removeEntry(join(dir, name))
    return
  }
  // Opaque hides what lower layers left here, wherever in this layer the marker comes.
  for (const child of await readdir(dir)) if (!written.has(join(dir, child))) await removeEntry(join(dir, child))
}

async function applyEntry(rootfs: string, entry: LayerEntry, body: LayerBody, written: Set<string>): Promise<void> {
  const segments = segmentsOf(entry.name)
  const base = segments[segments.length - 1]
  if (base === undefined) return // the image's root itself
  // A device or FIFO is ignored, never created.
  if (entry.type === "skipped") return
  const parents = segments.slice(0, -1)
  if (base.startsWith(".wh.")) return applyWhiteout(rootfs, await scoped(rootfs, parents, false), base, written)
  const dir = await scoped(rootfs, parents, true)
  if (dir === undefined) return
  const dest = join(dir, base)
  for (let path = dest; path.length > rootfs.length; path = dirname(path)) written.add(path)
  if (entry.type === "directory") {
    // Only a real directory is kept: following a link here would change what it points at.
    if ((await lstatOrUndefined(dest))?.isDirectory() !== true) {
      await removeEntry(dest)
      await mkdir(dest)
    }
    await own(dest, entry.uid, entry.gid)
    await chmod(dest, entry.mode & 0o7777)
    return
  }
  if (entry.type === "hardlink") {
    const target = segmentsOf(entry.linkname)
    const name = target.pop()
    const from = await scoped(rootfs, target, false)
    const info = name === undefined || from === undefined ? undefined : await lstatOrUndefined(join(from, name))
    if (info === undefined || name === undefined || from === undefined) refuse(`hard link ${JSON.stringify(entry.name)} points at missing ${JSON.stringify(entry.linkname)}`)
    if (!info.isFile() && !info.isSymbolicLink()) refuse(`hard link ${JSON.stringify(entry.name)} points at a non-file ${JSON.stringify(entry.linkname)}`)
    if (join(from, name) === dest) return
    await removeEntry(dest)
    await link(join(from, name), dest)
    return
  }
  await removeEntry(dest)
  if (entry.type === "symlink") {
    if (entry.linkname === "" || entry.linkname.includes("\0")) refuse(`symbolic link ${JSON.stringify(entry.name)} has an empty target`)
    await symlink(entry.linkname, dest)
    await own(dest, entry.uid, entry.gid)
    return
  }
  // O_EXCL and O_NOFOLLOW: what was here is gone, and nothing is written through a link.
  const handle = await open(
    dest,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    (entry.mode & 0o777) | 0o600,
  )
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
  // The owner first: changing it clears setuid.
  await own(dest, entry.uid, entry.gid)
  await chmod(dest, entry.mode & 0o7777)
}

async function peekMagic(file: string): Promise<Buffer> {
  const handle = await open(file, constants.O_RDONLY)
  try {
    const buffer = Buffer.alloc(4)
    const { bytesRead } = await handle.read(buffer, 0, 4, 0)
    return buffer.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
}

async function* decoded(file: string): AsyncGenerator<Uint8Array> {
  const magic = await peekMagic(file)
  if (magic.length === 0) return
  const raw = createReadStream(file)
  if (magic.subarray(0, 2).equals(GZIP_MAGIC)) {
    yield* raw.pipe(createGunzip())
  } else if (magic.subarray(0, 4).equals(ZSTD_MAGIC)) {
    yield* raw.pipe(createZstdDecompress())
  } else {
    yield* raw
  }
}

/**
 * Applies `layers` (files on disk) onto `rootfs` in order. Throws on the first refused or malformed
 * entry; the caller must not mark a failed unpack as done.
 */
export async function unpackLayers(files: ReadonlyArray<string>, rootfs: string): Promise<void> {
  await mkdir(rootfs, { recursive: true })
  for (const file of files) {
    const written = new Set<string>()
    await forEachLayerEntry(decoded(file), (entry, body) => applyEntry(rootfs, entry, body, written))
  }
}
