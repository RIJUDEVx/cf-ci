/**
 * A reader for the tar format the runner writes (ustar, with pax and GNU long-name records), so a restore sees every entry
 * before anything is written. `tar -x` would apply whatever a hostile archive names; this hands each entry to a visitor that
 * decides. Only what the runner needs is read: names, types, modes, link targets and bodies. Anything else is refused by the
 * visitor, and a header whose checksum does not match is an error.
 */

export interface TarEntry {
  readonly type: "file" | "directory" | "symlink" | "other"
  /** The typeflag byte, for a message: `1` for a hard link, `3` for a character device, … */
  readonly typeflag: string
  readonly name: string
  readonly linkname: string
  readonly mode: number
  readonly size: number
}

/** The body of the entry being visited. Read it to the end, or the reader fails the archive. */
export interface TarBody {
  /** Up to `max` bytes of the body; an empty buffer once the body is spent. */
  take(max: number): Promise<Buffer>
  readonly remaining: number
}

export type TarVisitor = (entry: TarEntry, body: TarBody) => Promise<void>

const BLOCK = 512
const CHUNK = 1024 * 1024

class Bytes {
  readonly #iterator: AsyncIterator<Uint8Array>
  #pending: Buffer = Buffer.alloc(0)

  constructor(source: AsyncIterable<Uint8Array>) {
    this.#iterator = source[Symbol.asyncIterator]()
  }

  /** Between 1 and `max` bytes, or an empty buffer at the end of the stream. */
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

  /** Exactly `length` bytes: an error at the end of the stream. */
  async exact(length: number): Promise<Buffer> {
    const parts: Buffer[] = []
    let got = 0
    while (got < length) {
      const part = await this.take(length - got)
      if (part.length === 0) throw new Error("archive is truncated")
      parts.push(part)
      got += part.length
    }
    return Buffer.concat(parts)
  }
}

class EntryBody implements TarBody {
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
    if (part.length === 0) throw new Error("archive is truncated inside an entry")
    this.#remaining -= part.length
    return part
  }
}

/** A NUL-terminated field, or the whole field if it has no NUL. */
const field = (header: Buffer, start: number, length: number): string => {
  const slice = header.subarray(start, start + length)
  const nul = slice.indexOf(0)
  return (nul === -1 ? slice : slice.subarray(0, nul)).toString("utf8")
}

/** An octal field, or base-256 when its high bit is set (sizes past 8 GiB). */
function numeric(bytes: Buffer): number {
  if (((bytes[0] ?? 0) & 0x80) !== 0) {
    let value = (bytes[0] ?? 0) & 0x7f
    for (const byte of bytes.subarray(1)) value = value * 256 + byte
    return value
  }
  const text = field(bytes, 0, bytes.length).trim()
  if (text === "") return 0
  if (!/^[0-7]+$/.test(text)) throw new Error("tar header has a malformed numeric field")
  return Number.parseInt(text, 8)
}

function checksumOk(header: Buffer): boolean {
  let sum = 0
  for (let index = 0; index < BLOCK; index++) sum += index >= 148 && index < 156 ? 0x20 : (header[index] ?? 0)
  return sum === numeric(header.subarray(148, 156))
}

/** pax records: `"<length> <key>=<value>\n"`, the length counting its own digits. */
function paxRecords(body: Buffer): Record<string, string> {
  const records: Record<string, string> = {}
  let at = 0
  while (at < body.length) {
    const space = body.indexOf(0x20, at)
    const length = space === -1 ? Number.NaN : Number(body.subarray(at, space).toString("ascii"))
    if (!Number.isSafeInteger(length) || length <= 0 || at + length > body.length) throw new Error("tar pax record is malformed")
    const text = body.subarray(space + 1, at + length - 1).toString("utf8")
    const equals = text.indexOf("=")
    if (equals === -1) throw new Error("tar pax record has no key")
    records[text.slice(0, equals)] = text.slice(equals + 1)
    at += length
  }
  return records
}

const TYPES: Readonly<Record<string, TarEntry["type"]>> = { "0": "file", "\0": "file", "5": "directory", "2": "symlink" }

/** Visits every entry in order. A visitor that does not read a file body to its end is followed by the reader skipping it. */
export async function forEachTarEntry(source: AsyncIterable<Uint8Array>, visit: TarVisitor): Promise<void> {
  const bytes = new Bytes(source)
  let overridePath: string | undefined
  let overrideLink: string | undefined
  let overrideSize: number | undefined
  for (;;) {
    const header = await bytes.exact(BLOCK)
    if (header.every((byte) => byte === 0)) return
    if (!checksumOk(header)) throw new Error("tar header checksum does not match")

    const typeflag = String.fromCharCode(header[156] ?? 0)
    const headerSize = numeric(header.subarray(124, 136))
    const extension = typeflag === "x" || typeflag === "g" || typeflag === "L" || typeflag === "K"
    // A pax size applies to the next real entry; an extension record's own size is its header's.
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
      const body = record.subarray(0, size)
      if (typeflag === "x") {
        const records = paxRecords(body)
        overridePath = records["path"] ?? overridePath
        overrideLink = records["linkpath"] ?? overrideLink
        overrideSize = records["size"] === undefined ? overrideSize : Number(records["size"])
      } else if (typeflag === "L") {
        overridePath = field(body, 0, body.length)
      } else if (typeflag === "K") {
        overrideLink = field(body, 0, body.length)
      }
      continue
    }

    const entry: TarEntry = {
      type: TYPES[typeflag] ?? "other",
      typeflag,
      name: overridePath ?? name,
      linkname: overrideLink ?? linkname,
      mode: numeric(header.subarray(100, 108)),
      size,
    }
    overridePath = undefined
    overrideLink = undefined
    overrideSize = undefined

    const body = new EntryBody(bytes, size)
    await visit(entry, body)
    // The visitor may have read less than the body: the rest and the padding are skipped, so the next header is aligned.
    let skip = body.remaining + (padded - size)
    while (skip > 0) {
      const part = await bytes.take(Math.min(skip, CHUNK))
      if (part.length === 0) throw new Error("archive is truncated")
      skip -= part.length
    }
  }
}
