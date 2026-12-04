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
  #offset = 0

  constructor(source: AsyncIterable<Uint8Array>) {
    this.#iterator = source[Symbol.asyncIterator]()
  }

  async #fill(): Promise<boolean> {
    while (this.#offset >= this.#pending.length) {
      const next = await this.#iterator.next()
      if (next.done === true) return false
      const value = next.value
      this.#pending = Buffer.isBuffer(value) ? value : Buffer.from(value.buffer, value.byteOffset, value.byteLength)
      this.#offset = 0
    }
    return true
  }

  /** Between 1 and `max` bytes, or an empty buffer at the end of the stream. */
  async take(max: number): Promise<Buffer> {
    if (max <= 0 || !(await this.#fill())) return Buffer.alloc(0)
    const avail = this.#pending.length - this.#offset
    const count = Math.min(max, avail)
    const out = this.#pending.subarray(this.#offset, this.#offset + count)
    this.#offset += count
    return out
  }

  /** Exactly `length` bytes: an error at the end of the stream. */
  async exact(length: number): Promise<Buffer> {
    if (length === 0) return Buffer.alloc(0)
    if (!(await this.#fill())) throw new Error("archive is truncated")
    const avail = this.#pending.length - this.#offset
    if (avail >= length) {
      const out = this.#pending.subarray(this.#offset, this.#offset + length)
      this.#offset += length
      return out
    }
    const out = Buffer.allocUnsafe(length)
    this.#pending.copy(out, 0, this.#offset, this.#pending.length)
    let got = avail
    this.#offset = this.#pending.length
    while (got < length) {
      if (!(await this.#fill())) throw new Error("archive is truncated")
      const take = Math.min(length - got, this.#pending.length - this.#offset)
      this.#pending.copy(out, got, this.#offset, this.#offset + take)
      this.#offset += take
      got += take
    }
    return out
  }

  /** Advances past `length` bytes without allocating; an error at the end of the stream. */
  async skip(length: number): Promise<void> {
    let left = length
    while (left > 0) {
      if (!(await this.#fill())) throw new Error("archive is truncated")
      const avail = this.#pending.length - this.#offset
      const take = Math.min(left, avail)
      this.#offset += take
      left -= take
    }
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

/** An octal field, or base-256 when its high bit is set (sizes past 8 GiB), parsed without allocating. */
function numericAt(header: Buffer, start: number, length: number): number {
  const first = header[start] ?? 0
  if ((first & 0x80) !== 0) {
    let value = first & 0x7f
    for (let index = 1; index < length; index++) value = value * 256 + (header[start + index] ?? 0)
    return value
  }
  let index = start
  const end = start + length
  while (index < end && (header[index] ?? 0) === 0x20) index++
  if (index === end || (header[index] ?? 0) === 0) return 0
  let value = 0
  let digits = 0
  while (index < end) {
    const byte = header[index] ?? 0
    if (byte === 0) return value
    if (byte === 0x20) break
    if (byte < 0x30 || byte > 0x37) throw new Error("tar header has a malformed numeric field")
    value = value * 8 + (byte - 0x30)
    digits++
    index++
  }
  while (index < end) {
    const byte = header[index] ?? 0
    if (byte === 0) break
    if (byte !== 0x20) throw new Error("tar header has a malformed numeric field")
    index++
  }
  return digits === 0 ? 0 : value
}

function isZeroBlock(header: Buffer): boolean {
  for (let index = 0; index < BLOCK; index++) {
    if ((header[index] ?? 0) !== 0) return false
  }
  return true
}

function isUstar(header: Buffer): boolean {
  return (
    header[257] === 0x75 && // 'u'
    header[258] === 0x73 && // 's'
    header[259] === 0x74 && // 't'
    header[260] === 0x61 && // 'a'
    header[261] === 0x72 && // 'r'
    (header[262] === 0 || header[262] === 0x20)
  )
}

function checksumOk(header: Buffer): boolean {
  let sum = 0
  for (let index = 0; index < BLOCK; index++) sum += index >= 148 && index < 156 ? 0x20 : (header[index] ?? 0)
  return sum === numericAt(header, 148, 8)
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
    if (isZeroBlock(header)) return
    if (!checksumOk(header)) throw new Error("tar header checksum does not match")

    const typeflag = String.fromCharCode(header[156] ?? 0)
    const headerSize = numericAt(header, 124, 12)
    const extension = typeflag === "x" || typeflag === "g" || typeflag === "L" || typeflag === "K"
    // A pax size applies to the next real entry; an extension record's own size is its header's.
    const size = extension ? headerSize : (overrideSize ?? headerSize)
    const padded = Math.ceil(size / BLOCK) * BLOCK
    let name = field(header, 0, 100)
    if (isUstar(header)) {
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
      mode: numericAt(header, 100, 8),
      size,
    }
    overridePath = undefined
    overrideLink = undefined
    overrideSize = undefined

    const body = new EntryBody(bytes, size)
    await visit(entry, body)
    // The visitor may have read less than the body: the rest and the padding are skipped, so the next header is aligned.
    const skip = body.remaining + (padded - size)
    if (skip > 0) await bytes.skip(skip)
  }
}
