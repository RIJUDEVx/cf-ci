import type { R2Bucket } from "@cloudflare/workers-types"

/** Narrow structural view of the R2 surface blobs uses. Functions take this,
 *  callers pass a real `R2Bucket` (checked assignable below) or the in-memory
 *  fake in tests. Narrow on purpose: every method here is exercised. */

export interface BucketHead {
  readonly key: string
  readonly size: number
  readonly etag: string
  readonly uploaded: Date
  readonly customMetadata?: Record<string, string>
  readonly httpMetadata?: { readonly contentType?: string }
}

export interface BucketBody extends BucketHead {
  readonly body: ReadableStream<Uint8Array>
  /** The slice R2 says it served (`object.range` next to `object.size`).
   *  Blobs only sends `{offset, length?}` and `{suffix}`, but the binding's
   *  own union is wider, so the return side carries it whole. Absent on
   *  whole-object gets. */
  readonly range?: BucketServedRange
}

export interface BucketRange {
  readonly offset: number
  readonly length?: number
}

/** The slice shapes a ranged `get` can hand back. */
export interface BucketServedRange {
  readonly offset?: number | undefined
  readonly length?: number | undefined
  readonly suffix?: number | undefined
}

export interface BucketGetOptions {
  readonly range?: BucketRange | { readonly suffix: number }
  readonly onlyIf?: { readonly etagMatches?: string; readonly etagDoesNotMatch?: string }
}

export interface BucketPutOptions {
  readonly onlyIf?: { readonly etagDoesNotMatch?: string }
  readonly sha256?: string | ArrayBuffer
  readonly customMetadata?: Record<string, string>
  readonly httpMetadata?: { readonly contentType?: string }
}

export interface BucketUploadedPart {
  readonly partNumber: number
  readonly etag: string
}

export type BucketValue = string | ArrayBuffer | ArrayBufferView | ReadableStream<Uint8Array>

export interface BucketMultipartUpload {
  readonly uploadId: string
  uploadPart(partNumber: number, value: BucketValue): Promise<BucketUploadedPart>
  complete(parts: ReadonlyArray<BucketUploadedPart>): Promise<BucketHead>
  abort(): Promise<void>
}

export interface BucketListResult {
  readonly objects: ReadonlyArray<BucketHead>
  readonly truncated: boolean
  readonly cursor?: string
}

export interface Bucket {
  /**
   * Conditional gets (`onlyIf`, mirroring R2's own first overload) may come
   * back without a body, hence `BucketHead`. Plain and ranged gets always
   * carry one. The split exists so a real `R2Bucket` is assignable here:
   * R2 overloads the same way, and the conditional form is never called by
   * blobs itself.
   */
  readonly get: {
    (key: string, options: BucketGetOptions & { readonly onlyIf: NonNullable<BucketGetOptions["onlyIf"]> }): Promise<BucketHead | null>
    (key: string, options?: BucketGetOptions): Promise<BucketBody | null>
  }
  readonly head: (key: string) => Promise<BucketHead | null>
  readonly put: {
    (key: string, value: BucketValue, options: BucketPutOptions & { readonly onlyIf: NonNullable<BucketPutOptions["onlyIf"]> }): Promise<BucketHead | null>
    (key: string, value: BucketValue, options?: BucketPutOptions): Promise<BucketHead | null>
  }
  readonly delete: (key: string) => Promise<void>
  readonly list: (options?: { readonly prefix?: string; readonly limit?: number; readonly cursor?: string }) => Promise<BucketListResult>
  readonly createMultipartUpload: (key: string, options?: BucketPutOptions) => Promise<BucketMultipartUpload>
  readonly resumeMultipartUpload: (key: string, uploadId: string) => BucketMultipartUpload
}

// Compile-time proof that a real R2Bucket satisfies Bucket. If workers-types
// drifts, one of the forwards below fails here, not at 3am in a Worker.
//
// Two deliberate choices live here. First, explicit forwards instead of a
// bare annotation: R2 overloads `get`/`put` with a required-options form our
// narrower interface must not inherit. Second, two identity casts on stream
// values: this repo's DOM lib types `ReadableStream<Uint8Array>` with
// optional-`value` done-results, while `ReadableStream<any>` requires
// `value`, so the two are mutually unassignable despite being the same
// runtime object. The casts are confined to this boundary; everything above
// it speaks `ReadableStream<Uint8Array>` only.
/** Narrow a real binding to the surface blobs uses. */
export const asBucket = (binding: R2Bucket): Bucket => {
  const streamOut = (stream: unknown): ReadableStream<Uint8Array> =>
    stream as unknown as ReadableStream<Uint8Array>
  type R2Value = Exclude<Parameters<R2Bucket["put"]>[1], null>
  const valueIn = (value: BucketValue): R2Value => {
    if (typeof value === "string" || value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return value
    return streamOut(value) as unknown as R2Value
  }
  type R2Multipart = Awaited<ReturnType<R2Bucket["createMultipartUpload"]>>
  const wrapMultipart = (mpu: R2Multipart): BucketMultipartUpload => ({
    uploadId: mpu.uploadId,
    uploadPart: (partNumber, value) => mpu.uploadPart(partNumber, valueIn(value)),
    complete: (parts) => mpu.complete([...parts]),
    abort: () => mpu.abort(),
  })
  return {
    get: async (key, options) => {
      const obj = await binding.get(key, options)
      if (obj === null) return null
      return { ...obj, body: streamOut(obj.body) }
    },
    head: (key) => binding.head(key),
    put: (key, value, options) => binding.put(key, valueIn(value), options),
    delete: (key) => binding.delete(key),
    list: (options) => binding.list(options),
    createMultipartUpload: async (key, options) => wrapMultipart(await binding.createMultipartUpload(key, options)),
    resumeMultipartUpload: (key, uploadId) => wrapMultipart(binding.resumeMultipartUpload(key, uploadId)),
  }
}
export type { R2Bucket }

/** The Workers Cache surface blobs needs. `Cache` is assignable to it;
 *  tests pass the in-memory fake. Immutable objects are cached under a key
 *  derived from the object path alone (see `edgeCacheKey`). */
export interface EdgeCache {
  readonly match: (request: Request) => Promise<Response | undefined>
  readonly put: (request: Request, response: Response) => Promise<void>
}

/** Stored metadata, defaulting to empty: R2 leaves it undefined when nothing
 *  was written. A missing `sha256` entry means "unverifiable, skip". */
export const metaOf = (head: BucketHead): Record<string, string> => head.customMetadata ?? {}

/** Iterate a whole prefix regardless of page size. R2 list order is
 *  lexicographic and cursor-opaque; callers must not infer recency from
 *  position — blobs sorts by stored `uploadedAt` instead. */
export const listAll = async (bucket: Bucket, prefix: string, limit = 1000): Promise<Array<BucketHead>> => {
  const out: Array<BucketHead> = []
  let cursor: string | undefined = undefined
  for (;;) {
    const page = await bucket.list(cursor === undefined ? { prefix, limit } : { prefix, limit, cursor })
    out.push(...page.objects)
    if (!page.truncated || page.cursor === undefined) return out
    cursor = page.cursor
  }
}

/** Edge-cache key for an immutable object. Derived from the object path
 *  alone — never from the token, URL query, or headers.
 *
 *  Why this cannot leak across scopes: the token is verified *before* any
 *  cache access, and the object path already encodes repo+scope
 *  (`cache/{repo}/{scope}/…`, `content/{digest}`). Two scopes never share a
 *  path, two repos never share a path, and first-writer-wins makes stored
 *  bytes immutable — so a cache entry keyed by path is identical for every
 *  authorized reader and can never change under them. Mutable or
 *  scope-ambiguous paths (`reuse/`, `turbo/`) are never edge-cached. */
export const edgeCacheKey = (object: string): Request =>
  new Request(`https://blobs.invalid/o/${object}`, { method: "GET" })

export const EDGE_CACHE_MAX_BYTES = 100 * 1024 * 1024

export const isEdgeCacheable = (object: string, bytes: number): boolean =>
  bytes <= EDGE_CACHE_MAX_BYTES &&
  (object.startsWith("content/") || object.startsWith("cache/"))

export const json = (value: unknown, status = 200): Response =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } })

export const errorJson = (status: number, code: string, message: string): Response =>
  json({ error: { code, message } }, status)
