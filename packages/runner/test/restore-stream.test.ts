import { createHash, randomBytes } from "node:crypto"
import { execFileSync } from "node:child_process"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { downloadOrdered, DigestMismatch, orderedWindow } from "../src/archive.ts"
import { packDisk, restoreDisk } from "../src/disk.ts"

// Failures this file is written to catch, in order of harm, for a restore that extracts a cache or disk archive
// while it is still downloading:
// 1. Bytes reach the tree out of order: later parts are written before earlier ones, and the folder looks restored.
// 2. A corrupted or truncated download becomes the restored folder: the digest is checked after the swap, or not at all.
// 3. A mismatch leaves the unverified tree beside the target, where a later restore takes it for the real disk.
// 4. The parts a slow extractor holds back are unbounded: a large archive needs more memory than the machine has.
// 5. A part that fails once loses the restore, though the file path asks for it again.
// 6. A pack hashes bytes other than the file it wrote, and stores a digest no download can match.

/** GNU tar, the only tar a disk is packed and restored with: `tar` on Linux, `gtar` on macOS for whoever installed it. */
function gnuTar(): string | undefined {
  for (const bin of ["tar", "gtar"]) {
    try {
      if (execFileSync(bin, ["--version"], { encoding: "utf8" }).includes("GNU tar")) return bin
    } catch {
      // Not installed.
    }
  }
  return undefined
}

const TAR = gnuTar()
if (TAR !== undefined && TAR !== "tar") process.env["CF_CI_TAR"] = TAR
const haveTar = TAR !== undefined

const MIB = 1024 * 1024
/** One part of a streaming download, in bytes: archive.ts's ORDERED_PART_BYTES, which the ranges below must line up with. */
const PART = 4 * MIB
const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex")

/**
 * A blob server that answers byte ranges, as the control plane's object GET does, with injectable faults: delays,
 * 500s, a wrong content-range, a body that ends early (once or always), and a flipped byte in one part.
 */
class RangeServer {
  readonly bytes: Buffer
  readonly delays = new Map<number, number>()
  readonly failures = new Map<number, number>()
  /** Range starts answered with a wrong content-range, every time. */
  readonly badSpans = new Set<number>()
  /** Range starts whose body ends halfway, once each. */
  readonly truncateOnce = new Set<number>()
  /** Range starts whose body always ends halfway. */
  readonly truncated = new Set<number>()
  /** Byte offsets whose byte is flipped in every reply: a download that is not the archive it claims. */
  readonly flipped = new Set<number>()
  ranges = 0
  origin = ""
  #server: Server | undefined

  constructor(bytes: Buffer) {
    this.bytes = bytes
  }

  async listen(): Promise<void> {
    this.#server = createServer((req, res) => {
      this.#handle(req, res).catch(() => {
        res.statusCode = 500
        res.end()
      })
    })
    await new Promise<void>((resolve) => this.#server?.listen(0, "127.0.0.1", () => resolve()))
    this.origin = `http://127.0.0.1:${(this.#server?.address() as AddressInfo).port}`
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => this.#server?.close(() => resolve()))
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.origin)
    const object = url.searchParams.get("token") !== "x" ? undefined : this.bytes
    if (object === undefined) {
      res.writeHead(404)
      res.end()
      return
    }
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers["range"] ?? "")
    if (range === null) {
      res.writeHead(200, { "content-length": String(object.length) })
      res.end(object)
      return
    }
    const start = Number(range[1])
    const last = Math.min(Number(range[2]), object.length - 1)
    if (start >= object.length) {
      res.writeHead(416)
      res.end()
      return
    }
    this.ranges++
    const left = this.failures.get(start) ?? 0
    if (left > 0) {
      this.failures.set(start, left - 1)
      res.writeHead(500)
      res.end()
      return
    }
    const delay = this.delays.get(start)
    if (delay !== undefined) await new Promise<void>((resolve) => setTimeout(resolve, delay))
    if (res.destroyed) return
    const slice = Buffer.from(object.subarray(start, last + 1))
    for (const at of this.flipped) {
      const index = at - start
      if (index >= 0 && index < slice.length) slice.writeUInt8(slice.readUInt8(index) ^ 0xff, index)
    }
    const contentRange = this.badSpans.has(start) ? `bytes ${start}-${last}/${object.length + 1}` : `bytes ${start}-${last}/${object.length}`
    res.writeHead(206, { "content-range": contentRange, "content-length": String(slice.length) })
    if (this.truncateOnce.delete(start) || this.truncated.has(start)) {
      res.write(slice.subarray(0, Math.floor(slice.length / 2)))
      res.destroy()
      return
    }
    res.end(slice)
  }
}

const scratches: string[] = []
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "cf-ci-restore-"))
  scratches.push(dir)
  return dir
}

/** A folder with a 20 MiB incompressible file (three parts), a small file, a symlink, a hard-link pair and an empty dir. */
function fixture(base: string): { readonly path: string; readonly big: Buffer } {
  const path = join(base, "src")
  mkdirSync(join(path, "empty"), { recursive: true })
  const big = randomBytes(20 * MIB)
  writeFileSync(join(path, "big.bin"), big)
  writeFileSync(join(path, "small.txt"), "hello\n")
  chmodSync(join(path, "small.txt"), 0o750)
  linkSync(join(path, "small.txt"), join(path, "hard.txt"))
  symlinkSync("small.txt", join(path, "link"))
  return { path, big }
}

let server: RangeServer | undefined

beforeEach(() => {
  server = undefined
})

afterEach(async () => {
  await server?.close()
  for (const dir of scratches.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** Packs `source` and serves it, returning the archive digest and a URL that answers its ranges. */
async function served(source: string, base: string): Promise<{ readonly url: string; readonly sha256: string; readonly archive: Buffer }> {
  const digest = await packDisk({ path: source, out: join(base, "archive.tar.zst") })
  const archive = readFileSync(join(base, "archive.tar.zst"))
  server = new RangeServer(archive)
  await server.listen()
  return { url: `${server.origin}/blob?token=x`, sha256: digest.sha256, archive }
}

/** Restores into a fresh folder and reads it: the sign of a tree that was put in place, or of the error. */
async function attempt(base: string, url: string, sha256: string): Promise<{ readonly dest: string; readonly error: unknown }> {
  const dest = join(base, "dest")
  mkdirSync(dest)
  writeFileSync(join(dest, "stale.txt"), "stale\n")
  try {
    await restoreDisk({ url, sha256, path: dest, tmp: join(base, "tmp") })
    return { dest, error: undefined }
  } catch (error) {
    return { dest, error }
  }
}

/** What a failed restore must leave: an empty target and no half-extracted tree waiting inside it. */
function expectNothingRestored(dest: string, error: unknown): void {
  expect(error).toBeDefined()
  expect(readdirSync(dest)).toEqual([])
}

describe("a restore that extracts as it downloads", () => {
  it.skipIf(!haveTar)("a part that fails twice is fetched again and the tree is whole", { timeout: 120_000 }, async () => {
    const base = scratch()
    const source = fixture(base)
    const { url, sha256: digest } = await served(source.path, base)
    server?.failures.set(PART, 2)
    const { dest, error } = await attempt(base, url, digest)
    expect(error).toBeUndefined()
    expect(sha256(readFileSync(join(dest, "big.bin")))).toBe(sha256(source.big))
    expect(readFileSync(join(dest, "small.txt"), "utf8")).toBe("hello\n")
    expect(readlinkSync(join(dest, "link"))).toBe("small.txt")
    expect(statSync(join(dest, "hard.txt")).ino).toBe(statSync(join(dest, "small.txt")).ino)
    expect(statSync(join(dest, "small.txt")).mode & 0o777).toBe(0o750)
    expect(statSync(join(dest, "empty")).isDirectory()).toBe(true)
  })

  it.skipIf(!haveTar)("a part that arrives after a later one still lands in order, whole", { timeout: 120_000 }, async () => {
    const base = scratch()
    const source = fixture(base)
    const { url, sha256: digest } = await served(source.path, base)
    // Part 2 is held back while part 1 answers at once: the bytes wait for their turn, never overtake it.
    server?.delays.set(PART, 400)
    const { dest, error } = await attempt(base, url, digest)
    expect(error).toBeUndefined()
    expect(sha256(readFileSync(join(dest, "big.bin")))).toBe(sha256(source.big))
    expect(readFileSync(join(dest, "small.txt"), "utf8")).toBe("hello\n")
  })

  it.skipIf(!haveTar)("a corrupted part is a mismatch: the target is emptied and the built tree is gone", { timeout: 120_000 }, async () => {
    const base = scratch()
    const source = fixture(base)
    const { url, sha256: digest } = await served(source.path, base)
    // One byte in the second part is not the archive's: the digest is the real one, so only the check can catch it.
    server?.flipped.add(PART + 1024)
    const { dest, error } = await attempt(base, url, digest)
    expect(error).toBeInstanceOf(DigestMismatch)
    expectNothingRestored(dest, error)
  })

  it.skipIf(!haveTar)("a part that always ends early fails the restore, and no part of the tree is kept", { timeout: 120_000 }, async () => {
    const base = scratch()
    const source = fixture(base)
    const { url, sha256: digest } = await served(source.path, base)
    server?.truncated.add(PART)
    const { dest, error } = await attempt(base, url, digest)
    expect(error).toBeDefined()
    expectNothingRestored(dest, error)
  })

  it.skipIf(!haveTar)("a part that ends early once is fetched again, and the tree is whole", { timeout: 120_000 }, async () => {
    const base = scratch()
    const source = fixture(base)
    const { url, sha256: digest } = await served(source.path, base)
    server?.truncateOnce.add(PART)
    const { dest, error } = await attempt(base, url, digest)
    expect(error).toBeUndefined()
    expect(sha256(readFileSync(join(dest, "big.bin")))).toBe(sha256(source.big))
  })

  it.skipIf(!haveTar)("a part that answers another span fails the restore", { timeout: 120_000 }, async () => {
    const base = scratch()
    const source = fixture(base)
    const { url, sha256: digest } = await served(source.path, base)
    server?.badSpans.add(PART)
    const { dest, error } = await attempt(base, url, digest)
    expect(String(error)).toMatch(/another span/)
    expectNothingRestored(dest, error)
  })

  it.skipIf(!haveTar)("a truncated download never becomes a restored disk", { timeout: 120_000 }, async () => {
    const base = scratch()
    const source = fixture(base)
    const { url, sha256: digest } = await served(source.path, base)
    // The last part is cut short: the archive on the wire is not the one its digest names.
    const last = (Math.ceil((server?.bytes.length ?? 0) / PART) - 1) * PART
    server?.truncated.add(last)
    const { dest, error } = await attempt(base, url, digest)
    expect(error).toBeDefined()
    expectNothingRestored(dest, error)
  })

  it.skipIf(!haveTar)("bytes that match the digest but are no archive fail the restore, leaving nothing", { timeout: 60_000 }, async () => {
    const base = scratch()
    const bytes = randomBytes(5 * MIB)
    server = new RangeServer(bytes)
    await server.listen()
    const dest = join(base, "dest")
    mkdirSync(dest)
    writeFileSync(join(dest, "stale.txt"), "stale\n")
    await expect(restoreDisk({ url: `${server.origin}/blob?token=x`, sha256: sha256(bytes), path: dest, tmp: join(base, "tmp") })).rejects.toThrow()
    // The decompressor and tar refuse it after the digest has passed: the target is emptied all the same.
    expect(readdirSync(dest)).toEqual([])
  })

  it.skipIf(!haveTar)("a pack's digest is the digest of the file it wrote", { timeout: 60_000 }, async () => {
    const base = scratch()
    const source = fixture(base)
    const digest = await packDisk({ path: source.path, out: join(base, "packed.tar.zst") })
    const written = readFileSync(join(base, "packed.tar.zst"))
    expect(digest.bytes).toBe(written.length)
    expect(digest.sha256).toBe(sha256(written))
  })
})

describe("a download handed straight to a consumer", () => {
  it("hands every byte over in order, and its digest is the object's", { timeout: 60_000 }, async () => {
    const bytes = randomBytes(PART + 4096)
    server = new RangeServer(bytes)
    await server.listen()
    const pieces: Buffer[] = []
    const digest = await downloadOrdered({
      url: `${server.origin}/blob?token=x`,
      expected: sha256(bytes),
      write: async (chunk) => {
        pieces.push(chunk)
      },
    })
    expect(Buffer.concat(pieces).equals(bytes)).toBe(true)
    expect(digest).toEqual({ sha256: sha256(bytes), bytes: bytes.length })
  })

  it("a small object is one request, handed over whole", { timeout: 60_000 }, async () => {
    const bytes = randomBytes(1024 * 1024)
    server = new RangeServer(bytes)
    await server.listen()
    const pieces: Buffer[] = []
    await downloadOrdered({
      url: `${server.origin}/blob?token=x`,
      expected: sha256(bytes),
      write: async (chunk) => {
        pieces.push(chunk)
      },
    })
    expect(Buffer.concat(pieces).equals(bytes)).toBe(true)
    expect(server.ranges).toBe(1)
  })

  it("a small object's body that ends early is fetched again before anything is written", { timeout: 60_000 }, async () => {
    const bytes = randomBytes(1024 * 1024)
    server = new RangeServer(bytes)
    await server.listen()
    server.truncateOnce.add(0)
    const pieces: Buffer[] = []
    await downloadOrdered({
      url: `${server.origin}/blob?token=x`,
      expected: sha256(bytes),
      write: async (chunk) => {
        pieces.push(chunk)
      },
    })
    expect(Buffer.concat(pieces).equals(bytes)).toBe(true)
    expect(server.ranges).toBe(2)
  })

  it("a body that is not the digest fails after every byte was handed over, never unnoticed", { timeout: 60_000 }, async () => {
    const bytes = randomBytes(PART + 4096)
    server = new RangeServer(bytes)
    await server.listen()
    let delivered = 0
    await expect(
      downloadOrdered({ url: `${server.origin}/blob?token=x`, expected: "0".repeat(64), write: async (chunk) => void (delivered += chunk.length) }),
    ).rejects.toBeInstanceOf(DigestMismatch)
    expect(delivered).toBe(bytes.length)
  })

  it("a window is never zero and never larger than the memory allows", () => {
    // A machine with nothing free still makes progress: one part in memory, slower, never a dead job.
    expect(orderedWindow(0)).toBe(1)
    expect(orderedWindow(1)).toBe(1)
    // Plenty free: the parallel cap, so the network stays busy.
    expect(orderedWindow(64 * 2 ** 30)).toBe(32)
    // Tighter memory shrinks the window, and more free memory never shrinks it.
    expect(orderedWindow(PART * 8, PART)).toBe(2)
    expect(orderedWindow(16 * MIB * 8)).toBe(2)
    expect(orderedWindow(PART * 40, PART)).toBeGreaterThan(orderedWindow(PART * 12, PART))
    expect(orderedWindow(2 ** 30)).toBeLessThanOrEqual(orderedWindow(8 * 2 ** 30))
  })
})
