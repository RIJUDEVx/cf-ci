import { BlobError, assertDigest, assertRepo, assertScope } from "./validate.ts"
import type { Bucket } from "./r2.ts"

/** Small finished-work results at `reuse/{repo}/{scope}/{key}`. The `key` is
 *  always a sha256 hex digest (the run reducer hashes the canonical reuse
 *  input first), so entries are content-addressed. First writer wins; reads
 *  try scopes in order (parallel, first wins). */

export const REUSE_MAX_BYTES = 256 * 1024

export const reuseObjectKey = (repo: string, scope: string, key: string): string => {
  assertRepo(repo)
  assertScope(scope)
  assertDigest(key, "reuse key")
  return `reuse/${repo}/${scope}/${key}`
}

export interface ReuseGet {
  readonly repo: string
  readonly scopes: ReadonlyArray<string>
  readonly key: string
}

const decodeValue = async (bucket: Bucket, object: string): Promise<unknown> => {
  const stored = await bucket.get(object)
  if (stored === null) return undefined
  const text = await new Response(stored.body).text()
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new BlobError(500, `corrupt reuse entry: ${object}`)
  }
}

/** The stored JSON value, or null on miss. Parallel across scopes; the
 *  earliest scope's entry wins. */
export const reuseGet = async (bucket: Bucket, query: ReuseGet): Promise<unknown> => {
  assertRepo(query.repo)
  assertDigest(query.key, "reuse key")
  if (query.scopes.length === 0 || query.scopes.length > 16) {
    throw new BlobError(400, "scopes must list 1..16 entries")
  }
  for (const scope of query.scopes) assertScope(scope)
  const objects = query.scopes.map((scope) => reuseObjectKey(query.repo, scope, query.key))
  const values = await Promise.all(objects.map(async (object) => await decodeValue(bucket, object)))
  for (const value of values) {
    if (value !== undefined) return value
  }
  return null
}

export interface ReuseLocator {
  readonly repo: string
  readonly scope: string
  readonly key: string
}

/** Store one entry. The value must JSON-encode to at most 256 KiB.
 *  Conditional put: returns true on write, false when the race is lost
 *  (the stored entry already exists and is left untouched). */
export const reusePut = async (bucket: Bucket, locator: ReuseLocator, value: unknown): Promise<boolean> => {
  const object = reuseObjectKey(locator.repo, locator.scope, locator.key)
  let encoded: string
  try {
    encoded = JSON.stringify(value) ?? "null"
  } catch {
    throw new BlobError(400, "reuse value is not JSON-serializable")
  }
  if (new TextEncoder().encode(encoded).byteLength > REUSE_MAX_BYTES) {
    throw new BlobError(413, `reuse value exceeds ${REUSE_MAX_BYTES} bytes`)
  }
  const stored = await bucket.put(object, encoded, {
    onlyIf: { etagDoesNotMatch: "*" },
    customMetadata: { uploadedAt: String(Date.now()) },
    httpMetadata: { contentType: "application/json" },
  })
  return stored !== null
}

/** Direct forms used by trusted server code (run/reuse lookups). */
export const reuse = {
  get: reuseGet,
  put: reusePut,
}
