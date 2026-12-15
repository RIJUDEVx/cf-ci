import { execFileSync } from "node:child_process"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it } from "vitest"
import { diskChanged, packDisk, restoreDisk } from "../src/disk.ts"

// Failures this file is written to catch, in order of harm:
// 1. A restore unpacks bytes that are not the digest the plan names, and the folder looks restored.
// 2. A failed restore leaves a mix of old and new files instead of an empty folder.
// 3. A restore drops entries: a symlink, a hard link (restored as two files), an empty dir, or a mode.
// 4. A changed disk reads as unchanged (a save is skipped and the next job starts stale), or an unchanged one always saves.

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

const settle = (millis: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, millis))

const scratches: string[] = []
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "cf-ci-disk-"))
  scratches.push(dir)
  return dir
}

/** A folder with a file, a symlink, a hard link pair, an empty dir, and a file with mode 0750. */
function fixture(base: string): string {
  const src = join(base, "src")
  mkdirSync(join(src, "empty"), { recursive: true })
  writeFileSync(join(src, "file.txt"), "hello\n")
  chmodSync(join(src, "file.txt"), 0o750)
  writeFileSync(join(src, "a.txt"), "shared\n")
  linkSync(join(src, "a.txt"), join(src, "b.txt"))
  symlinkSync("file.txt", join(src, "link"))
  return src
}

let server: Server
let origin = ""
const objects = new Map<string, Buffer>()

beforeEach(async () => {
  objects.clear()
  server = createServer((req, res) => {
    const key = new URL(req.url ?? "/", "http://x").searchParams.get("token") ?? ""
    const body = objects.get(key)
    if (body === undefined) {
      res.writeHead(404)
      res.end()
      return
    }
    // A plain 200 for the whole object: the client's first range already holds it.
    res.writeHead(200, { "content-length": String(body.length) })
    res.end(body)
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  for (const dir of scratches.splice(0)) rmSync(dir, { recursive: true, force: true })
})

it.skipIf(!haveTar)("a folder round-trips whole: files, modes, links and empty dirs", { timeout: 60_000 }, async () => {
  const base = scratch()
  const out = join(base, "disk.tar.zst")
  const digest = await packDisk({ path: fixture(base), out })
  expect(digest.bytes).toBeGreaterThan(0)
  objects.set("gen14", readFileSync(out))

  // The destination does not exist yet: the restore creates it.
  const dest = join(base, "dest")
  const tmp = join(base, "tmp")
  const result = await restoreDisk({ url: `${origin}/blob?token=gen14`, sha256: digest.sha256, path: dest, tmp })
  expect(result.bytes).toBe(digest.bytes)
  expect(result.downloadMillis).toBeGreaterThanOrEqual(0)
  expect(result.unpackMillis).toBeGreaterThanOrEqual(0)
  expect(readFileSync(join(dest, "file.txt"), "utf8")).toBe("hello\n")
  expect(statSync(join(dest, "file.txt")).mode & 0o777).toBe(0o750)
  expect(readlinkSync(join(dest, "link"))).toBe("file.txt")
  expect(statSync(join(dest, "empty")).isDirectory()).toBe(true)
  const a = statSync(join(dest, "a.txt"))
  const b = statSync(join(dest, "b.txt"))
  expect(a.ino).toBe(b.ino)
  expect(a.nlink).toBe(2)
  // Nothing is left staged in the target and nothing sits in the spool: the tree was built as it downloaded.
  expect(readdirSync(dest).filter((name) => name.startsWith(".restoring-"))).toEqual([])
  expect(existsSync(tmp)).toBe(false)

  // Nothing changed by the restore itself reads as unchanged.
  await settle(25)
  expect(await diskChanged(dest, Date.now())).toBe(false)
})

it.skipIf(!haveTar)("a corrupted download leaves the target folder empty and nothing staged", { timeout: 60_000 }, async () => {
  const base = scratch()
  const out = join(base, "disk.tar.zst")
  await packDisk({ path: fixture(base), out })
  objects.set("bad", readFileSync(out))

  const dest = join(base, "dest")
  mkdirSync(dest)
  writeFileSync(join(dest, "stale.txt"), "stale\n")
  const tmp = join(base, "tmp")
  await expect(restoreDisk({ url: `${origin}/blob?token=bad`, sha256: "0".repeat(64), path: dest, tmp })).rejects.toThrow(/sha256/)
  expect(readdirSync(dest)).toEqual([])
  // The tree built from the unverified bytes is gone: nothing staged inside the target survives.
  expect(readdirSync(dest).filter((name) => name.startsWith(".restoring-"))).toEqual([])
})

it.skipIf(!haveTar)("a restore replaces old contents instead of merging", { timeout: 60_000 }, async () => {
  const base = scratch()
  const out = join(base, "disk.tar.zst")
  const digest = await packDisk({ path: fixture(base), out })
  objects.set("gen15", readFileSync(out))

  const dest = join(base, "dest")
  mkdirSync(dest)
  writeFileSync(join(dest, "stale.txt"), "stale\n")
  writeFileSync(join(dest, "file.txt"), "old\n")
  await restoreDisk({ url: `${origin}/blob?token=gen15`, sha256: digest.sha256, path: dest, tmp: join(base, "tmp") })
  expect(existsSync(join(dest, "stale.txt"))).toBe(false)
  expect(readFileSync(join(dest, "file.txt"), "utf8")).toBe("hello\n")
})

it("diskChanged misses nothing it names: creations, deletions, and a missing folder", { timeout: 60_000 }, async () => {
  const base = scratch()
  expect(await diskChanged(join(base, "nope"), Date.now())).toBe(false)

  const dir = join(base, "disk")
  mkdirSync(join(dir, "sub"), { recursive: true })
  writeFileSync(join(dir, "a.txt"), "a\n")
  // The `since` below must be strictly after the setup's ctimes: the same millisecond would read as changed.
  await settle(25)
  const since = Date.now()
  expect(await diskChanged(dir, since)).toBe(false)

  // A file added anywhere under the folder, and nothing else, reads as changed.
  writeFileSync(join(dir, "sub", "b.txt"), "b\n")
  const bStat = statSync(join(dir, "sub", "b.txt"))
  const subStat = statSync(join(dir, "sub"))
  expect(
    await diskChanged(dir, since),
    `since=${since} b.ctimeMs=${bStat.ctimeMs} b.mtimeMs=${bStat.mtimeMs} sub.ctimeMs=${subStat.ctimeMs} sub.mtimeMs=${subStat.mtimeMs} now=${Date.now()}`,
  ).toBe(true)

  // Deleting it counts too, through its parent's new ctime.
  rmSync(join(dir, "sub", "b.txt"))
  expect(await diskChanged(dir, since)).toBe(true)
})
