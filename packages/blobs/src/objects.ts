import type { GetClaims, PutClaims } from "./token.ts"
import { BlobError, assertSha256Hex, assertUploadId } from "./validate.ts"
import { edgeCacheKey, errorJson, isEdgeCacheable, metaOf } from "./r2.ts"
import type { Bucket, BucketBody, BucketHead, EdgeCache } from "./r2.ts"

export const SINGLE_PUT_MAX_BYTES = 95 * 1024 * 1024

const etagOf = (head: BucketHead): string => {
  const sha256 = metaOf(head)["sha256"]
  return sha256 !== undefined && sha256 !== ""
    ? `"${sha256}"`
    : head.etag.startsWith(`"`)
      ? head.etag
      : `"${head.etag}"`
}

interface Range {
  readonly offset: number
  readonly length: number | undefined
}

/** `bytes=start-end`, `bytes=start-`, `bytes=-suffix`. Anything else is null
 *  (malformed → 416 once the size is known; missing → full body). */
const parseRange = (header: string | null): Range | null | "invalid" => {
  if (header === null) return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (match === null || match[1] === undefined || match[2] === undefined) return "invalid"
  if (match[1] === "" && match[2] === "") return "invalid"
  if (match[1] === "") {
    const suffix = Number(match[2])
    if (!Number.isSafeInteger(suffix) || suffix === 0) return "invalid"
    return { offset: -suffix, length: suffix }
  }
  const offset = Number(match[1])
  if (!Number.isSafeInteger(offset) || offset < 0) return "invalid"
  if (match[2] === "") return { offset, length: undefined }
  const end = Number(match[2])
  if (!Number.isSafeInteger(end) || end < offset) return "invalid"
  return { offset, length: end - offset + 1 }
}

/** A range whose start is past the last byte is unsatisfiable (416). A
 *  suffix always overlaps unless the object is empty. */
const pastEnd = (range: Range, size: number): boolean =>
  (range.offset < 0 ? Math.max(0, size + range.offset) : range.offset) >= size

/** Serve one stored object: HEAD/GET, single ranges, ETag/304, optional
 *  edge cache. Every GET costs one bucket `get` (HEAD costs one `head`);
 *  only a present `if-none-match` adds a `head` first, because the binding
 *  evaluates conditionals against R2's etag while responses carry a
 *  content-derived one (`etagOf`), so the binding cannot do the 304 for us.
 *  Stateless across requests, so any number of ranged downloads run in
 *  parallel. `mapMeta` adds content-derived response headers (turbo's
 *  `x-artifact-*`) from stored custom metadata. */
export const respondWithObject = async (
  bucket: Bucket,
  request: Request,
  object: string,
  opts?: {
    readonly cache?: EdgeCache | undefined
    readonly waitUntil?: ((promise: Promise<unknown>) => void) | undefined
    readonly mapMeta?: (meta: Record<string, string>) => Record<string, string | undefined>
  },
): Promise<Response> => {
  const method = request.method
  if (method !== "GET" && method !== "HEAD") {
    return errorJson(405, "method_not_allowed", "expected GET or HEAD")
  }
  const rangeHeader = method === "GET" ? parseRange(request.headers.get("range")) : null
  if (rangeHeader === "invalid") {
    const head = await bucket.head(object)
    if (head === null) return errorJson(404, "not_found", "object not found")
    return new Response(null, {
      status: 416,
      headers: { "content-range": `bytes */${head.size}`, "accept-ranges": "bytes" },
    })
  }

  if (method === "GET" && rangeHeader === null && opts?.cache !== undefined) {
    const hit = await opts.cache.match(edgeCacheKey(object))
    if (hit !== undefined) return hit
  }

  const mapMeta = opts?.mapMeta
  const headersFor = (head: BucketHead, size: number): Record<string, string> => {
    const headers: Record<string, string> = {
      etag: etagOf(head),
      "accept-ranges": "bytes",
      "content-type": head.httpMetadata?.contentType ?? "application/octet-stream",
      "content-length": String(size),
    }
    const extra = mapMeta?.(metaOf(head))
    if (extra !== undefined) {
      for (const [k, v] of Object.entries(extra)) {
        if (v !== undefined) headers[k] = v
      }
    }
    return headers
  }

  const ifNoneMatch = request.headers.get("if-none-match")
  if (ifNoneMatch !== null || method === "HEAD") {
    // One head settles 304/HEAD/404. A GET with a stale etag falls through
    // to the single get below (headers re-derived there, same values).
    const head = await bucket.head(object)
    if (head === null) return errorJson(404, "not_found", "object not found")
    const etag = etagOf(head)
    if (ifNoneMatch === etag) return new Response(null, { status: 304, headers: { etag } })
    if (method === "HEAD") return new Response(null, { status: 200, headers: headersFor(head, head.size) })
  }

  if (rangeHeader === null) {
    const body = await bucket.get(object)
    if (body === null) return errorJson(404, "not_found", "object not found")
    const response = new Response(body.body, { status: 200, headers: headersFor(body, body.size) })
    if (opts?.cache !== undefined && isEdgeCacheable(object, body.size)) {
      const cached = opts.cache.put(edgeCacheKey(object), response.clone())
      if (opts.waitUntil !== undefined) opts.waitUntil(cached)
      else await cached
    }
    return response
  }

  const requested = rangeHeader.offset < 0
    ? { suffix: -rangeHeader.offset }
    : rangeHeader.length === undefined
      ? { offset: rangeHeader.offset }
      : { offset: rangeHeader.offset, length: rangeHeader.length }
  let body: BucketBody | null
  try {
    body = await bucket.get(object, { range: requested })
  } catch (error) {
    // R2 throws for a start past the end (it has no status to return, only
    // the object or an error; a missing key is the `null` below). The size
    // for the 416 comes from one head on this rare path; anything else is
    // not a range failure and keeps propagating.
    const head = await bucket.head(object)
    if (head === null) return errorJson(404, "not_found", "object not found")
    if (!pastEnd(rangeHeader, head.size)) throw error
    return new Response(null, {
      status: 416,
      headers: { "content-range": `bytes */${head.size}`, etag: etagOf(head), "accept-ranges": "bytes" },
    })
  }
  if (body === null) return errorJson(404, "not_found", "object not found")
  const served = body.range
  if (served === undefined) {
    // A binding that answers an unsatisfiable range with the whole object
    // instead of throwing lands here with no `range`: still a 416 when the
    // start is past the end. A satisfiable range always comes back with
    // `range` set, so anything else is the full body (a server may legally
    // ignore Range), served as 200.
    if (pastEnd(rangeHeader, body.size)) {
      return new Response(null, {
        status: 416,
        headers: { "content-range": `bytes */${body.size}`, etag: etagOf(body), "accept-ranges": "bytes" },
      })
    }
    return new Response(body.body, { status: 200, headers: headersFor(body, body.size) })
  }
  // R2 clamps the slice to the object: content-range and content-length
  // describe what R2 served (`served`/`size`), never what was asked.
  // The real binding carries all three fields, the unused ones undefined: `in` would say yes to each.
  const { offset, length: count, suffix } = served
  const start = suffix === undefined ? (offset ?? 0) : Math.max(0, body.size - suffix)
  const length = suffix === undefined ? (count ?? body.size - start) : body.size - start
  if (start >= body.size || length <= 0) {
    return new Response(null, {
      status: 416,
      headers: { "content-range": `bytes */${body.size}`, etag: etagOf(body), "accept-ranges": "bytes" },
    })
  }
  return new Response(body.body, {
    status: 206,
    headers: { ...headersFor(body, length), "content-range": `bytes ${start}-${start + length - 1}/${body.size}` },
  })
}

/** Stream an immutable GET. Takes the route-verified claims (verify once with
 *  `verifyToken`, then pass down), never the raw token or the HMAC key: the
 *  key stays at the route boundary. The `object` served is exactly
 *  `claims.object`; the URL path is routing only and is never trusted. */
export const handleGet = async (
  bucket: Bucket,
  request: Request,
  claims: GetClaims,
  opts?: { readonly cache?: EdgeCache | undefined; readonly waitUntil?: (promise: Promise<unknown>) => void },
): Promise<Response> => {
  if (claims.use !== "get") return errorJson(403, "forbidden", "token is not a get token")
  return respondWithObject(bucket, request, claims.object, { cache: opts?.cache, waitUntil: opts?.waitUntil })
}

const uploadedNow = (): string => String(Date.now())

/** Stream an upload to the token's exact object. Takes the route-verified
 *  claims. Modes by query:
 *  single PUT (no query, overwrite, R2-verified sha256), `?create`,
 *  `?part=N&upload=ID`, `?complete&upload=ID` (JSON `{etags:[…]}`),
 *  `?abort&upload=ID`. `maxBytes` is enforced on the wire for single PUTs
 *  and, from the parts' actual sizes, at complete for multiparts — on excess
 *  the upload is aborted and any completed object deleted, leaving nothing
 *  behind. */
export const handlePut = async (
  bucket: Bucket,
  request: Request,
  claims: PutClaims,
): Promise<Response> => {
  if (claims.use !== "put") return errorJson(403, "forbidden", "token is not a put token")
  const object = claims.object
  const maxBytes = claims.maxBytes

  try {
    const params = new URL(request.url).searchParams
    if (params.has("create")) {
      if (request.method !== "PUT" && request.method !== "POST") {
        return errorJson(405, "method_not_allowed", "create requires PUT or POST")
      }
      const claimed = request.headers.get("x-content-sha256")
      if (claimed === null) return errorJson(400, "bad_request", "x-content-sha256 is required")
      assertSha256Hex(claimed)
      const upload = await bucket.createMultipartUpload(object, {
        customMetadata: { sha256: claimed, uploadedAt: uploadedNow() },
        httpMetadata: { contentType: request.headers.get("content-type") ?? "application/octet-stream" },
      })
      return new Response(JSON.stringify({ upload: upload.uploadId }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }
    if (params.has("complete")) {
      if (request.method !== "POST") return errorJson(405, "method_not_allowed", "complete requires POST")
      const uploadId = params.get("upload") ?? ""
      assertUploadId(uploadId)
      let etags: unknown
      try {
        etags = (await request.json() as { etags?: unknown }).etags
      } catch {
        return errorJson(400, "bad_request", "complete requires a JSON {etags:[…]} body")
      }
      if (!Array.isArray(etags) || etags.length === 0 || etags.length > 10000) {
        return errorJson(400, "bad_request", "etags must be a non-empty array (max 10000)")
      }
      for (const etag of etags) {
        if (typeof etag !== "string" || etag.length === 0 || etag.length > 256) {
          return errorJson(400, "bad_request", "each etag must be a short string")
        }
      }
      const mpu = bucket.resumeMultipartUpload(object, uploadId)
      const completed = await mpu.complete(etags.map((etag, i) => ({ partNumber: i + 1, etag: etag as string })))
      if (completed.size > maxBytes) {
        await mpu.abort().catch(() => undefined)
        await bucket.delete(object).catch(() => undefined)
        return errorJson(413, "too_large", `object exceeds token maxBytes ${maxBytes}`)
      }
      const sha256 = metaOf(completed)["sha256"] ?? ""
      return new Response(JSON.stringify({ object, bytes: completed.size, sha256 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }
    const part = params.get("part")
    if (part !== null) {
      if (request.method !== "PUT") return errorJson(405, "method_not_allowed", "part upload requires PUT")
      const uploadId = params.get("upload") ?? ""
      assertUploadId(uploadId)
      const partNumber = Number(part)
      if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000) {
        return errorJson(400, "bad_request", "part must be an integer 1..10000")
      }
      if (request.body === null) return errorJson(400, "bad_request", "part requires a body")
      const mpu = bucket.resumeMultipartUpload(object, uploadId)
      const uploaded = await mpu.uploadPart(partNumber, request.body)
      return new Response(JSON.stringify({ etag: uploaded.etag }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }
    if (params.has("abort")) {
      const uploadId = params.get("upload") ?? ""
      assertUploadId(uploadId)
      await bucket.resumeMultipartUpload(object, uploadId).abort()
      return new Response(JSON.stringify({ aborted: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }
    if (request.method !== "PUT") return errorJson(405, "method_not_allowed", "expected PUT")
    const limit = Math.min(SINGLE_PUT_MAX_BYTES, maxBytes)
    const contentLength = request.headers.get("content-length")
    if (contentLength !== null && Number(contentLength) > limit) {
      return errorJson(413, "too_large", `object exceeds ${limit} bytes`)
    }
    const claimed = request.headers.get("x-content-sha256")
    if (claimed === null) return errorJson(400, "bad_request", "x-content-sha256 is required")
    assertSha256Hex(claimed)
    // R2 takes only a stream of known length. The runtime holds a body to its Content-Length, so that header is the
    // limit; piping it through a transform would lose the length and R2 would refuse it.
    if (contentLength === null) return errorJson(411, "length_required", "content-length is required")
    const stored = await bucket.put(object, request.body ?? "", {
      onlyIf: { etagDoesNotMatch: "*" },
      sha256: claimed,
      customMetadata: { sha256: claimed, uploadedAt: uploadedNow() },
      httpMetadata: { contentType: request.headers.get("content-type") ?? "application/octet-stream" },
    })
    // First writer wins: the object is immutable, and readers may already hold its digest.
    if (stored === null) return new Response(JSON.stringify({ object, bytes: 0, sha256: claimed, existed: true }), { status: 200, headers: { "content-type": "application/json" } })
    return new Response(JSON.stringify({ object, bytes: stored.size, sha256: claimed }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  } catch (error) {
    if (error instanceof BlobError) return errorJson(error.status, error.status === 413 ? "too_large" : "bad_request", error.message)
    const message = error instanceof Error ? error.message : "put failed"
    if (/sha256|checksum|digest/i.test(message)) return errorJson(400, "bad_request", `sha256 mismatch: ${message}`)
    return errorJson(500, "storage_error", message)
  }
}
