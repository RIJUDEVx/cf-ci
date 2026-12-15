import { execFileSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { createArchiveToMemoryOrFile, DigestMismatch } from "../src/archive.ts"
import {
  archiveCacheSmart,
  cacheRoots,
  diffCacheSnapshots,
  resolveCachePath,
  restoreCacheLayers,
  snapshotCachePaths,
  type CacheLayer,
  type Roots,
} from "../src/cache.ts"
import { forEachTarEntry } from "../src/tar.ts"
import { decompressStream } from "../src/archive.ts"
import { Readable } from "node:stream"

// Failures this file is written to catch, in order of harm:
// 1. An unchanged cache is re-packed and re-uploaded instead of returning `{ kind: "unchanged" }`.
// 2. A delta archive re-packs unchanged siblings in a modified directory because tar recursed.
// 3. A file deleted between baseline and save reappears after `restoreCacheLayers`.
// 4. A hostile `deleted` entry in a cache layer deletes a file outside the declared paths or through a symlink.
// 5. A corrupted layer passes `restoreCacheLayers` unnoticed instead of throwing `DigestMismatch`.
// 6. A delta chain grows past depth 7 or packs > 50% changes instead of resetting to a full archive.
// 7. An archive exceeding `memoryBudgetBytes` fails or stays in RAM instead of spilling to `out` with an identical digest.

const scratches: string[] = []

afterEach(() => {
  for (const dir of scratches.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/**
 * Names the step that hangs. This file has intermittently exceeded even a
 * 180s timeout on GitHub's runners while passing in seconds locally and in
 * Docker: tar/zstd subprocess pipelines can stall off-machine. A race with
 * a short fuse turns "timed out" into the step and the live process table
 * (which tar/zstd children are stuck, in what state).
 */
async function step<T>(name: string, promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  console.log(`step start: ${name} pid=${process.pid} uid=${process.getuid?.()}`)
  try {
    const result = await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          let processes = ""
          try {
            processes = execFileSync("ps", ["-eo", "pid,ppid,stat,etime,args"], { encoding: "utf8", timeout: 5_000 })
              .split("\n")
              .filter((line) => /(zstd|tar) /.test(line) || /(zstd|tar)$/.test(line))
              .slice(0, 20)
              .join("\n")
          } catch {
            // The process table is diagnostics only.
          }
          reject(new Error(`step "${name}" did not finish in 20s\n${processes || "(no tar/zstd processes)"}`))
        }, 20_000)
        timer.unref()
      }),
    ])
    console.log(`step done: ${name}`)
    return result
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

interface Sandbox {
  readonly base: string
  readonly workdir: string
  readonly home: string
  readonly outside: string
  readonly roots: Roots
}

function sandbox(): Sandbox {
  const base = mkdtempSync(join(tmpdir(), "cf-ci-cache-delta-"))
  scratches.push(base)
  const workdir = join(base, "work")
  const home = join(base, "home")
  const outside = join(base, "outside")
  mkdirSync(workdir)
  mkdirSync(home)
  mkdirSync(outside)
  return { base, workdir, home, outside, roots: cacheRoots(workdir, home) }
}

function sourceToBuffer(source: { readonly kind: "memory"; readonly chunks: ReadonlyArray<Buffer> } | { readonly kind: "file"; readonly path: string }): Buffer {
  return source.kind === "memory" ? Buffer.concat(source.chunks) : readFileSync(source.path)
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function bufferDownloader(blobs: ReadonlyMap<string, Buffer>) {
  return async (layer: CacheLayer, write: (chunk: Buffer) => Promise<void>) => {
    const data = blobs.get(layer.url)
    if (data === undefined) throw new Error(`missing blob ${layer.url}`)
    const actual = sha256(data)
    await write(data)
    if (actual !== layer.sha256) throw new DigestMismatch()
    return { sha256: actual, bytes: data.length }
  }
}

describe("cache delta, in-memory packing, and layered restore", () => {
  it("unchanged cache returns kind: unchanged without creating an archive", { timeout: 60_000 }, async () => {
    const sb = sandbox()
    const cacheDir = join(sb.workdir, "node_modules/.cache")
    mkdirSync(cacheDir, { recursive: true })
    writeFileSync(join(cacheDir, "a.txt"), "alpha\n")
    const declared = [resolveCachePath("node_modules/.cache", sb.roots)]

    const full = await archiveCacheSmart({
      paths: declared,
      roots: sb.roots,
      stage: join(sb.base, "stage-1"),
      out: join(sb.base, "full.tar.zst"),
      memoryBudgetBytes: 8 * 1024 * 1024,
    })
    expect(full?.kind).toBe("full")
    if (full?.kind !== "full") throw new Error("expected full")

    const second = await archiveCacheSmart({
      paths: declared,
      roots: sb.roots,
      stage: join(sb.base, "stage-2"),
      out: join(sb.base, "second.tar.zst"),
      memoryBudgetBytes: 8 * 1024 * 1024,
      deltaFrom: { hitSha256: full.sha256, hitSnapshot: full.snapshot, chainDepth: 0 },
    })
    expect(second).toEqual({ kind: "unchanged" })
    expect(existsSync(join(sb.base, "second.tar.zst"))).toBe(false)
  })

  it("delta archive packs only changed files (no-recursion), deletes removed files, and restores cleanly", { timeout: 180_000 }, async () => {
    const sb = sandbox()
    const cacheDir = join(sb.workdir, "node_modules/.cache")
    mkdirSync(join(cacheDir, "sub"), { recursive: true })
    const big = randomBytes(256 * 1024)
    writeFileSync(join(cacheDir, "keep.bin"), big)
    writeFileSync(join(cacheDir, "remove.txt"), "gone soon\n")
    writeFileSync(join(cacheDir, "sub/edit.txt"), "v1\n")
    const declared = [resolveCachePath("node_modules/.cache", sb.roots)]

    const full = await step("full archive", archiveCacheSmart({
      paths: declared,
      roots: sb.roots,
      stage: join(sb.base, "stage-1"),
      out: join(sb.base, "full.tar.zst"),
      memoryBudgetBytes: 8 * 1024 * 1024,
    }))
    expect(full?.kind).toBe("full")
    if (full?.kind !== "full") throw new Error("expected full")
    expect(full.source.kind).toBe("memory")

    // Modify one small file and delete another; leave keep.bin untouched.
    rmSync(join(cacheDir, "remove.txt"))
    const editPath = join(cacheDir, "sub/edit.txt")
    writeFileSync(editPath, "v2-updated\n")
    const future = new Date(Date.now() + 2000)
    utimesSync(editPath, future, future)

    const delta = await step("delta archive", archiveCacheSmart({
      paths: declared,
      roots: sb.roots,
      stage: join(sb.base, "stage-2"),
      out: join(sb.base, "delta.tar.zst"),
      memoryBudgetBytes: 8 * 1024 * 1024,
      deltaFrom: { hitSha256: full.sha256, hitSnapshot: full.snapshot, chainDepth: 0 },
    }))
    expect(delta?.kind).toBe("delta")
    if (delta?.kind !== "delta") throw new Error("expected delta")
    expect(delta.baseSha256).toBe(full.sha256)
    expect(delta.chainDepth).toBe(1)
    expect(delta.deleted).toEqual(["w/node_modules/.cache/remove.txt"])

    // Verify keep.bin was NOT re-packed into the delta tar.
    const deltaBytes = sourceToBuffer(delta.source)
    const deltaEntries: string[] = []
    const stream = decompressStream(Readable.from([deltaBytes]))
    await step("list delta entries", forEachTarEntry(stream.bytes, async (entry) => {
      deltaEntries.push(entry.name)
    }))
    await step("delta decompressor done", stream.done)
    expect(deltaEntries).toEqual(["w/node_modules/.cache/sub/edit.txt"])

    // Wipe workspace cache and restore both layers in order.
    rmSync(join(sb.workdir, "node_modules"), { recursive: true, force: true })
    const blobs = new Map<string, Buffer>([
      ["mem://full", sourceToBuffer(full.source)],
      ["mem://delta", deltaBytes],
    ])
    const restored = await step("restore layers", restoreCacheLayers({
      layers: [
        { url: "mem://full", sha256: full.sha256 },
        { url: "mem://delta", sha256: delta.sha256, deleted: delta.deleted },
      ],
      roots: sb.roots,
      declared,
      downloader: bufferDownloader(blobs),
    }))

    expect(readFileSync(join(cacheDir, "keep.bin")).equals(big)).toBe(true)
    expect(readFileSync(editPath, "utf8")).toBe("v2-updated\n")
    expect(existsSync(join(cacheDir, "remove.txt"))).toBe(false)
    expect(restored.restoredFiles).toBeGreaterThanOrEqual(3)
    expect(restored.snapshot.fileCount).toBe(2)
  })

  it("refuses hostile deleted paths in a layer without deleting outside declared paths", { timeout: 180_000 }, async () => {
    const sb = sandbox()
    const victim = join(sb.outside, "victim.txt")
    writeFileSync(victim, "untouched\n")
    const undeclared = join(sb.workdir, "src.txt")
    writeFileSync(undeclared, "keep\n")
    const declared = [resolveCachePath("node_modules/.cache", sb.roots)]

    const emptyPack = await createArchiveToMemoryOrFile({
      cwd: sb.workdir,
      paths: [],
      out: join(sb.base, "empty.tar.zst"),
      memoryBudgetBytes: 1024 * 1024,
      noRecursion: true,
    })
    const blobs = new Map([["mem://empty", sourceToBuffer(emptyPack.source)]])

    await expect(
      restoreCacheLayers({
        layers: [{ url: "mem://empty", sha256: emptyPack.sha256, deleted: ["w/node_modules/.cache/../../../outside/victim.txt"] }],
        roots: sb.roots,
        declared,
        downloader: bufferDownloader(blobs),
      }),
    ).rejects.toThrow("..")
    expect(readFileSync(victim, "utf8")).toBe("untouched\n")

    await expect(
      restoreCacheLayers({
        layers: [{ url: "mem://empty", sha256: emptyPack.sha256, deleted: ["w/src.txt"] }],
        roots: sb.roots,
        declared,
        downloader: bufferDownloader(blobs),
      }),
    ).rejects.toThrow("outside the declared paths")
    expect(readFileSync(undeclared, "utf8")).toBe("keep\n")
  })

  it("rejects a corrupted layer in restoreCacheLayers", { timeout: 60_000 }, async () => {
    const sb = sandbox()
    const cacheDir = join(sb.workdir, "node_modules/.cache")
    mkdirSync(cacheDir, { recursive: true })
    writeFileSync(join(cacheDir, "a.txt"), "hello\n")
    const declared = [resolveCachePath("node_modules/.cache", sb.roots)]

    const full = await archiveCacheSmart({
      paths: declared,
      roots: sb.roots,
      stage: join(sb.base, "stage"),
      out: join(sb.base, "full.tar.zst"),
      memoryBudgetBytes: 1024 * 1024,
    })
    if (full?.kind !== "full") throw new Error("expected full")
    const blobs = new Map([["mem://bad", sourceToBuffer(full.source)]])

    await expect(
      restoreCacheLayers({
        layers: [{ url: "mem://bad", sha256: "0".repeat(64) }],
        roots: sb.roots,
        declared,
        downloader: bufferDownloader(blobs),
      }),
    ).rejects.toBeInstanceOf(DigestMismatch)
  })

  it("falls back to full archive when chainDepth >= 7 or changed > 50%", { timeout: 60_000 }, async () => {
    const sb = sandbox()
    const cacheDir = join(sb.workdir, "node_modules/.cache")
    mkdirSync(cacheDir, { recursive: true })
    writeFileSync(join(cacheDir, "a.txt"), "a".repeat(100))
    const declared = [resolveCachePath("node_modules/.cache", sb.roots)]
    const snap = await snapshotCachePaths(declared, sb.roots)

    // Modify > 50% of bytes and files
    writeFileSync(join(cacheDir, "a.txt"), "b".repeat(200))
    writeFileSync(join(cacheDir, "b.txt"), "c".repeat(200))
    const resBigDiff = await archiveCacheSmart({
      paths: declared,
      roots: sb.roots,
      stage: join(sb.base, "stage-diff"),
      out: join(sb.base, "full-diff.tar.zst"),
      memoryBudgetBytes: 1024 * 1024,
      deltaFrom: { hitSha256: "a".repeat(64), hitSnapshot: snap, chainDepth: 0 },
    })
    expect(resBigDiff?.kind).toBe("full")

    // Chain depth at 7 -> next would be 8 (> max 7 for deltaFrom), must reset to full
    const resMaxDepth = await archiveCacheSmart({
      paths: declared,
      roots: sb.roots,
      stage: join(sb.base, "stage-depth"),
      out: join(sb.base, "full-depth.tar.zst"),
      memoryBudgetBytes: 1024 * 1024,
      deltaFrom: { hitSha256: "a".repeat(64), hitSnapshot: snap, chainDepth: 7 },
    })
    expect(resMaxDepth?.kind).toBe("full")
  })

  it("spills to out file transparently when compressed archive exceeds memoryBudgetBytes", { timeout: 60_000 }, async () => {
    const sb = sandbox()
    const cacheDir = join(sb.workdir, "node_modules/.cache")
    mkdirSync(cacheDir, { recursive: true })
    writeFileSync(join(cacheDir, "random.bin"), randomBytes(512 * 1024))
    const declared = [resolveCachePath("node_modules/.cache", sb.roots)]
    const outPath = join(sb.base, "spilled.tar.zst")

    const spilled = await archiveCacheSmart({
      paths: declared,
      roots: sb.roots,
      stage: join(sb.base, "stage-spill"),
      out: outPath,
      memoryBudgetBytes: 1024, // 1 KiB budget -> forces spill
    })
    expect(spilled?.kind).toBe("full")
    if (spilled?.kind !== "full") throw new Error("expected full")
    expect(spilled.source).toEqual({ kind: "file", path: outPath })
    const fileBytes = readFileSync(outPath)
    expect(spilled.bytes).toBe(fileBytes.length)
    expect(spilled.sha256).toBe(sha256(fileBytes))
  })

  it("snapshotCachePaths skips symlinks outside roots and diffCacheSnapshots ignores unsafe paths", { timeout: 60_000 }, async () => {
    const sb = sandbox()
    const outsideDir = join(sb.outside, "secret")
    mkdirSync(outsideDir, { recursive: true })
    writeFileSync(join(outsideDir, "key.txt"), "secret\n")
    mkdirSync(join(sb.workdir, "node_modules"), { recursive: true })
    symlinkSync(outsideDir, join(sb.workdir, "node_modules/.cache"))

    const declared = [resolveCachePath("node_modules/.cache", sb.roots)]
    const snap = await snapshotCachePaths(declared, sb.roots)
    // The declared path itself is a symlink to outside; it is recorded as a symlink, never traversed into outsideDir.
    expect(snap.entries["w/node_modules/.cache"]?.type).toBe("symlink")
    expect(snap.entries["w/node_modules/.cache/key.txt"]).toBeUndefined()
    expect(snap.fileCount).toBe(0)

    const diff = diffCacheSnapshots(
      { entries: { "w/../evil": { type: "file", size: 1, mtimeMs: 1, mode: 0o644 } }, totalBytes: 1, fileCount: 1 },
      { entries: { "w/../evil2": { type: "file", size: 1, mtimeMs: 1, mode: 0o644 } }, totalBytes: 1, fileCount: 1 },
    )
    expect(diff.unchanged).toBe(true)
  })
})
