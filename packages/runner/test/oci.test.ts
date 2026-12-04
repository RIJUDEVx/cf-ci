/**
 * Failure modes this proves, in order of how silently they would hurt:
 *  - a layer writing outside the rootfs (`..`, absolute names, a symlink on the way, a planted link
 *    swapped for a directory) is refused, never written;
 *  - a manifest fetched by digest that is not the digest is refused, not unpacked;
 *  - a blob whose bytes are not its digest is deleted, never trusted or unpacked;
 *  - corrupt tar (bad checksum, truncation) fails the unpack instead of leaving a half-image;
 *  - device nodes never become host devices;
 *  - a whiteout removes only what it names; an opaque directory hides only lower layers.
 */
import { createHash } from "node:crypto"
import { mkdtempSync } from "node:fs"
import { chmod, lstat, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer, type IncomingMessage, type Server } from "node:http"
import { gzipSync } from "node:zlib"
import { createZstdCompress } from "node:zlib"
import { Readable } from "node:stream"
import { describe, expect, it } from "vitest"
import { downloadBlob, fetchImageConfig, fetchImageManifest, OciDigestMismatch, OciRefused } from "../src/oci/client.ts"
import { ensureServiceImages } from "../src/oci/index.ts"
import { normalizedRepo, parseRef } from "@cf-ci/plan"
import { digestHex, freshDigest, isComplete, markComplete, clearImage, readRefs, writeRefs, REFS_MAX_AGE_MILLIS } from "../src/oci/store.ts"
import { unpackLayers } from "../src/oci/unpack.ts"

const LEASE = "lease-token-9c1e"

describe("ref", () => {
  it("fills Docker defaults: registry, library/, latest", () => {
    expect(parseRef("postgres")).toMatchObject({ registry: "docker.io", repository: "library/postgres", tag: "latest", digest: undefined })
    expect(normalizedRepo(parseRef("postgres"))).toBe("docker.io/library/postgres")
  })

  it("keeps explicit tags, digests, registries and ports", () => {
    expect(parseRef("pgvector/pgvector:pg18")).toMatchObject({ registry: "docker.io", repository: "pgvector/pgvector", tag: "pg18" })
    const digest = "sha256:" + "ab".repeat(32)
    expect(parseRef(`img@${digest}`)).toMatchObject({ registry: "docker.io", repository: "library/img", tag: undefined, digest })
    expect(parseRef("ghcr.io/org/img:v1")).toMatchObject({ registry: "ghcr.io", repository: "org/img", tag: "v1" })
    expect(parseRef("localhost:5000/img")).toMatchObject({ registry: "localhost:5000", repository: "img", tag: "latest" })
  })

  it("refuses what cannot name an image", () => {
    for (const bad of ["", "UPPER/img", "a/./b", "a/../b", "/abs", "img:", "a:b:c", "img@sha256:xyz", "a//b", ".", "a/"]) {
      expect(() => parseRef(bad), bad).toThrow()
    }
  })
})

// ── tar builder ─────────────────────────────────────────────────────────────

interface TestEntry {
  readonly name: string
  readonly type: "file" | "dir" | "symlink" | "hardlink" | "char"
  readonly body?: string
  readonly link?: string
  readonly mode?: number
  readonly uid?: number
  readonly gid?: number
}

function header(entry: TestEntry): Buffer {
  const out = Buffer.alloc(512)
  const name = Buffer.from(entry.name)
  if (name.length > 100) throw new Error("test names stay short")
  name.copy(out, 0)
  const octal = (value: number, at: number, length: number): void => {
    out.write(value.toString(8).padStart(length - 1, "0") + "\0", at)
  }
  const typeflag = entry.type === "file" ? "0" : entry.type === "dir" ? "5" : entry.type === "symlink" ? "2" : entry.type === "hardlink" ? "1" : "3"
  octal(entry.mode ?? (entry.type === "dir" ? 0o755 : 0o644), 100, 8)
  octal(entry.uid ?? 0, 108, 8)
  octal(entry.gid ?? 0, 116, 8)
  const size = entry.type === "file" ? Buffer.byteLength(entry.body ?? "") : 0
  octal(size, 124, 12)
  out.write("        ", 148)
  out.write(typeflag, 156)
  out.write("ustar\0", 257)
  if (entry.link !== undefined) Buffer.from(entry.link).copy(out, 157)
  let sum = 0
  for (const byte of out) sum += byte
  out.write(sum.toString(8).padStart(6, "0") + "\0 ", 148)
  return out
}

function tarOf(entries: TestEntry[]): Buffer {
  const parts: Buffer[] = []
  for (const entry of entries) {
    parts.push(header(entry))
    if (entry.type === "file") {
      const body = Buffer.from(entry.body ?? "")
      parts.push(body, Buffer.alloc((512 - (body.length % 512)) % 512))
    }
  }
  parts.push(Buffer.alloc(1024))
  return Buffer.concat(parts)
}

async function zstdOf(data: Buffer): Promise<Buffer> {
  const chunks: Buffer[] = []
  const source = Readable.from([data])
  const codec = createZstdCompress()
  for await (const chunk of source.pipe(codec)) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks)
}

async function layerFile(dir: string, name: string, entries: TestEntry[], compress: "plain" | "gzip" | "zstd" = "plain"): Promise<string> {
  const tar = tarOf(entries)
  const bytes = compress === "plain" ? tar : compress === "gzip" ? gzipSync(tar) : await zstdOf(tar)
  const file = join(dir, name)
  await writeFile(file, bytes)
  return file
}

const rootfsIn = (suffix = ""): string => mkdtempSync(join(tmpdir(), `cf-ci-oci${suffix}-`))

// ── unpack ──────────────────────────────────────────────────────────────────

describe("unpack", () => {
  it("applies files, directories, symlinks, hardlinks, modes and owners in layer order", async () => {
    const dir = rootfsIn()
    const rootfs = join(dir, "rootfs")
    const lower = await layerFile(dir, "lower.tar", [
      { name: "etc/", type: "dir", mode: 0o755 },
      { name: "etc/app.conf", type: "file", body: "v1\n", mode: 0o600 },
      { name: "bin/tool", type: "file", body: "x\n", mode: 0o4755 },
      { name: "lib", type: "symlink", link: "usr/lib" },
      { name: "usr/", type: "dir" },
      { name: "usr/lib/", type: "dir" },
      { name: "usr/lib/real", type: "file", body: "r\n" },
      { name: "hard", type: "hardlink", link: "etc/app.conf" },
    ])
    const upper = await layerFile(dir, "upper.tar", [{ name: "etc/app.conf", type: "file", body: "v2\n", mode: 0o600 }])
    await unpackLayers([lower, upper], rootfs)

    expect(await readFile(join(rootfs, "etc", "app.conf"), "utf8")).toBe("v2\n")
    expect((await stat(join(rootfs, "bin", "tool"))).mode & 0o7777).toBe(0o4755)
    expect(await readFile(join(rootfs, "hard"), "utf8")).toBe("v1\n")
    expect(await readFile(join(rootfs, "lib", "real"), "utf8")).toBe("r\n")
    if (typeof process.getuid === "function" && process.getuid() === 0) {
      expect((await stat(join(rootfs, "etc", "app.conf"))).uid).toBe(0)
    }
    await rm(dir, { recursive: true, force: true })
  })

  it("unpacks gzip and zstd layers as well as plain tar", async () => {
    for (const compress of ["plain", "gzip", "zstd"] as const) {
      const dir = rootfsIn()
      const rootfs = join(dir, "rootfs")
      const file = await layerFile(dir, `l.tar.${compress}`, [{ name: "a.txt", type: "file", body: `${compress}\n` }], compress)
      await unpackLayers([file], rootfs)
      expect(await readFile(join(rootfs, "a.txt"), "utf8")).toBe(`${compress}\n`)
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("whiteouts remove exactly what they name; opaque directories hide lower layers only", async () => {
    const dir = rootfsIn()
    const rootfs = join(dir, "rootfs")
    const lower = await layerFile(dir, "lower.tar", [
      { name: "gone.txt", type: "file", body: "x\n" },
      { name: "keep.txt", type: "file", body: "k\n" },
      { name: "d/", type: "dir" },
      { name: "d/old", type: "file", body: "o\n" },
      { name: "e/", type: "dir" },
      { name: "e/old", type: "file", body: "o\n" },
    ])
    const upper = await layerFile(dir, "upper.tar", [
      { name: ".wh.gone.txt", type: "file", body: "" },
      { name: "d/.wh..wh..opq", type: "file", body: "" },
      { name: "d/new", type: "file", body: "n\n" },
    ])
    await unpackLayers([lower, upper], rootfs)

    await expect(stat(join(rootfs, "gone.txt"))).rejects.toThrow()
    expect(await readFile(join(rootfs, "keep.txt"), "utf8")).toBe("k\n")
    await expect(stat(join(rootfs, "d", "old"))).rejects.toThrow()
    expect(await readFile(join(rootfs, "d", "new"), "utf8")).toBe("n\n")
    expect(await readFile(join(rootfs, "e", "old"), "utf8")).toBe("o\n")
    await rm(dir, { recursive: true, force: true })
  })

  it("refuses .. segments without writing anything, and reads ./ and / as the image's root", async () => {
    for (const name of ["../up.txt", "a/../../up.txt", "/../up.txt"]) {
      const dir = rootfsIn()
      const rootfs = join(dir, "rootfs")
      const file = await layerFile(dir, "evil.tar", [{ name, type: "file", body: "evil\n" }])
      await expect(unpackLayers([file], rootfs), name).rejects.toThrow(/layer refused/)
      await expect(readdir(rootfs).catch(() => [] as string[]), name).resolves.toEqual([])
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("unpacks what real images contain: a ./ root, writes under a linked directory, a directory made a link, a late opaque marker", async () => {
    const dir = rootfsIn()
    const rootfs = join(dir, "rootfs")
    const one = await layerFile(dir, "1.tar", [
      { name: "./", type: "dir" }, { name: "./usr/lib/", type: "dir" }, { name: "lib", type: "symlink", link: "usr/lib" }, { name: "abs", type: "symlink", link: "/usr/lib" },
      { name: "data/", type: "dir" }, { name: "data/old", type: "file", body: "old\n" }, { name: "hidden/", type: "dir" }, { name: "hidden/low", type: "file", body: "low\n" },
    ])
    const two = await layerFile(dir, "2.tar", [
      { name: "lib/a", type: "file", body: "a\n" }, { name: "/abs/b", type: "file", body: "b\n" },
      { name: "data", type: "symlink", link: "usr" }, { name: "hidden/new", type: "file", body: "new\n" }, { name: "hidden/.wh..wh..opq", type: "file", body: "" },
    ])
    await unpackLayers([one, two], rootfs)
    expect(await readFile(join(rootfs, "usr/lib/a"), "utf8")).toBe("a\n")
    expect(await readFile(join(rootfs, "usr/lib/b"), "utf8")).toBe("b\n")
    expect((await lstat(join(rootfs, "data"))).isSymbolicLink()).toBe(true)
    expect(await readdir(join(rootfs, "hidden"))).toEqual(["new"])
    await rm(dir, { recursive: true, force: true })
  })

  it("a link never leads out: not a file under one, not a whiteout target, not a replaced directory", async () => {
    const outside = rootfsIn("-outside")
    const outsideFile = join(outside, "victim.txt")
    await writeFile(outsideFile, "safe\n")

    const dir = rootfsIn()
    const rootfs = join(dir, "rootfs")
    // A symlink pointing at a real directory elsewhere, then a file "under" it.
    const evil = await layerFile(dir, "evil.tar", [
      { name: "link", type: "symlink", link: outside },
      { name: "link/pwned.txt", type: "file", body: "pwned\n" },
    ])
    await unpackLayers([evil], rootfs)
    expect(await readdir(outside)).toEqual(["victim.txt"])
    expect(await readFile(join(rootfs, outside, "pwned.txt"), "utf8")).toBe("pwned\n")

    // A whiteout whose name resolves through a planted link refuses instead of unlinking outside.
    const dir2 = rootfsIn()
    const rootfs2 = join(dir2, "rootfs")
    const evil2 = await layerFile(dir2, "evil2.tar", [
      { name: "link", type: "symlink", link: outside },
      { name: "link/.wh.victim.txt", type: "file", body: "" },
    ])
    await unpackLayers([evil2], rootfs2)
    expect(await readFile(outsideFile, "utf8")).toBe("safe\n")

    // A directory entry over a link must not change the directory the link points at.
    const dir3 = rootfsIn()
    await chmod(outside, 0o750)
    await unpackLayers([await layerFile(dir3, "evil3.tar", [{ name: "link", type: "symlink", link: outside }, { name: "link/", type: "dir", mode: 0o777 }, { name: "up", type: "symlink", link: "../../../../.." }, { name: "up/x", type: "file", body: "x" }])], join(dir3, "rootfs"))
    expect((await lstat(outside)).mode & 0o777).toBe(0o750)
    expect(await readFile(join(dir3, "rootfs", "x"), "utf8")).toBe("x")
    await rm(dir3, { recursive: true, force: true })

    await rm(dir, { recursive: true, force: true })
    await rm(dir2, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  })

  it("refuses hard links to directories, missing files and anything outside the rootfs", async () => {
    for (const link of ["../outside.txt", "/abs.txt", "missing.txt"]) {
      const dir = rootfsIn()
      const file = await layerFile(dir, "evil.tar", [{ name: "h", type: "hardlink", link }])
      await expect(unpackLayers([file], join(dir, "rootfs")), link).rejects.toThrow()
      await rm(dir, { recursive: true, force: true })
    }
    const dir = rootfsIn()
    const file = await layerFile(dir, "evil.tar", [
      { name: "d/", type: "dir" },
      { name: "h", type: "hardlink", link: "d" },
    ])
    await expect(unpackLayers([file], join(dir, "rootfs"))).rejects.toThrow(/non-file/)
    await rm(dir, { recursive: true, force: true })
  })

  it("ignores character and block devices instead of creating them", async () => {
    const dir = rootfsIn()
    const rootfs = join(dir, "rootfs")
    const file = await layerFile(dir, "dev.tar", [
      { name: "null", type: "char" },
      { name: "ok.txt", type: "file", body: "ok\n" },
    ])
    await unpackLayers([file], rootfs)
    expect(await readFile(join(rootfs, "ok.txt"), "utf8")).toBe("ok\n")
    const info = await lstat(join(rootfs, "null")).catch(() => undefined)
    expect(info).toBeUndefined()
    await rm(dir, { recursive: true, force: true })
  })

  it("fails a corrupt archive instead of marking a half-image: bad checksum and truncation", async () => {
    const dir = rootfsIn()
    const good = tarOf([{ name: "ok.txt", type: "file", body: "ok\n" }])
    const bad = Buffer.from(good)
    bad[100] = (bad[100] ?? 0) ^ 0xff
    const badFile = join(dir, "bad.tar")
    await writeFile(badFile, bad)
    await expect(unpackLayers([badFile], join(dir, "rootfs"))).rejects.toThrow(/checksum/)

    const short = good.subarray(0, 100)
    const shortFile = join(dir, "short.tar")
    await writeFile(shortFile, short)
    await expect(unpackLayers([shortFile], join(dir, "rootfs"))).rejects.toThrow(/truncat/)
    await rm(dir, { recursive: true, force: true })
  })
})

// ── fake control plane ──────────────────────────────────────────────────────

interface RouteHandler {
  (req: IncomingMessage, body: Buffer): { readonly status: number; readonly headers?: Record<string, string>; readonly body: Buffer }
}

class FakeRegistry {
  readonly seen: string[] = []
  readonly routes = new Map<string, RouteHandler>()
  readonly #server: Server
  #port = 0

  constructor() {
    this.#server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on("data", (chunk: Buffer) => chunks.push(chunk))
      req.on("end", () => {
        try {
          this.seen.push(`${req.method} ${req.url} auth=${req.headers["authorization"] ?? "none"}`)
          const raw = new URL(req.url ?? "/", "http://x").pathname
          let path = raw
          try {
            path = decodeURIComponent(raw)
          } catch {
            res.statusCode = 400
            res.end("bad path")
            return
          }
          const handler = this.routes.get(`${req.method} ${path}`)
          if (handler === undefined) {
            res.statusCode = 404
            res.end("no route")
            return
          }
          const reply = handler(req, Buffer.concat(chunks))
          res.statusCode = reply.status
          for (const [name, value] of Object.entries(reply.headers ?? {})) res.setHeader(name, value)
          res.end(reply.body)
        } catch {
          res.statusCode = 500
          res.end("handler failed")
        }
      })
    })
  }

  get url(): string {
    return `http://127.0.0.1:${this.#port}`
  }

  async listen(): Promise<void> {
    await new Promise<void>((resolve) => this.#server.listen(0, "127.0.0.1", () => resolve()))
    this.#port = (this.#server.address() as { port: number }).port
  }

  async close(): Promise<void> {
    this.#server.closeAllConnections()
    await new Promise<void>((resolve) => this.#server.close(() => resolve()))
  }
}

const sha256 = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex")

const jsonRoute = (status: number, value: unknown, headers: Record<string, string> = {}): RouteHandler =>
  () => ({ status, headers: { "content-type": "application/json", ...headers }, body: Buffer.from(JSON.stringify(value)) })

describe("client", () => {
  it("resolves a tag, picks linux/amd64 from an index, verifies digests and streams blobs", async () => {
    const fake = new FakeRegistry()
    const config = { config: { Env: ["PG=1"], User: "", WorkingDir: "/", Entrypoint: ["/entry.sh"], Cmd: ["postgres"] } }
    const configBytes = Buffer.from(JSON.stringify(config))
    const configDigest = `sha256:${sha256(configBytes)}`
    const layerBytes = tarOf([{ name: "ready", type: "file", body: "yes\n" }])
    const layerDigest = `sha256:${sha256(layerBytes)}`
    const amd64 = { mediaType: "application/vnd.docker.distribution.manifest.v2+json", config: { mediaType: "x", digest: configDigest, size: configBytes.length }, layers: [{ mediaType: "application/vnd.oci.image.layer.v1.tar", digest: layerDigest, size: layerBytes.length }] }
    const amd64Bytes = Buffer.from(JSON.stringify(amd64))
    const amd64Digest = `sha256:${sha256(amd64Bytes)}`
    const arm64 = { ...amd64, layers: [] }
    const index = {
      mediaType: "application/vnd.oci.image.index.v1+json",
      manifests: [
        { mediaType: "x", digest: `sha256:${sha256(Buffer.from(JSON.stringify(arm64)))}`, size: 10, platform: { os: "linux", architecture: "arm64" } },
        { mediaType: amd64.mediaType, digest: amd64Digest, size: amd64Bytes.length, platform: { os: "linux", architecture: "amd64" } },
      ],
    }
    fake.routes.set("GET /oci/docker.io/library/db/manifests/pg18", (req) => {
      if (req.headers["authorization"] !== `Bearer ${LEASE}`) return { status: 401, body: Buffer.from("no lease") }
      return { status: 200, headers: { "content-type": "application/json", "docker-content-digest": `sha256:${sha256(Buffer.from(JSON.stringify(index)))}` }, body: Buffer.from(JSON.stringify(index)) }
    })
    fake.routes.set(`GET /oci/docker.io/library/db/manifests/${amd64Digest}`, jsonRoute(200, amd64, { "docker-content-digest": amd64Digest }))
    fake.routes.set(`GET /oci/docker.io/library/db/blobs/${configDigest}`, () => ({ status: 200, body: configBytes }))
    fake.routes.set(`GET /oci/docker.io/library/db/blobs/${layerDigest}`, () => ({ status: 200, body: layerBytes }))
    await fake.listen()
    try {
      const client = { baseUrl: fake.url, lease: LEASE }
      const ref = parseRef("db:pg18")
      const manifest = await fetchImageManifest(client, ref)
      expect(manifest.digest).toBe(amd64Digest)
      const imageConfig = await fetchImageConfig(client, ref, manifest.config)
      expect(imageConfig).toMatchObject({ env: ["PG=1"], entrypoint: ["/entry.sh"], cmd: ["postgres"] })
      const dest = join(mkdtempSync(join(tmpdir(), "cf-ci-blob-")), "layer.tar")
      const firstLayer = manifest.layers[0]
      if (firstLayer === undefined) throw new Error("test image has no layer")
      await downloadBlob(client, ref, firstLayer, dest)
      expect(await readFile(dest, "utf8")).toContain("yes")
      expect(fake.seen.every((line) => line.includes(`auth=Bearer ${LEASE}`))).toBe(true)
    } finally {
      await fake.close()
    }
  })

  it("refuses a manifest fetched by digest that is not the digest, and deletes a tampered blob", async () => {
    const fake = new FakeRegistry()
    const digest = `sha256:${"a".repeat(64)}`
    fake.routes.set(`GET /oci/docker.io/library/db/manifests/${digest}`, jsonRoute(200, { mediaType: "x", config: { mediaType: "x", digest, size: 1 }, layers: [] }))
    const bad = Buffer.from("not the bytes")
    fake.routes.set(`GET /oci/docker.io/library/db/blobs/${digest}`, () => ({ status: 200, body: bad }))
    await fake.listen()
    try {
      const client = { baseUrl: fake.url, lease: LEASE }
      await expect(fetchImageManifest(client, { ...parseRef("db"), digest, tag: undefined })).rejects.toThrow(OciDigestMismatch)
      const dest = join(mkdtempSync(join(tmpdir(), "cf-ci-blob-")), "layer.tar")
      await expect(downloadBlob(client, parseRef("db"), { mediaType: "x", digest, size: bad.length }, dest)).rejects.toThrow(OciDigestMismatch)
      await expect(stat(dest).catch(() => undefined)).resolves.toBeUndefined()
    } finally {
      await fake.close()
    }
  })

  it("retries a 500 and then succeeds; a 404 is final", async () => {
    const fake = new FakeRegistry()
    let tries = 0
    const manifest = {
      mediaType: "application/vnd.docker.distribution.manifest.v2+json",
      config: { mediaType: "x", digest: `sha256:${"b".repeat(64)}`, size: 2 },
      layers: [],
    }
    fake.routes.set("GET /oci/docker.io/library/db/manifests/latest", () => {
      tries += 1
      if (tries < 3) return { status: 500, body: Buffer.from("boom") }
      return { status: 200, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(manifest)) }
    })
    fake.routes.set("GET /oci/docker.io/library/nope/manifests/latest", jsonRoute(404, { error: "no" }))
    await fake.listen()
    try {
      const client = { baseUrl: fake.url, lease: LEASE }
      const manifest = await fetchImageManifest(client, parseRef("db"))
      expect(tries).toBe(3)
      expect(manifest.layers).toEqual([])
      await expect(fetchImageManifest(client, parseRef("nope"))).rejects.toThrow(OciRefused)
    } finally {
      await fake.close()
    }
  })

  it("refuses an index with no linux/amd64 entry, naming what it has", async () => {
    const fake = new FakeRegistry()
    fake.routes.set(
      "GET /oci/docker.io/library/db/manifests/latest",
      jsonRoute(200, {
        mediaType: "application/vnd.oci.image.index.v1+json",
        manifests: [{ mediaType: "x", digest: `sha256:${"c".repeat(64)}`, size: 1, platform: { os: "linux", architecture: "arm64" } }],
      }),
    )
    await fake.listen()
    try {
      await expect(fetchImageManifest({ baseUrl: fake.url, lease: LEASE }, parseRef("db"))).rejects.toThrow(/arm64/)
    } finally {
      await fake.close()
    }
  })
})

// ── store ───────────────────────────────────────────────────────────────────

describe("store", () => {
  it("tracks completion with an atomic marker and reads refs with a 24 h horizon", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cf-ci-store-"))
    const digest = `sha256:${"d".repeat(64)}`
    expect(await isComplete(dir, digest)).toBe(false)
    await markComplete(dir, digest)
    expect(await isComplete(dir, digest)).toBe(true)
    await clearImage(dir, digest)
    expect(await isComplete(dir, digest)).toBe(false)

    expect(freshDigest({}, "img", Date.now())).toBeUndefined()
    const now = Date.now()
    await writeRefs(dir, { img: { digest, at: now } })
    const refs = await readRefs(dir)
    expect(freshDigest(refs, "img", now)).toBe(digest)
    expect(freshDigest(refs, "img", now + REFS_MAX_AGE_MILLIS + 1)).toBeUndefined()
    expect(freshDigest(refs, "img", now - 1)).toBeUndefined()
    expect(digestHex(digest)).toBe("d".repeat(64))
    await rm(dir, { recursive: true, force: true })
  })

  it("a corrupt refs file reads as empty instead of failing the boot", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cf-ci-store-"))
    await writeFile(join(dir, "refs.json"), "{oops")
    expect(await readRefs(dir)).toEqual({})
    await rm(dir, { recursive: true, force: true })
  })
})

// ── ensureServiceImages ──────────────────────────────────────────────────────

describe("ensureServiceImages", () => {
  it("pulls once, then reuses the unpack with no network; stale refs re-resolve but skip blobs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cf-ci-ensure-"))
    process.env["CF_CI_OCI_DIR"] = dir
    const fake = new FakeRegistry()
    const counts = { manifests: 0, blobs: 0 }
    const configBytes = Buffer.from(JSON.stringify({ config: { Env: [], User: "", WorkingDir: "/", Entrypoint: ["/run"], Cmd: [] } }))
    const configDigest = `sha256:${sha256(configBytes)}`
    const layerBytes = tarOf([{ name: "srv/ready", type: "file", body: "yes\n" }])
    const layerDigest = `sha256:${sha256(layerBytes)}`
    const manifest = {
      mediaType: "application/vnd.docker.distribution.manifest.v2+json",
      config: { mediaType: "x", digest: configDigest, size: configBytes.length },
      layers: [{ mediaType: "application/vnd.oci.image.layer.v1.tar", digest: layerDigest, size: layerBytes.length }],
    }
    const manifestBytes = Buffer.from(JSON.stringify(manifest))
    const manifestDigest = `sha256:${sha256(manifestBytes)}`
    fake.routes.set("GET /oci/docker.io/library/db/manifests/pg18", () => {
      counts.manifests += 1
      return { status: 200, headers: { "docker-content-digest": manifestDigest }, body: manifestBytes }
    })
    fake.routes.set(`GET /oci/docker.io/library/db/blobs/${configDigest}`, () => {
      counts.blobs += 1
      return { status: 200, body: configBytes }
    })
    fake.routes.set(`GET /oci/docker.io/library/db/blobs/${layerDigest}`, () => {
      counts.blobs += 1
      return { status: 200, body: layerBytes }
    })
    await fake.listen()
    try {
      const spec = { name: "db", ref: "db:pg18", env: {}, command: [], readyPort: undefined, readyMillis: 1000 }
      const client = { baseUrl: fake.url, lease: LEASE }
      const first = await ensureServiceImages([spec], client)
      expect(first).toHaveLength(1)
      expect(first[0]?.digest).toBe(manifestDigest)
      expect(await readFile(join(first[0]?.rootfs ?? "", "srv", "ready"), "utf8")).toBe("yes\n")
      expect(counts).toEqual({ manifests: 1, blobs: 2 })

      fake.seen.length = 0
      const second = await ensureServiceImages([spec], client)
      expect(second[0]?.digest).toBe(manifestDigest)
      expect(fake.seen).toEqual([])

      // Stale refs re-resolve the tag, but the complete unpack means no blob is fetched again.
      const refs = await readRefs(dir)
      await writeRefs(dir, { "db:pg18": { digest: refs["db:pg18"]?.digest ?? "", at: Date.now() - REFS_MAX_AGE_MILLIS - 1 } })
      fake.seen.length = 0
      await ensureServiceImages([spec], client)
      expect(fake.seen.filter((line) => line.includes("/manifests/"))).toHaveLength(1)
      expect(fake.seen.filter((line) => line.includes("/blobs/"))).toHaveLength(0)
    } finally {
      delete process.env["CF_CI_OCI_DIR"]
      await fake.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("downloads a shared layer once for two services and names the failing service", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cf-ci-ensure-"))
    process.env["CF_CI_OCI_DIR"] = dir
    const fake = new FakeRegistry()
    let blobHits = 0
    const configBytes = Buffer.from(JSON.stringify({ config: { Env: [], User: "", WorkingDir: "/", Entrypoint: ["/run"], Cmd: [] } }))
    const configDigest = `sha256:${sha256(configBytes)}`
    const layerBytes = tarOf([{ name: "f", type: "file", body: "f\n" }])
    const layerDigest = `sha256:${sha256(layerBytes)}`
    const manifestOf = (name: string): Buffer =>
      Buffer.from(JSON.stringify({
        mediaType: "application/vnd.docker.distribution.manifest.v2+json",
        config: { mediaType: "x", digest: configDigest, size: configBytes.length },
        layers: [{ mediaType: "t", digest: layerDigest, size: layerBytes.length }],
        name,
      }))
    for (const tag of ["one", "two"]) {
      const bytes = manifestOf(tag)
      fake.routes.set(`GET /oci/docker.io/library/db/manifests/${tag}`, () => ({ status: 200, headers: { "docker-content-digest": `sha256:${sha256(bytes)}` }, body: bytes }))
    }
    fake.routes.set(`GET /oci/docker.io/library/db/blobs/${configDigest}`, () => {
      blobHits += 1
      return { status: 200, body: configBytes }
    })
    fake.routes.set(`GET /oci/docker.io/library/db/blobs/${layerDigest}`, () => {
      blobHits += 1
      return { status: 200, body: layerBytes }
    })
    await fake.listen()
    try {
      const client = { baseUrl: fake.url, lease: LEASE }
      const images = await ensureServiceImages(
        [
          { name: "a", ref: "db:one", env: {}, command: [], readyPort: undefined, readyMillis: 1000 },
          { name: "b", ref: "db:two", env: {}, command: [], readyPort: undefined, readyMillis: 1000 },
        ],
        client,
      )
      expect(images).toHaveLength(2)
      expect(blobHits).toBe(2)
      await expect(ensureServiceImages([{ name: "zzz", ref: "missing:tag", env: {}, command: [], readyPort: undefined, readyMillis: 1 }], client)).rejects.toThrow(
        /service "zzz"/,
      )
    } finally {
      delete process.env["CF_CI_OCI_DIR"]
      await fake.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

})

describe("zstd", () => {
  it("is available in this runtime", async () => {
    const out = await zstdOf(Buffer.from("hello\n"))
    expect(out.length).toBeGreaterThan(0)
  })
})
