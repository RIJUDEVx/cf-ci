/**
 * Failure modes this proves, in order of how silently they would hurt:
 *  - an undeclared repository is refused before the upstream is touched (no oracle for private names);
 *  - a realm that is not https, or is an IP or localhost, is refused before any credential flows;
 *  - Authorization is dropped when a blob redirect crosses hosts;
 *  - a manifest fetched by digest that is not the digest is not cached or served;
 *  - layer bytes that do not hash to their digest are not stored and not served;
 *  - a cached entry whose metadata disagrees with its key is dropped and fetched again;
 *  - a tag older than 10 minutes is re-resolved; a fresh one costs no upstream request.
 * The registry and the bucket are fakes; the Worker boundary (R2, 128 MB) is NOT proven here.
 */
import { createHash } from "node:crypto"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { describe, expect, it } from "vitest"
import type { Bucket, BucketBody, BucketGetOptions, BucketHead, BucketPutOptions, BucketValue, BucketListResult } from "@cf-ci/blobs"
import { assertRealm, clearTokenCache, ociRoute, TAG_CACHE_MILLIS } from "../src/oci.ts"

const sha256 = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex")

/**
 * `FixedLengthStream` is a workerd/browser global, not a Node one. The route relies on it for the
 * known-length R2 put; tests polyfill the same contract (exact bytes or an error).
 */
class TestFixedLengthStream {
  readonly readable: ReadableStream<Uint8Array>
  readonly writable: WritableStream<Uint8Array>
  constructor(length: number) {
    let written = 0
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined
    this.readable = new ReadableStream<Uint8Array>({ start(c): void { controller = c } })
    const fail = (error: unknown): void => {
      try {
        controller?.error(error)
      } catch {
        // Already closed.
      }
    }
    this.writable = new WritableStream<Uint8Array>({
      write(chunk): void {
        written += chunk.byteLength
        if (written > length) {
          const error = new Error(`wrote ${written} bytes of ${length}`)
          fail(error)
          throw error
        }
        controller?.enqueue(chunk)
      },
      close(): void {
        if (written !== length) fail(new Error(`wrote ${written} bytes of ${length}`))
        else controller?.close()
      },
      abort(reason): void {
        fail(reason)
      },
    })
  }
}
if ((globalThis as Record<string, unknown>)["FixedLengthStream"] === undefined) {
  ;(globalThis as Record<string, unknown>)["FixedLengthStream"] = TestFixedLengthStream
}

// ── fake R2 ─────────────────────────────────────────────────────────────────

interface Entry {
  bytes: Buffer
  customMetadata: Record<string, string>
  contentType: string
}

class FakeBucket implements Bucket {
  readonly store = new Map<string, Entry>()
  puts = 0

  async shaOf(value: BucketValue): Promise<Buffer> {
    if (typeof value === "string") return Buffer.from(value)
    if (value instanceof ArrayBuffer) return Buffer.from(value)
    if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer as ArrayBuffer, value.byteOffset, value.byteLength)
    const chunks: Buffer[] = []
    const reader = (value as ReadableStream<Uint8Array>).getReader()
    for (;;) {
      const { done, value: chunk } = await reader.read()
      if (done) break
      chunks.push(Buffer.from(chunk.buffer as ArrayBuffer, chunk.byteOffset, chunk.byteLength))
    }
    return Buffer.concat(chunks)
  }

  async get(key: string, _options?: BucketGetOptions): Promise<BucketBody | null> {
    const entry = this.store.get(key)
    if (entry === undefined) return null
    const bytes = entry.bytes
    return {
      key,
      size: bytes.length,
      etag: sha256(bytes),
      uploaded: new Date(0),
      customMetadata: { ...entry.customMetadata },
      httpMetadata: { contentType: entry.contentType },
      body: new ReadableStream<Uint8Array>({ start: (c) => { c.enqueue(bytes); c.close() } }),
    }
  }

  async head(key: string): Promise<BucketHead | null> {
    const entry = this.store.get(key)
    if (entry === undefined) return null
    return {
      key,
      size: entry.bytes.length,
      etag: sha256(entry.bytes),
      uploaded: new Date(0),
      customMetadata: { ...entry.customMetadata },
      httpMetadata: { contentType: entry.contentType },
    }
  }

  async put(key: string, value: BucketValue, options?: BucketPutOptions): Promise<BucketHead | null> {
    const bytes = await this.shaOf(value)
    const claimed = typeof options?.sha256 === "string" ? options.sha256 : undefined
    if (claimed !== undefined && sha256(bytes) !== claimed.toLowerCase()) {
      throw new Error(`sha256 mismatch: stored ${sha256(bytes)}, claimed ${claimed}`)
    }
    this.puts += 1
    const meta = { ...(options?.customMetadata ?? {}) }
    const entry: Entry = { bytes, customMetadata: meta, contentType: options?.httpMetadata?.contentType ?? "application/octet-stream" }
    this.store.set(key, entry)
    return { key, size: bytes.length, etag: sha256(bytes), uploaded: new Date(0), customMetadata: meta, httpMetadata: { contentType: entry.contentType } }
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key)
  }

  async list(): Promise<BucketListResult> {
    return { objects: [], truncated: false }
  }

  createMultipartUpload(): never {
    throw new Error("multipart is not used by the OCI route")
  }

  resumeMultipartUpload(): never {
    throw new Error("multipart is not used by the OCI route")
  }
}

// ── fake registry ───────────────────────────────────────────────────────────

interface Upstream {
  readonly base: string
  readonly port: number
  readonly tokenHits: string[]
  readonly manifestHits: string[]
  readonly blobHits: string[]
  readonly cdnAuth: Array<string | undefined>
  readonly cdnPort: number
  close(): Promise<void>
}

async function startUpstream(overrides: {
  readonly challenge?: string
  readonly manifest?: (reference: string) => { readonly status: number; readonly body: Buffer; readonly digest?: string } | undefined
  readonly corruptBlob?: boolean
} = {}): Promise<Upstream> {
  const tokenHits: string[] = []
  const manifestHits: string[] = []
  const blobHits: string[] = []
  const cdnAuth: Array<string | undefined> = []
  const cdnData = new Map<string, Buffer>()

  const cdn = createServer((req, res) => {
    cdnAuth.push(req.headers["authorization"])
    const data = cdnData.get(new URL(req.url ?? "/", "http://x").pathname)
    if (data === undefined) {
      res.statusCode = 404
      res.end("no blob")
      return
    }
    res.statusCode = 200
    res.setHeader("content-length", String(data.length))
    res.end(data)
  })
  await new Promise<void>((resolve) => cdn.listen(0, "127.0.0.1", () => resolve()))
  const cdnPort = (cdn.address() as { port: number }).port

  const layerBytes = Buffer.from("layer-bytes-".repeat(1000))
  const layerDigest = `sha256:${sha256(layerBytes)}`
  cdnData.set(`/cdn/${layerDigest}`, overrides.corruptBlob === true ? Buffer.from("corrupt") : layerBytes)
  const manifestDoc = {
    mediaType: "application/vnd.docker.distribution.manifest.v2+json",
    config: { mediaType: "x", digest: `sha256:${"0".repeat(64)}`, size: 2 },
    layers: [{ mediaType: "application/vnd.oci.image.layer.v1.tar", digest: layerDigest, size: layerBytes.length }],
  }
  const manifestBytes = Buffer.from(JSON.stringify(manifestDoc))
  const manifestDigest = `sha256:${sha256(manifestBytes)}`

  const registry = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://registry.invalid")
    const respond = (status: number, body: Buffer, headers: Record<string, string> = {}): void => {
      res.statusCode = status
      for (const [name, value] of Object.entries(headers)) res.setHeader(name, value)
      res.end(body)
    }
    if (url.pathname === "/token") {
      tokenHits.push(`${url.searchParams.get("service")} ${url.searchParams.get("scope")} auth=${req.headers["authorization"] ?? "none"}`)
      if (req.headers["authorization"] !== undefined) {
        respond(401, Buffer.from("no auth expected"))
        return
      }
      respond(200, Buffer.from(JSON.stringify({ token: "tok", expires_in: 300 })), { "content-type": "application/json" })
      return
    }
    const manifestMatch = /^\/v2\/(.+)\/manifests\/([^/]+)$/.exec(url.pathname)
    if (manifestMatch !== null) {
      manifestHits.push(`${manifestMatch[1]} ${manifestMatch[2]} auth=${req.headers["authorization"] ?? "none"}`)
      const reference = decodeURIComponent(manifestMatch[2] ?? "")
      if (req.headers["authorization"] === undefined) {
        respond(401, Buffer.alloc(0), {
          "www-authenticate": overrides.challenge ?? `Bearer realm="https://registry.test/token",service="registry.test",scope="repository:${manifestMatch[1]}:pull"`,
        })
        return
      }
      const custom = overrides.manifest?.(reference)
      if (custom !== undefined) {
        respond(custom.status, custom.body, { "content-type": "application/json", ...(custom.digest === undefined ? {} : { "docker-content-digest": custom.digest }) })
        return
      }
      // By tag: the manifest for a known tag, 404 otherwise. By digest: the bytes only when it matches.
      if (!reference.includes(":")) {
        if (reference !== "latest" && reference !== "one" && reference !== "two") {
          respond(404, Buffer.from("no such tag"))
          return
        }
        respond(200, manifestBytes, { "content-type": "application/vnd.docker.distribution.manifest.v2+json", "docker-content-digest": manifestDigest })
        return
      }
      if (reference.toLowerCase() === manifestDigest) {
        respond(200, manifestBytes, { "content-type": "application/vnd.docker.distribution.manifest.v2+json", "docker-content-digest": manifestDigest })
        return
      }
      respond(404, Buffer.from("no such manifest"))
      return
    }
    const blobMatch = /^\/v2\/(.+)\/blobs\/([^/]+)$/.exec(url.pathname)
    if (blobMatch !== null) {
      blobHits.push(`${blobMatch[1]} auth=${req.headers["authorization"] ?? "none"}`)
      if (req.headers["authorization"] === undefined) {
        respond(401, Buffer.alloc(0), { "www-authenticate": `Bearer realm="https://registry.test/token",service="registry.test",scope="repository:${blobMatch[1]}:pull"` })
        return
      }
      respond(302, Buffer.alloc(0), { location: `https://cdn.test/cdn/${decodeURIComponent(blobMatch[2] ?? "")}` })
      return
    }
    respond(404, Buffer.from("unknown"))
  })
  await new Promise<void>((resolve) => registry.listen(0, "127.0.0.1", () => resolve()))
  const port = (registry.address() as { port: number }).port

  return {
    base: `http://127.0.0.1:${port}`,
    port,
    tokenHits,
    manifestHits,
    blobHits,
    cdnAuth,
    cdnPort,
    close: async () => {
      registry.closeAllConnections()
      cdn.closeAllConnections()
      await new Promise<void>((resolve) => registry.close(() => resolve()))
      await new Promise<void>((resolve) => cdn.close(() => resolve()))
    },
  }
}

/** The Worker sees `https://registry.test` and `https://registry-1.docker.io`; tests rewire both to the fake. */
const viaRegistryTest = (upstream: Upstream): typeof fetch =>
  ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
    let target = url
    for (const host of ["https://registry.test", "https://registry-1.docker.io"]) {
      if (target.startsWith(host)) target = `${upstream.base}${target.slice(host.length)}`
    }
    if (target.startsWith("https://cdn.test")) target = `http://127.0.0.1:${upstream.cdnPort}${target.slice("https://cdn.test".length)}`
    if (typeof input === "string" || input instanceof URL) return fetch(target, init)
    return fetch(new Request(target, input), init)
  }) as typeof fetch

const ociRequest = (upstream: Upstream, path: string, init: RequestInit = {}): Request =>
  new Request(`https://control-plane.test/attempt/a1/oci/${path}`, { method: "GET", ...init })

describe("assertRealm", () => {
  it("accepts https hosts and refuses http, IPs and localhost", () => {
    expect(assertRealm("https://registry.test/token").hostname).toBe("registry.test")
    for (const bad of ["http://registry.test/token", "https://127.0.0.1/t", "https://10.0.0.5/t", "https://localhost/t", "https://x.localhost/t", "https://[::1]/t", "not a url"]) {
      expect(() => assertRealm(bad), bad).toThrow()
    }
  })
})

describe("ociRoute", () => {
  it("is not this route without /oci/, refuses other methods and unknown paths", async () => {
    const bucket = new FakeBucket()
    const upstream = await startUpstream()
    const deps = { bucket, allowed: ["docker.io/library/app"], tags: ["docker.io/library/app:latest", "docker.io/library/app:one", "docker.io/library/app:two", "docker.io/library/app:nope"], fetch: viaRegistryTest(upstream), now: () => 1_000_000 }
    try {
      expect(await ociRoute(new Request("https://control-plane.test/claim"), deps)).toBeUndefined()
      expect((await ociRoute(ociRequest(upstream, "docker.io/library/app/manifests/t", { method: "POST" }), deps))?.status).toBe(405)
      expect((await ociRoute(ociRequest(upstream, "docker.io/library/app/tags/list"), deps))?.status).toBe(404)
      expect((await ociRoute(ociRequest(upstream, "docker.io/library/app/manifests/not-a-tag!"), deps))?.status).toBe(400)
    } finally {
      await upstream.close()
    }
    void upstream
  })

  it("refuses an undeclared repository before touching the upstream", async () => {
    const bucket = new FakeBucket()
    const upstream = await startUpstream()
    const deps = { bucket, allowed: ["docker.io/library/app"], tags: ["docker.io/library/app:latest", "docker.io/library/app:one", "docker.io/library/app:two", "docker.io/library/app:nope"], fetch: viaRegistryTest(upstream), now: () => 1_000_000 }
    try {
      const response = await ociRoute(ociRequest(upstream, "docker.io/library/evil/manifests/latest"), deps)
      expect(response?.status).toBe(403)
      // A tag nobody declared would carry text to a registry.
      expect((await ociRoute(ociRequest(upstream, "docker.io/library/app/manifests/stolen-text"), deps))?.status).toBe(403)
      expect(upstream.manifestHits).toEqual([])
      expect(upstream.tokenHits).toEqual([])
    } finally {
      await upstream.close()
    }
  })

  it("serves a tag through the anonymous token flow, caches for 10 minutes, then re-resolves", async () => {
    clearTokenCache()
    const bucket = new FakeBucket()
    const upstream = await startUpstream()
    let now = 1_000_000
    const deps = { bucket, allowed: ["docker.io/library/app"] as ReadonlyArray<string>, tags: ["docker.io/library/app:latest", "docker.io/library/app:one", "docker.io/library/app:two", "docker.io/library/app:nope"], fetch: viaRegistryTest(upstream), now: () => now }
    try {
      const first = await ociRoute(ociRequest(upstream, "docker.io/library/app/manifests/latest"), deps)
      expect(first?.status).toBe(200)
      expect(first?.headers.get("docker-content-digest")).toMatch(/^sha256:[0-9a-f]{64}$/)
      expect(await first?.text()).toContain("vnd.docker.distribution.manifest.v2+json")
      // The token request carries the challenged service and scope and no credentials.
      expect(upstream.tokenHits).toHaveLength(1)
      expect(upstream.tokenHits[0]).toContain("registry.test repository:library/app:pull")
      expect(upstream.tokenHits[0]).toContain("auth=none")
      expect(upstream.manifestHits.filter((hit) => hit.includes("auth=Bearer tok"))).toHaveLength(1)

      const hits = upstream.manifestHits.length
      const second = await ociRoute(ociRequest(upstream, "docker.io/library/app/manifests/latest"), deps)
      expect(second?.status).toBe(200)
      expect(upstream.manifestHits.length).toBe(hits)

      now += TAG_CACHE_MILLIS + 1
      const third = await ociRoute(ociRequest(upstream, "docker.io/library/app/manifests/latest"), deps)
      expect(third?.status).toBe(200)
      expect(upstream.manifestHits.length).toBeGreaterThan(hits)
    } finally {
      await upstream.close()
    }
  })

  it("reuses one token for two tags of the same repository", async () => {
    clearTokenCache()
    const bucket = new FakeBucket()
    const upstream = await startUpstream()
    const deps = { bucket, allowed: ["docker.io/library/app"] as ReadonlyArray<string>, tags: ["docker.io/library/app:latest", "docker.io/library/app:one", "docker.io/library/app:two", "docker.io/library/app:nope"], fetch: viaRegistryTest(upstream), now: () => 2_000_000 }
    try {
      expect((await ociRoute(ociRequest(upstream, "docker.io/library/app/manifests/one"), deps))?.status).toBe(200)
      expect((await ociRoute(ociRequest(upstream, "docker.io/library/app/manifests/two"), deps))?.status).toBe(200)
      expect(upstream.tokenHits).toHaveLength(1)
    } finally {
      await upstream.close()
    }
  })

  it("streams a blob across a host-crossing redirect without the token, verified and cached", async () => {
    clearTokenCache()
    const bucket = new FakeBucket()
    const upstream = await startUpstream()
    const deps = { bucket, allowed: ["docker.io/library/app"] as ReadonlyArray<string>, tags: ["docker.io/library/app:latest", "docker.io/library/app:one", "docker.io/library/app:two", "docker.io/library/app:nope"], fetch: viaRegistryTest(upstream), now: () => 3_000_000 }
    try {
      const manifestResponse = await ociRoute(ociRequest(upstream, "docker.io/library/app/manifests/latest"), deps)
      const manifest = (await manifestResponse?.json()) as { layers: Array<{ digest: string }> }
      const digest = manifest.layers[0]?.digest ?? ""
      expect(digest).toMatch(/^sha256:/)

      const hits = upstream.blobHits.length
      const blob = await ociRoute(ociRequest(upstream, `docker.io/library/app/blobs/${digest}`), deps)
      expect(blob?.status).toBe(200)
      const bytes = Buffer.from(await (blob as Response).arrayBuffer())
      expect(`sha256:${sha256(bytes)}`).toBe(digest)
      // The registry saw the token; the CDN did not.
      expect(upstream.blobHits.some((hit) => hit.includes("auth=Bearer tok"))).toBe(true)
      expect(upstream.cdnAuth).toEqual([undefined])

      const cached = await ociRoute(ociRequest(upstream, `docker.io/library/app/blobs/${digest}`), deps)
      expect(cached?.status).toBe(200)
      // The cached read costs no registry request: the two hits are the probe and the fetch above.
      expect(upstream.blobHits.length).toBe(hits + 2)
      expect(bucket.puts).toBeGreaterThanOrEqual(2)
    } finally {
      await upstream.close()
    }
  })

  it("stores nothing when the layer bytes are corrupt, and says 502", async () => {
    clearTokenCache()
    const bucket = new FakeBucket()
    const upstream = await startUpstream({ corruptBlob: true })
    const deps = { bucket, allowed: ["docker.io/library/app"] as ReadonlyArray<string>, tags: ["docker.io/library/app:latest", "docker.io/library/app:one", "docker.io/library/app:two", "docker.io/library/app:nope"], fetch: viaRegistryTest(upstream), now: () => 4_000_000 }
    try {
      const manifestResponse = await ociRoute(ociRequest(upstream, "docker.io/library/app/manifests/latest"), deps)
      const manifest = (await manifestResponse?.json()) as { layers: Array<{ digest: string }> }
      const digest = manifest.layers[0]?.digest ?? ""
      const blob = await ociRoute(ociRequest(upstream, `docker.io/library/app/blobs/${digest}`), deps)
      expect(blob?.status).toBe(502)
      expect(await bucket.head(`oci/blob/${digest}`)).toBeNull()
    } finally {
      await upstream.close()
    }
  })

  it("does not serve or cache a by-digest manifest that is not the digest", async () => {
    clearTokenCache()
    const bucket = new FakeBucket()
    const other = `sha256:${"f".repeat(64)}`
    const upstream = await startUpstream({
      manifest: (reference) =>
        reference === other ? { status: 200, body: Buffer.from(JSON.stringify({ mediaType: "x" })), digest: `sha256:${"e".repeat(64)}` } : undefined,
    })
    const deps = { bucket, allowed: ["docker.io/library/app"] as ReadonlyArray<string>, tags: ["docker.io/library/app:latest", "docker.io/library/app:one", "docker.io/library/app:two", "docker.io/library/app:nope"], fetch: viaRegistryTest(upstream), now: () => 5_000_000 }
    try {
      const response = await ociRoute(ociRequest(upstream, `docker.io/library/app/manifests/${other}`), deps)
      expect(response?.status).toBe(502)
      expect(await bucket.head(`oci/blob/${other}`)).toBeNull()
    } finally {
      await upstream.close()
    }
  })

  it("uses the mirror when Docker Hub refuses, then an old answer when both do", async () => {
    clearTokenCache()
    const upstream = await startUpstream()
    let hub = 429
    let mirror = 200
    let now = 1_000_000
    const real = viaRegistryTest(upstream)
    const fetchVia = ((input: string, init?: RequestInit): Promise<Response> => {
      if (hub !== 200 && input.startsWith("https://registry-1.docker.io")) return Promise.resolve(new Response("limit", { status: hub }))
      if (input.startsWith("https://mirror.gcr.io")) return mirror === 200 ? real(input.replace("https://mirror.gcr.io", "https://registry-1.docker.io"), init) : Promise.resolve(new Response("", { status: mirror }))
      return real(input, init)
    }) as typeof fetch
    const deps = { bucket: new FakeBucket(), allowed: ["docker.io/library/app"], tags: ["docker.io/library/app:latest"], fetch: fetchVia, now: () => now }
    const ask = () => ociRoute(ociRequest(upstream, "docker.io/library/app/manifests/latest"), deps)
    try {
      expect((await ask())?.status).toBe(200)
      now += TAG_CACHE_MILLIS + 1
      mirror = 503
      expect((await ask())?.status).toBe(200)
      hub = 404 // gone is an answer, not a failure: nothing old is served
      expect((await ask())?.status).toBe(404)
    } finally {
      await upstream.close()
    }
  })

  it("answers 404 when the upstream has no such manifest", async () => {
    clearTokenCache()
    const bucket = new FakeBucket()
    const upstream = await startUpstream()
    const deps = { bucket, allowed: ["docker.io/library/app"] as ReadonlyArray<string>, tags: ["docker.io/library/app:latest", "docker.io/library/app:one", "docker.io/library/app:two", "docker.io/library/app:nope"], fetch: viaRegistryTest(upstream), now: () => 6_000_000 }
    try {
      const response = await ociRoute(ociRequest(upstream, "docker.io/library/app/manifests/nope"), deps)
      expect(response?.status).toBe(404)
    } finally {
      await upstream.close()
    }
  })

  it("drops a cached entry whose metadata disagrees with its key and fetches again", async () => {
    clearTokenCache()
    const bucket = new FakeBucket()
    const upstream = await startUpstream()
    const deps = { bucket, allowed: ["docker.io/library/app"] as ReadonlyArray<string>, tags: ["docker.io/library/app:latest", "docker.io/library/app:one", "docker.io/library/app:two", "docker.io/library/app:nope"], fetch: viaRegistryTest(upstream), now: () => 7_000_000 }
    try {
      const first = await ociRoute(ociRequest(upstream, "docker.io/library/app/manifests/latest"), deps)
      const digest = first?.headers.get("docker-content-digest") ?? ""
      await bucket.put(`oci/blob/${digest}`, Buffer.from("rot"), { customMetadata: { sha256: `sha256:${"0".repeat(64)}` } })
      const manifestsBefore = upstream.manifestHits.length
      const second = await ociRoute(ociRequest(upstream, `docker.io/library/app/manifests/${digest}`), deps)
      expect(second?.status).toBe(200)
      expect(upstream.manifestHits.length).toBeGreaterThan(manifestsBefore)
      expect(second?.headers.get("docker-content-digest")).toBe(digest)
    } finally {
      await upstream.close()
    }
  })

  it("refuses realms that are not https or are IPs, before any credential flows", async () => {
    clearTokenCache()
    const bucket = new FakeBucket()
    const badRealms = [
      `Bearer realm="http://127.0.0.1:1/token",service="s",scope="repository:library/app:pull"`,
      `Bearer realm="https://1.2.3.4/token",service="s",scope="repository:library/app:pull"`,
      `Bearer realm="https://localhost/token",service="s",scope="repository:library/app:pull"`,
    ]
    for (const challenge of badRealms) {
      const upstream = await startUpstream({ challenge })
      const deps = { bucket, allowed: ["docker.io/library/app"] as ReadonlyArray<string>, tags: ["docker.io/library/app:latest", "docker.io/library/app:one", "docker.io/library/app:two", "docker.io/library/app:nope"], fetch: viaRegistryTest(upstream), now: () => 8_000_000 }
      try {
        const response = await ociRoute(ociRequest(upstream, "docker.io/library/app/manifests/latest"), deps)
        expect(response?.status, challenge).toBe(502)
        expect(upstream.tokenHits).toEqual([])
      } finally {
        await upstream.close()
      }
    }
  })
})
