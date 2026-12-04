/** Failure-first tests for single-op ranged reads in @cf-ci/blobs.
 *
 *  Each test exists because the code can fail silently or destructively in
 *  exactly that way:
 *  - full GET: a head+get pair doubles billed R2 operations for every cache
 *    part download (64 parts cost 128 ops instead of 64).
 *  - clamped end: echoing the requested end (`bytes 6-100/11`) lies about
 *    the bytes on the wire; the client waits for bytes that never come.
 *  - past-end start: answering 200/206 instead of 416 corrupts resumable
 *    downloads, which treat any body as the requested slice.
 *  - defensive whole-object: a binding that ignores an unsatisfiable range
 *    instead of throwing must still 416, or past-end reads return 200.
 *  - malformed range: serving 200 for garbage Range headers breaks HTTP
 *    range semantics and cache interaction.
 *  - 304/HEAD: a body fetch on every revalidation wastes egress; a body on
 *    HEAD breaks conditional clients.
 *  - mapMeta on ranges: turbo's x-artifact-* headers missing from 206s make
 *    ranged artifact reads lose duration/tag metadata.
 *  - edge cache: caching a ranged slice under the object key would serve
 *    slice bytes as full objects; skipping the cache on whole GETs regresses
 *    hit rates; caching non-cacheable paths leaks across scopes.
 */

import { describe, expect, it } from "vitest"
import { edgeCacheKey, respondWithObject } from "../src/index.ts"
import { FakeBucket, FakeCache } from "./fake.ts"

const OBJECT = "cache/o/r/trusted/n/k"
const BODY = "hello-world"

const sha256Hex = async (text: string): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("")
}

const seed = async (key = OBJECT, body = BODY, meta?: Record<string, string>): Promise<{ bucket: FakeBucket; sha: string }> => {
  const bucket = new FakeBucket()
  const sha = await sha256Hex(body)
  await bucket.seed(key, body, meta ?? { sha256: sha, uploadedAt: "1" })
  return { bucket, sha }
}

const read = (
  bucket: FakeBucket,
  init?: RequestInit,
  opts?: {
    readonly cache?: FakeCache
    readonly mapMeta?: (meta: Record<string, string>) => Record<string, string | undefined>
  },
  key = OBJECT,
): Promise<Response> => respondWithObject(bucket, new Request("https://blobs.invalid/get", init), key, opts)

describe("single-op reads", () => {
  it("serves a full GET from one bucket get", async () => {
    const { bucket, sha } = await seed()
    const res = await read(bucket)
    expect(res.status).toBe(200)
    expect(await res.text()).toBe(BODY)
    expect(res.headers.get("etag")).toBe(`"${sha}"`)
    expect(res.headers.get("content-length")).toBe("11")
    expect(res.headers.get("content-type")).toBe("application/octet-stream")
    expect(res.headers.get("accept-ranges")).toBe("bytes")
    expect(bucket.gets).toBe(1)
    expect(bucket.heads).toBe(0)
  })

  it("serves a closed range from one bucket get", async () => {
    const { bucket } = await seed()
    const res = await read(bucket, { headers: { range: "bytes=0-4" } })
    expect(res.status).toBe(206)
    expect(res.headers.get("content-range")).toBe("bytes 0-4/11")
    expect(res.headers.get("content-length")).toBe("5")
    expect(await res.text()).toBe("hello")
    expect(bucket.gets).toBe(1)
    expect(bucket.heads).toBe(0)
  })

  it("clamps a range past the end to what R2 returned", async () => {
    const { bucket } = await seed()
    const res = await read(bucket, { headers: { range: "bytes=6-100" } })
    expect(res.status).toBe(206)
    expect(res.headers.get("content-range")).toBe("bytes 6-10/11")
    expect(res.headers.get("content-length")).toBe("5")
    expect(await res.text()).toBe("world")
  })

  it("serves an open-ended range", async () => {
    const { bucket } = await seed()
    const res = await read(bucket, { headers: { range: "bytes=6-" } })
    expect(res.status).toBe(206)
    expect(res.headers.get("content-range")).toBe("bytes 6-10/11")
    expect(res.headers.get("content-length")).toBe("5")
    expect(await res.text()).toBe("world")
    expect(bucket.gets).toBe(1)
    expect(bucket.heads).toBe(0)
  })

  it("serves a suffix range", async () => {
    const { bucket } = await seed()
    const res = await read(bucket, { headers: { range: "bytes=-5" } })
    expect(res.status).toBe(206)
    expect(res.headers.get("content-range")).toBe("bytes 6-10/11")
    expect(res.headers.get("content-length")).toBe("5")
    expect(await res.text()).toBe("world")
  })

  it("serves an over-long suffix as the whole slice", async () => {
    const { bucket } = await seed()
    const res = await read(bucket, { headers: { range: "bytes=-99" } })
    expect(res.status).toBe(206)
    expect(res.headers.get("content-range")).toBe("bytes 0-10/11")
    expect(res.headers.get("content-length")).toBe("11")
    expect(await res.text()).toBe(BODY)
  })

  it("416s a start past the end", async () => {
    const { bucket } = await seed()
    const past = await read(bucket, { headers: { range: "bytes=99-100" } })
    expect(past.status).toBe(416)
    expect(past.headers.get("content-range")).toBe("bytes */11")
    expect(await past.text()).toBe("")
    const edge = await read(bucket, { headers: { range: "bytes=11-" } })
    expect(edge.status).toBe(416)
    expect(edge.headers.get("content-range")).toBe("bytes */11")
  })

  it("416s a malformed range without fetching the body", async () => {
    const { bucket } = await seed()
    const res = await read(bucket, { headers: { range: "bytes=nonsense" } })
    expect(res.status).toBe(416)
    expect(res.headers.get("content-range")).toBe("bytes */11")
    expect(bucket.gets).toBe(0)
    expect(bucket.heads).toBe(1)
  })

  it("416s when the binding answers the whole object for a past-end range", async () => {
    const { bucket } = await seed()
    bucket.unsatisfiableRange = "whole"
    const res = await read(bucket, { headers: { range: "bytes=99-100" } })
    expect(res.status).toBe(416)
    expect(res.headers.get("content-range")).toBe("bytes */11")
    expect(await res.text()).toBe("")
  })

  it("404s a missing object without extra ops", async () => {
    const bucket = new FakeBucket()
    const full = await read(bucket)
    expect(full.status).toBe(404)
    const ranged = await read(bucket, { headers: { range: "bytes=0-4" } })
    expect(ranged.status).toBe(404)
    expect(bucket.gets).toBe(2)
    expect(bucket.heads).toBe(0)
  })

  it("answers HEAD from one head, with no body", async () => {
    const { bucket, sha } = await seed()
    const res = await read(bucket, { method: "HEAD" })
    expect(res.status).toBe(200)
    expect(res.headers.get("content-length")).toBe("11")
    expect(res.headers.get("etag")).toBe(`"${sha}"`)
    expect(await res.text()).toBe("")
    expect(bucket.heads).toBe(1)
    expect(bucket.gets).toBe(0)
  })

  it("answers 304 for a matching etag without fetching the body", async () => {
    const { bucket, sha } = await seed()
    const full = await read(bucket, { headers: { "if-none-match": `"${sha}"` } })
    expect(full.status).toBe(304)
    expect(full.headers.get("etag")).toBe(`"${sha}"`)
    expect(await full.text()).toBe("")
    const ranged = await read(bucket, { headers: { range: "bytes=0-4", "if-none-match": `"${sha}"` } })
    expect(ranged.status).toBe(304)
    expect(bucket.heads).toBe(2)
    expect(bucket.gets).toBe(0)
  })

  it("serves through on a stale etag", async () => {
    const { bucket } = await seed()
    const res = await read(bucket, { headers: { "if-none-match": `"stale"` } })
    expect(res.status).toBe(200)
    expect(await res.text()).toBe(BODY)
    expect(bucket.heads).toBe(1)
    expect(bucket.gets).toBe(1)
  })

  it("adds mapped metadata to full and ranged responses", async () => {
    const sha = await sha256Hex(BODY)
    const { bucket } = await seed(OBJECT, BODY, { sha256: sha, uploadedAt: "1", duration: "42" })
    const mapMeta = (meta: Record<string, string>): Record<string, string | undefined> => ({
      "x-artifact-duration": meta["duration"],
    })
    const full = await read(bucket, undefined, { mapMeta })
    expect(full.headers.get("x-artifact-duration")).toBe("42")
    const ranged = await read(bucket, { headers: { range: "bytes=0-4" } }, { mapMeta })
    expect(ranged.status).toBe(206)
    expect(ranged.headers.get("x-artifact-duration")).toBe("42")
  })

  it("caches whole-object GETs but never slices", async () => {
    const { bucket } = await seed()
    const edge = new FakeCache()
    const first = await read(bucket, undefined, { cache: edge })
    expect(first.status).toBe(200)
    expect(edge.keys()).toEqual([edgeCacheKey(OBJECT).url])
    const second = await read(bucket, undefined, { cache: edge })
    expect(await second.text()).toBe(BODY)
    expect(bucket.gets).toBe(1)
    const ranged = await read(bucket, { headers: { range: "bytes=0-4" } }, { cache: edge })
    expect(ranged.status).toBe(206)
    expect(await ranged.text()).toBe("hello")
    expect(edge.keys()).toEqual([edgeCacheKey(OBJECT).url])
  })

  it("leaves non-cacheable paths out of the edge cache", async () => {
    const { bucket } = await seed("tmp/scratch", BODY)
    const edge = new FakeCache()
    const res = await read(bucket, undefined, { cache: edge }, "tmp/scratch")
    expect(res.status).toBe(200)
    expect(await res.text()).toBe(BODY)
    expect(edge.keys()).toEqual([])
  })
})
