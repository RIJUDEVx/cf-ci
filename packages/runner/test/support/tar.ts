import { zstdCompressSync } from "node:zlib"

/**
 * Hand-written archives for the hostile-archive tests: each entry is a header block and a body, exactly as an attacker would
 * craft one. Nothing here is the runner's own writer; the tests that use it must not depend on the archive layout the runner
 * produces, only on what a restore accepts.
 */
export interface RawEntry {
  readonly name: string
  /** ustar typeflag: `0` regular file, `5` directory, `2` symbolic link, `1` hard link, `3` character device. */
  readonly typeflag?: string
  readonly linkname?: string
  readonly body?: Buffer | string
  readonly mode?: number
}

const BLOCK = 512

function field(header: Buffer, offset: number, length: number, text: string): void {
  const bytes = Buffer.from(text, "utf8")
  if (bytes.length > length) throw new Error(`test header field too long: ${text}`)
  bytes.copy(header, offset)
}

function octal(value: number, digits: number): string {
  return value.toString(8).padStart(digits, "0")
}

function headerFor(entry: RawEntry, size: number): Buffer {
  const header = Buffer.alloc(BLOCK, 0)
  field(header, 0, 100, entry.name)
  field(header, 100, 8, octal(entry.mode ?? 0o644, 7))
  field(header, 108, 8, octal(0, 7))
  field(header, 116, 8, octal(0, 7))
  field(header, 124, 12, octal(size, 11))
  field(header, 136, 12, octal(0, 11))
  header.fill(0x20, 148, 156)
  header[156] = (entry.typeflag ?? "0").charCodeAt(0)
  field(header, 157, 100, entry.linkname ?? "")
  field(header, 257, 6, "ustar")
  field(header, 263, 2, "00")
  let sum = 0
  for (const byte of header) sum += byte
  field(header, 148, 8, `${octal(sum, 6)}\0 `)
  return header
}

/** The uncompressed tar bytes of `entries`, with the two end-of-archive blocks. */
export function rawTar(entries: ReadonlyArray<RawEntry>): Buffer {
  const parts: Buffer[] = []
  for (const entry of entries) {
    const body = entry.body === undefined ? Buffer.alloc(0) : Buffer.from(entry.body)
    parts.push(headerFor(entry, body.length))
    if (body.length > 0) {
      parts.push(body)
      const padding = (BLOCK - (body.length % BLOCK)) % BLOCK
      if (padding > 0) parts.push(Buffer.alloc(padding, 0))
    }
  }
  parts.push(Buffer.alloc(BLOCK * 2, 0))
  return Buffer.concat(parts)
}

/** The `.tar.zst` file the runner reads: the same codec the runner's archives use. */
export function rawArchive(entries: ReadonlyArray<RawEntry>): Buffer {
  return zstdCompressSync(rawTar(entries))
}
