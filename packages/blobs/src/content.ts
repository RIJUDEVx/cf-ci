import { BlobError, assertDigest, assertSha256Hex } from "./validate.ts"
import { errorJson } from "./r2.ts"
import { respondWithObject } from "./objects.ts"
import type { Bucket, EdgeCache } from "./r2.ts"

/** Immutable content-addressed objects (plans, bundles) at
 *  `content/{digest}`. digest is the hex sha256 of the bytes; writes verify
 *  before storing, reads are edge-cacheable. */

export const contentObjectKey = (digest: string): string => {
  assertDigest(digest)
  return `content/${digest}`
}

const sha256Hex = async (bytes: Uint8Array<ArrayBuffer>): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-256", bytes)
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("")
}

const toBytes = (body: string | Uint8Array): Uint8Array<ArrayBuffer> => {
  if (typeof body === "string") {
    const encoded = new TextEncoder().encode(body)
    const out = new Uint8Array(encoded.byteLength)
    out.set(encoded)
    return out
  }
  const out = new Uint8Array(body.byteLength)
  out.set(body)
  return out
}

/** Store bytes under their own digest. Throws 400 when the bytes do not
 *  hash to `digest` (checked before anything is written). Conditional put:
 *  identical bytes already stored are a no-op success. Returns whether this
 *  call wrote. */
export const contentPut = async (
  bucket: Bucket,
  digest: string,
  body: string | Uint8Array,
): Promise<{ readonly digest: string; readonly bytes: number; readonly written: boolean }> => {
  assertDigest(digest)
  const bytes = toBytes(body)
  const actual = await sha256Hex(bytes)
  if (actual !== digest) throw new BlobError(400, `digest mismatch: content hashes to ${actual}`)
  const stored = await bucket.put(contentObjectKey(digest), bytes, {
    onlyIf: { etagDoesNotMatch: "*" },
    sha256: digest,
    customMetadata: { sha256: digest, uploadedAt: String(Date.now()) },
    httpMetadata: { contentType: "application/octet-stream" },
  })
  if (stored === null) {
    const existing = await bucket.head(contentObjectKey(digest))
    return { digest, bytes: existing?.size ?? bytes.byteLength, written: false }
  }
  return { digest, bytes: stored.size, written: true }
}

/** Serve one immutable object with Range/ETag support and edge caching.
 *  No token: content digests are unguessable capabilities, and the control
 *  plane only ever hands out digests it computed itself. */
export const contentGet = async (
  request: Request,
  bucket: Bucket,
  digest: string,
  opts?: { readonly cache?: EdgeCache | undefined },
): Promise<Response> => {
  try {
    assertSha256Hex(digest, "digest")
  } catch (error) {
    return errorJson(400, "bad_request", (error as Error).message)
  }
  return respondWithObject(bucket, request, contentObjectKey(digest), { cache: opts?.cache })
}

/** Raw bytes of one immutable object. Throws 404 when missing — callers that
 *  translate to responses catch it. */
export const contentGetBytes = async (bucket: Bucket, digest: string): Promise<Uint8Array> => {
  assertSha256Hex(digest, "digest")
  const stored = await bucket.get(contentObjectKey(digest))
  if (stored === null) throw new BlobError(404, `content not found: ${digest}`)
  const bytes = await new Response(stored.body).arrayBuffer()
  const out = new Uint8Array(bytes.byteLength)
  out.set(new Uint8Array(bytes))
  return out
}

/** Direct bucket access to immutable objects, for trusted server code that
 *  already holds the binding (plans, bundles). */
export const content = {
  get: contentGetBytes,
  put: contentPut,
}
