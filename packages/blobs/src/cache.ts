import { BlobError, assertName, assertObjectKey, assertRepo, assertScope, assertSha256Hex, encodeKey, encodeSegment } from "./validate.ts"
import { listAll, metaOf } from "./r2.ts"
import type { Bucket } from "./r2.ts"

export const CACHE_MANIFEST_TYPE = "application/vnd.cf-ci.cache-manifest+json"
export const MAX_CACHE_LAYERS = 8
const MAX_MANIFEST_BYTES = 512 * 1024
const MAX_DELETED_PATH_LENGTH = 4096

export interface CacheLayer {
  readonly object: string
  readonly sha256: string
  readonly bytes: number
  readonly deleted?: ReadonlyArray<string>
}

export interface CacheManifest {
  readonly version: 1
  readonly layers: ReadonlyArray<CacheLayer>
}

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

/** Delta blobs live under `cache-delta/` so `cache/{repo}/{scope}/{name}/`
 *  restore listings only see top-level cache entries and manifests. */
export const cacheDeltaObjectKey = (repo: string, scope: string, name: string, id: string): string => {
  assertRepo(repo)
  assertScope(scope)
  assertName(name)
  return `cache-delta/${repo}/${scope}/${name}/${encodeSegment(id)}`
}

/** Disks: one R2 object per (repo, name, saving attempt).
 *
 *  Layout: `disk/{repo}/{name}/{encoded attempt}`. A 64-hex sha256 passes
 *  through `encodeSegment` unchanged, so callers may pass the raw attempt id
 *  or its hash; anything else is percent-encoded into a single segment, and
 *  every component is validated like cache keys. */
export const diskObjectKey = (repo: string, name: string, attempt: string): string => {
  assertRepo(repo)
  assertName(name)
  return `disk/${repo}/${name}/${encodeSegment(attempt)}`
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
  readonly layers?: ReadonlyArray<CacheLayer>
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const isSha256Hex = (value: string): boolean => {
  try {
    assertSha256Hex(value)
    return true
  } catch {
    return false
  }
}

const isValidLayerObject = (
  object: string,
  repo: string | null,
  allowedScopes: ReadonlySet<string> | null,
): boolean => {
  try {
    assertObjectKey(object)
  } catch {
    return false
  }
  const parts = object.split("/")
  if (parts.length < 6) return false
  const [kind, owner, repoName, scope, name] = parts
  if (kind !== "cache" && kind !== "cache-delta") return false
  if (owner === undefined || repoName === undefined || scope === undefined || name === undefined) return false
  const objectRepo = `${owner}/${repoName}`
  if (repo !== null && objectRepo !== repo) return false
  try {
    assertRepo(objectRepo)
    assertScope(scope)
    assertName(name)
  } catch {
    return false
  }
  if (allowedScopes !== null && !allowedScopes.has(scope)) return false
  return true
}

const validateLayer = (
  raw: unknown,
  repo: string | null,
  allowedScopes: ReadonlySet<string> | null,
): CacheLayer | null => {
  if (!isRecord(raw)) return null
  const object = raw["object"]
  const sha256 = raw["sha256"]
  const bytes = raw["bytes"]
  const deleted = raw["deleted"]
  if (typeof object !== "string" || !isValidLayerObject(object, repo, allowedScopes)) return null
  if (typeof sha256 !== "string" || !isSha256Hex(sha256)) return null
  if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0) return null
  if (deleted !== undefined) {
    if (!Array.isArray(deleted)) return null
    const cleanDeleted: Array<string> = []
    for (const entry of deleted) {
      if (typeof entry !== "string" || entry.length > MAX_DELETED_PATH_LENGTH) return null
      cleanDeleted.push(entry)
    }
    return { object, sha256, bytes, deleted: cleanDeleted }
  }
  return { object, sha256, bytes }
}

const parseManifestJson = (
  raw: unknown,
  repo: string | null,
  allowedScopes: ReadonlySet<string> | null,
): CacheManifest | null => {
  if (!isRecord(raw) || raw["version"] !== 1 || !Array.isArray(raw["layers"])) return null
  const rawLayers = raw["layers"]
  if (rawLayers.length === 0 || rawLayers.length > MAX_CACHE_LAYERS) return null
  const layers: Array<CacheLayer> = []
  for (const item of rawLayers) {
    const layer = validateLayer(item, repo, allowedScopes)
    if (layer === null) return null
    layers.push(layer)
  }
  return { version: 1, layers }
}

/** Read and validate a cache manifest, verifying every referenced layer
 *  belongs to `repo` + `allowedScopes` and still exists in `bucket` with
 *  matching `sha256`. Any failure returns `null` (safe miss). */
export const readCacheManifest = async (
  bucket: Bucket,
  object: string,
  repo: string,
  allowedScopes: ReadonlyArray<string>,
): Promise<CacheManifest | null> => {
  const body = await bucket.get(object)
  if (body === null) return null
  if (body.size > MAX_MANIFEST_BYTES) {
    await body.body.cancel().catch(() => undefined)
    return null
  }
  let parsed: unknown
  try {
    const text = await new Response(body.body).text()
    if (text.length > MAX_MANIFEST_BYTES) return null
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  const manifest = parseManifestJson(parsed, repo, new Set(allowedScopes))
  if (manifest === null) return null
  const heads = await Promise.all(manifest.layers.map((layer) => bucket.head(layer.object)))
  for (let i = 0; i < manifest.layers.length; i++) {
    const head = heads[i]
    const layer = manifest.layers[i]
    if (head === undefined || head === null || layer === undefined) return null
    if (metaOf(head)["sha256"] !== layer.sha256) return null
  }
  return manifest
}

const hitFromManifest = (key: string, object: string, manifest: CacheManifest): CacheHit | null => {
  const lastLayer = manifest.layers[manifest.layers.length - 1]
  if (lastLayer === undefined) return null
  const bytes = manifest.layers.reduce((sum, layer) => sum + layer.bytes, 0)
  return { key, object, sha256: lastLayer.sha256, bytes, layers: manifest.layers }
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
    const meta = metaOf(head)
    const sha256 = meta["sha256"]
    if (sha256 === undefined || sha256 === "") continue
    const object = exactKeys[i] ?? ""
    if (meta["kind"] === "manifest") {
      const manifest = await readCacheManifest(bucket, object, query.repo, query.scopes)
      if (manifest === null) continue
      const hit = hitFromManifest(query.key, object, manifest)
      if (hit !== null) return hit
      continue
    }
    return { key: query.key, object, sha256, bytes: head.size }
  }

  const seen = new Set(exactKeys)
  const candidates: Array<{
    scopeIndex: number
    object: string
    uploadedAt: number
    sha256: string
    bytes: number
    isManifest: boolean
  }> = []
  for (const { scopeIndex, listed } of await restorePromise) {
    for (const head of listed) {
      if (seen.has(head.key)) continue
      const meta = metaOf(head)
      const sha256 = meta["sha256"]
      if (sha256 === undefined || sha256 === "") continue
      candidates.push({
        scopeIndex,
        object: head.key,
        uploadedAt: uploadedAtOf(meta),
        sha256,
        bytes: head.size,
        isManifest: meta["kind"] === "manifest",
      })
    }
  }
  if (candidates.length === 0) return null
  // Scope order comes first: a trusted entry from main must win over a newer members entry.
  candidates.sort((a, b) =>
    a.scopeIndex - b.scopeIndex || b.uploadedAt - a.uploadedAt || (a.object < b.object ? -1 : a.object > b.object ? 1 : 0),
  )
  for (const winner of candidates) {
    const key = decodeKey(winner.object.slice(cachePrefix(query.repo, query.scopes[winner.scopeIndex] ?? "", query.name).length))
    if (winner.isManifest) {
      const manifest = await readCacheManifest(bucket, winner.object, query.repo, query.scopes)
      if (manifest === null) continue
      const hit = hitFromManifest(key, winner.object, manifest)
      if (hit !== null) return hit
      continue
    }
    return { key, object: winner.object, sha256: winner.sha256, bytes: winner.bytes }
  }
  return null
}

export interface CacheManifestWrite {
  readonly repo: string
  readonly scope: string
  readonly name: string
  readonly key: string
  readonly layers: ReadonlyArray<CacheLayer>
}

const sha256HexString = async (text: string): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("")
}

/** Write a cache manifest (`kind: "manifest"`) with conditional first-writer-wins
 *  put. Returns null on race loss. */
export const cacheWriteManifest = async (
  bucket: Bucket,
  input: CacheManifestWrite,
): Promise<{ readonly object: string; readonly sha256: string; readonly bytes: number } | null> => {
  const object = cacheObjectKey(input.repo, input.scope, input.name, input.key)
  if (input.layers.length === 0 || input.layers.length > MAX_CACHE_LAYERS) {
    throw new BlobError(400, `manifest layers must list 1..${MAX_CACHE_LAYERS} entries`)
  }
  const layers: Array<CacheLayer> = []
  for (const rawLayer of input.layers) {
    const validated = validateLayer(rawLayer, input.repo, null)
    if (validated === null) {
      throw new BlobError(400, `invalid cache manifest layer: ${rawLayer.object}`)
    }
    layers.push(validated)
  }
  const manifest: CacheManifest = { version: 1, layers }
  const body = JSON.stringify(manifest)
  if (body.length > MAX_MANIFEST_BYTES) {
    throw new BlobError(400, "cache manifest exceeds maximum size")
  }
  const sha256 = await sha256HexString(body)
  const stored = await bucket.put(object, body, {
    onlyIf: { etagDoesNotMatch: "*" },
    sha256,
    customMetadata: { sha256, kind: "manifest", uploadedAt: String(Date.now()) },
    httpMetadata: { contentType: CACHE_MANIFEST_TYPE },
  })
  if (stored === null) return null
  return { object, sha256, bytes: stored.size }
}

/** Eviction helper: return the `cache/` and `cache-delta/` object keys
 *  referenced by a surviving manifest, or `[]` on non-manifest / error. */
export const manifestLayerObjects = async (bucket: Bucket, object: string): Promise<ReadonlyArray<string>> => {
  const body = await bucket.get(object)
  if (body === null) return []
  if (metaOf(body)["kind"] !== "manifest" || body.size > MAX_MANIFEST_BYTES) {
    await body.body.cancel().catch(() => undefined)
    return []
  }
  let parsed: unknown
  try {
    const text = await new Response(body.body).text()
    if (text.length > MAX_MANIFEST_BYTES) return []
    parsed = JSON.parse(text)
  } catch {
    return []
  }
  const manifest = parseManifestJson(parsed, null, null)
  return manifest === null ? [] : manifest.layers.map((layer) => layer.object)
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
