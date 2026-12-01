import { BlobError, assertName, assertRepo, assertScope, assertSha256Hex, encodeKey, encodeSegment } from "./validate.ts"
import { listAll, metaOf } from "./r2.ts"
import type { Bucket } from "./r2.ts"

/** Build-tool remote cache over one R2 binding.
 *
 *  Layout: `cache/{repo}/{scope}/{name}/{encoded key}`. `scope` partitions
 *  trust: a PR job reads `["pr-12", "trusted"]` and writes only `pr-12`; a
 *  trusted reader passes `["trusted"]` and can never see `pr-12` objects,
 *  so a hostile cache entry can neither overwrite nor shadow trusted ones.
 *  First writer wins via conditional put, so entries are immutable and safe
 *  to edge-cache. */

export const cacheObjectKey = (repo: string, scope: string, name: string, key: string): string => {
  assertRepo(repo)
  assertScope(scope)
  assertName(name)
  return `cache/${repo}/${scope}/${name}/${encodeKey(key)}`
}

const cachePrefix = (repo: string, scope: string, name: string): string => {
  assertRepo(repo)
  assertScope(scope)
  assertName(name)
  return `cache/${repo}/${scope}/${name}/`
}

export interface CacheLookup {
  readonly repo: string
  readonly scopes: ReadonlyArray<string>
  readonly name: string
  readonly key: string
  readonly restore?: ReadonlyArray<string>
}

export interface CacheHit {
  readonly key: string
  readonly object: string
  readonly sha256: string
  readonly bytes: number
}

/** Encode a restore prefix. Unlike keys, prefixes may be empty (match
 *  everything under the name) or end at a segment boundary with `/`; matching
 *  is a plain string prefix on the encoded form. */
const encodePrefix = (prefix: string): string => {
  if (prefix.length > 1024) throw new BlobError(400, "restore prefix too long")
  if (prefix === "") return ""
  const trailing = prefix.endsWith("/")
  const parts = prefix.split("/").filter((part, i, all) => !(trailing && i === all.length - 1))
  return `${parts.map(encodeSegment).join("/")}${trailing ? "/" : ""}`
}

const decodeKey = (encoded: string): string => {
  try {
    return encoded.split("/").map(decodeURIComponent).join("/")
  } catch {
    return encoded
  }
}
const uploadedAtOf = (meta: Record<string, string>): number => {
  const raw = meta["uploadedAt"]
  const parsed = raw === undefined ? Number.NaN : Number(raw)
  return Number.isFinite(parsed) ? (parsed as number) : Number.NEGATIVE_INFINITY
}

/** Exact key in each scope in order, then restore prefixes newest-first.
 *  All heads and all lists fire in parallel; the decision is purely on the
 *  results, so parallelism never changes the answer. Recency comes from the
 *  stored `uploadedAt`, never from list order — encoded keys do not sort by
 *  age. Returns null on miss. */
export const lookup = async (bucket: Bucket, query: CacheLookup): Promise<CacheHit | null> => {
  assertRepo(query.repo)
  assertName(query.name)
  if (query.scopes.length === 0 || query.scopes.length > 16) {
    throw new BlobError(400, "scopes must list 1..16 entries")
  }
  for (const scope of query.scopes) assertScope(scope)
  const exactKeys = query.scopes.map((scope) => cacheObjectKey(query.repo, scope, query.name, query.key))
  const exactPromise = Promise.all(exactKeys.map(async (object) => await bucket.head(object)))

  const restorePrefixes = (query.restore ?? []).map(encodePrefix)
  const restorePromise = Promise.all(
    query.scopes.flatMap((scope, scopeIndex) =>
      restorePrefixes.map(async (prefix) => {
        const listed = await listAll(bucket, `${cachePrefix(query.repo, scope, query.name)}${prefix}`)
        return { scopeIndex, listed }
      }),
    ),
  )

  const exact = await exactPromise
  for (let i = 0; i < exact.length; i++) {
    const head = exact[i]
    if (head === undefined || head === null) continue
    const sha256 = metaOf(head)["sha256"]
    if (sha256 === undefined || sha256 === "") continue
    return { key: query.key, object: exactKeys[i] ?? "", sha256, bytes: head.size }
  }

  const seen = new Set(exactKeys)
  const candidates: Array<{ scopeIndex: number; object: string; uploadedAt: number; sha256: string; bytes: number }> = []
  for (const { scopeIndex, listed } of await restorePromise) {
    for (const head of listed) {
      if (seen.has(head.key)) continue
      const meta = metaOf(head)
      const sha256 = meta["sha256"]
      if (sha256 === undefined || sha256 === "") continue
      candidates.push({ scopeIndex, object: head.key, uploadedAt: uploadedAtOf(meta), sha256, bytes: head.size })
    }
  }
  if (candidates.length === 0) return null
  candidates.sort((a, b) =>
    b.uploadedAt - a.uploadedAt || a.scopeIndex - b.scopeIndex || (a.object < b.object ? -1 : a.object > b.object ? 1 : 0),
  )
  const winner = candidates[0]
  if (winner === undefined) return null
  const key = decodeKey(winner.object.slice(cachePrefix(query.repo, query.scopes[winner.scopeIndex] ?? "", query.name).length))
  return { key, object: winner.object, sha256: winner.sha256, bytes: winner.bytes }
}

export interface CacheSave {
  readonly repo: string
  readonly scope: string
  readonly name: string
  readonly key: string
  readonly body: string | ArrayBuffer | ReadableStream<Uint8Array>
  readonly sha256: string
  readonly contentType?: string
}

/** Conditional put (`etagDoesNotMatch: "*"`): the first writer wins and the
 *  loser's bytes are never stored. R2 verifies `sha256` server-side, so a
 *  corrupt or lying upload fails instead of poisoning the cache. Returns
 *  null when the race is lost. */
export const cacheSave = async (
  bucket: Bucket,
  save: CacheSave,
): Promise<{ readonly object: string; readonly bytes: number } | null> => {
  assertSha256Hex(save.sha256)
  const object = cacheObjectKey(save.repo, save.scope, save.name, save.key)
  const stored = await bucket.put(object, save.body, {
    onlyIf: { etagDoesNotMatch: "*" },
    sha256: save.sha256,
    customMetadata: { sha256: save.sha256, uploadedAt: String(Date.now()) },
    httpMetadata: { contentType: save.contentType ?? "application/octet-stream" },
  })
  if (stored === null) return null
  return { object, bytes: stored.size }
}

export interface CacheLocator {
  readonly repo: string
  readonly scope: string
  readonly name: string
  readonly key: string
}

/** Direct forms used by trusted server code (run/cache lookups, presigned
 *  object names). */
export const cache = {
  lookup,
  save: cacheSave,
  objectKey: (locator: CacheLocator): string =>
    cacheObjectKey(locator.repo, locator.scope, locator.name, locator.key),
}
