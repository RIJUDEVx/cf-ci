/**
 * The control plane's OCI pull-through cache: `GET {base}/oci/{registry}/{repository}/manifests/{tag or digest}`
 * and `.../blobs/{digest}`. The runner authenticates with its attempt lease (checked by the route's caller);
 * this module speaks to the upstream registry with the anonymous token flow and caches in R2.
 *
 * Only repositories the job declared (`allowed`, normalized `registry/repository`) are served; everything
 * else is 403. Only GET; anything else under a valid route is 405, and anything unparseable is 404.
 *
 * Upstream auth is the `WWW-Authenticate: Bearer realm,service,scope` flow. The realm must be `https` and
 * never an IP or localhost: a registry that redirects auth at an internal address is refused. Blob
 * redirects are followed, dropping `Authorization` across hosts. Tokens are cached in memory to `expires_in`.
 *
 * Blobs and by-digest manifests are cached at `oci/blob/{digest}` and verified before they are trusted
 * (R2's `sha256` put option, plus a metadata check on every read). By-tag manifests are cached for 10
 * minutes at `oci/tag/{registry}/{repository}/{tag}`. R2 puts carry a known content length
 * (`FixedLengthStream` for blobs); a layer is streamed, never buffered (the Worker has 128 MB).
 */
import type { Bucket, BucketValue } from "@cf-ci/blobs"
import { respondWithObject } from "@cf-ci/blobs"

export interface OciRouteDeps {
  readonly bucket: Bucket
  /** Normalized `registry/repository` strings the job declared. */
  readonly allowed: ReadonlyArray<string>
  /** `registry/repository:tag` as declared. A tag no job declared would be a way to send text to a registry. */
  readonly tags: ReadonlyArray<string>
  /** Optional `Authorization` header value per registry hostname (e.g. `"Basic ..."` or `"Bearer ..."`). */
  readonly registryAuth?: Readonly<Record<string, string>> | undefined
  readonly fetch?: typeof fetch | undefined
  readonly now?: (() => number) | undefined
}

/** By-tag manifest cache: ten minutes, keyed by ref. */
export const TAG_CACHE_MILLIS = 10 * 60_000
const TOKEN_SKEW_MILLIS = 30_000
const MAX_REDIRECTS = 5

const DIGEST = /^[A-Za-z][A-Za-z0-9+_.-]*:[0-9A-Fa-f]{32,}$/
/** The only digest this cache stores and verifies: R2's `sha256` option names it. */
const SHA256_DIGEST = /^sha256:[0-9a-fA-F]{64}$/
const hexOf = (digest: string): string => digest.slice("sha256:".length)
const MANIFEST_ACCEPT = [
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
].join(", ")

const text = (status: number, body: string): Response =>
  new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } })

interface Token {
  readonly value: string
  readonly expiresAt: number
}

const tokens = new Map<string, Token>()

function fetchOf(deps: OciRouteDeps): typeof fetch {
  return deps.fetch ?? fetch
}

function nowOf(deps: OciRouteDeps): number {
  return deps.now?.() ?? Date.now()
}

/** The realm of a Bearer challenge must be https and never an IP or localhost. */
export function assertRealm(url: string): URL {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error(`OCI auth realm ${JSON.stringify(url)} is not a URL`)
  }
  if (parsed.protocol !== "https:") throw new Error(`OCI auth realm ${JSON.stringify(url)} is not https`)
  const host = parsed.hostname.toLowerCase()
  if (host === "" || host === "localhost" || host.endsWith(".localhost")) {
    throw new Error(`OCI auth realm ${JSON.stringify(url)} is not a public registry`)
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(":")) {
    throw new Error(`OCI auth realm ${JSON.stringify(url)} is not a public registry`)
  }
  return parsed
}

function parseChallenge(header: string | null): { readonly realm: string; readonly service: string; readonly scope: string } | undefined {
  if (header === null) return undefined
  const bearer = /Bearer\s+(.*)/i.exec(header)?.[1]
  if (bearer === undefined) return undefined
  const params: Record<string, string> = {}
  for (const match of bearer.matchAll(/(\w+)="([^"]*)"/g)) {
    const key = match[1]
    const value = match[2]
    if (key !== undefined && value !== undefined) params[key] = value
  }
  const realm = params["realm"]
  if (realm === undefined || realm === "") return undefined
  return { realm, service: params["service"] ?? "", scope: params["scope"] ?? "" }
}

async function anonymousToken(
  deps: OciRouteDeps,
  upstream: string,
  repository: string,
  challenge: { readonly realm: string; readonly service: string; readonly scope: string },
  auth?: string,
): Promise<string> {
  const service = challenge.service !== "" ? challenge.service : upstream
  const scope = challenge.scope !== "" ? challenge.scope : `repository:${repository}:pull`
  const key = `${challenge.realm}|${service}|${scope}`
  if (auth === undefined) {
    const cached = tokens.get(key)
    if (cached !== undefined && cached.expiresAt > nowOf(deps)) return cached.value
  }
  const url = new URL(assertRealm(challenge.realm).toString())
  url.searchParams.set("service", service)
  url.searchParams.set("scope", scope)
  const headers: Record<string, string> = { accept: "application/json" }
  if (auth !== undefined) headers["authorization"] = auth
  const response = await fetchOf(deps)(url.toString(), { headers })
  if (!response.ok) throw new Error(`OCI auth realm refused: HTTP ${response.status}`)
  let parsed: unknown
  try {
    parsed = await response.json()
  } catch {
    throw new Error("OCI auth realm answered what is not JSON")
  }
  if (typeof parsed !== "object" || parsed === null) throw new Error("OCI auth realm answered what is not JSON")
  const record = parsed as Record<string, unknown>
  const value = record["token"] ?? record["access_token"]
  if (typeof value !== "string" || value === "") throw new Error("OCI auth realm issued no token")
  const expiresIn = typeof record["expires_in"] === "number" ? record["expires_in"] : 300
  if (auth === undefined) {
    tokens.set(key, { value, expiresAt: nowOf(deps) + Math.max(expiresIn * 1000 - TOKEN_SKEW_MILLIS, 0) })
  }
  return value
}

/** For tests: forget cached realm tokens. */
export function clearTokenCache(): void {
  tokens.clear()
}

async function upstreamGet(
  deps: OciRouteDeps,
  url: string,
  accept: string,
  authorization: string | undefined,
  redirect: number,
): Promise<Response> {
  const response = await fetchOf(deps)(url, {
    headers: authorization === undefined ? { accept } : { accept, authorization },
    redirect: "manual",
  })
  if ((response.status === 301 || response.status === 302 || response.status === 303 || response.status === 307 || response.status === 308) && redirect > 0) {
    const location = response.headers.get("location")
    await response.body?.cancel().catch(() => undefined)
    if (location === null) return response
    const next = new URL(location, url).toString()
    assertRealm(next)
    // Authorization never crosses hosts: a blob redirect at a CDN must not receive the registry token.
    const sameHost = new URL(next).host === new URL(url).host
    return upstreamGet(deps, next, accept, sameHost ? authorization : undefined, redirect - 1)
  }
  return response
}

/**
 * Docker Hub limits anonymous pulls by address, and Workers share theirs with everyone, so it refuses often.
 * Google's public mirror of it needs no account. Whatever a host answers, a digest is checked before it is stored.
 */
const upstreamHosts = (registry: string): ReadonlyArray<string> =>
  registry === "docker.io" ? ["registry-1.docker.io", "mirror.gcr.io"] : [registry]

const authForUpstream = (deps: OciRouteDeps, registry: string, upstream: string): string | undefined => {
  const map = deps.registryAuth
  if (map === undefined) return undefined
  if (map[upstream] !== undefined) return map[upstream]
  if (upstream === registry || (registry === "docker.io" && upstream === "registry-1.docker.io")) {
    return map[registry]
  }
  return undefined
}

async function fetchFirst(
  deps: OciRouteDeps, registry: string, repository: string, kind: "manifests" | "blobs", reference: string, accept: string,
): Promise<UpstreamResult> {
  let refused: unknown
  for (const host of upstreamHosts(registry)) {
    try {
      const found = await fetchUpstream(deps, host, repository, kind, reference, accept, authForUpstream(deps, registry, host))
      if (found.status !== 404 || refused === undefined) return found
    } catch (error) {
      refused ??= error
    }
  }
  throw refused
}

interface UpstreamResult {
  readonly status: number
  readonly digest: string | undefined
  readonly contentType: string | undefined
  readonly contentLength: number | undefined
  readonly body: ReadableStream<Uint8Array> | null
  readonly buffered: Uint8Array | undefined
}

async function fetchUpstream(
  deps: OciRouteDeps,
  upstream: string,
  repository: string,
  kind: "manifests" | "blobs",
  reference: string,
  accept: string,
  auth?: string,
): Promise<UpstreamResult> {
  const url = `https://${upstream}/v2/${repository}/${kind}/${reference}`
  let response = await upstreamGet(deps, url, accept, auth, MAX_REDIRECTS)
  if (response.status === 401) {
    const challenge = parseChallenge(response.headers.get("www-authenticate"))
    await response.body?.cancel().catch(() => undefined)
    if (challenge === undefined) throw new Error("OCI registry asks for auth it does not describe")
    const token = await anonymousToken(deps, upstream, repository, challenge, auth)
    response = await upstreamGet(deps, url, accept, `Bearer ${token}`, MAX_REDIRECTS)
    if (response.status === 401) {
      await response.body?.cancel().catch(() => undefined)
      throw new Error(auth === undefined ? "OCI registry refused the anonymous token" : "OCI registry refused the token")
    }
  }
  if (response.status === 404) {
    await response.body?.cancel().catch(() => undefined)
    const notFound: UpstreamResult = { status: 404, digest: undefined, contentType: undefined, contentLength: undefined, body: null, buffered: undefined }
    return notFound
  }
  if (!response.ok || response.body === null) {
    await response.body?.cancel().catch(() => undefined)
    throw new Error(`OCI registry refused: HTTP ${response.status}`)
  }
  const digest = response.headers.get("docker-content-digest") ?? undefined
  const contentType = response.headers.get("content-type")?.split(";")[0]?.trim() || undefined
  const rawLength = response.headers.get("content-length")
  const contentLength = rawLength === null ? undefined : Number(rawLength)
  if (kind === "manifests") {
    const buffered = new Uint8Array(await response.arrayBuffer())
    return { status: 200, digest, contentType, contentLength: buffered.byteLength, body: null, buffered }
  }
  return {
    status: 200,
    digest,
    contentType,
    contentLength: contentLength !== undefined && Number.isSafeInteger(contentLength) && contentLength >= 0 ? contentLength : undefined,
    body: response.body,
    buffered: undefined,
  }
}

const blobKey = (digest: string): string => `oci/blob/${digest}`
const tagKey = (registry: string, repository: string, tag: string): string =>
  `oci/tag/${registry}/${repository}/${tag}`

async function serveVerified(
  request: Request,
  bucket: Bucket,
  key: string,
  digest: string | undefined,
  maxAgeMillis: number | undefined,
  now: number,
): Promise<Response | undefined> {
  const head = await bucket.head(key)
  if (head === null) return undefined
  const meta = head.customMetadata ?? {}
  if (digest !== undefined && meta["sha256"] !== digest) {
    // An entry that is not what its key names is never trusted: drop it and fetch again.
    await bucket.delete(key).catch(() => undefined)
    return undefined
  }
  if (maxAgeMillis !== undefined) {
    const fetchedAt = Number(meta["fetchedAt"] ?? Number.NaN)
    if (!Number.isFinite(fetchedAt) || now - fetchedAt > maxAgeMillis) return undefined
  }
  return respondWithObject(bucket, request, key, {
    mapMeta: (stored) => ({ "docker-content-digest": stored["sha256"] }),
  })
}

export function ociRoute(request: Request, deps: OciRouteDeps): Promise<Response | undefined> {
  return handle(request, deps)
}

async function handle(request: Request, deps: OciRouteDeps): Promise<Response | undefined> {
  const pathname = new URL(request.url).pathname
  const marker = "/oci/"
  const at = pathname.indexOf(marker)
  if (at === -1) return undefined
  const rest = pathname.slice(at + marker.length)
  // The kind separator is the rightmost `/manifests/` or `/blobs/` whose tail holds no further slash:
  // a repository may itself contain those words.
  const kinds = ["manifests", "blobs"] as const
  let kind: (typeof kinds)[number] | undefined
  let left = ""
  let tail = ""
  let best = -1
  for (const candidate of kinds) {
    const needle = `/${candidate}/`
    const index = rest.lastIndexOf(needle)
    if (index === -1) continue
    const after = rest.slice(index + needle.length)
    if (after === "" || after.includes("/")) continue
    if (index > best) {
      best = index
      kind = candidate
      left = rest.slice(0, index)
      tail = after
    }
  }
  if (kind === undefined) return text(404, "unknown OCI path")

  let registry = ""
  let repository = ""
  let reference = ""
  try {
    const segments = left.split("/").map((segment) => decodeURIComponent(segment))
    const first = segments[0]
    if (first === undefined || first === "") return text(404, "unknown OCI path")
    registry = first.toLowerCase()
    repository = segments.slice(1).join("/").toLowerCase()
    reference = decodeURIComponent(tail)
  } catch {
    return text(400, "bad OCI path")
  }
  if (repository === "" || reference === "") return text(404, "unknown OCI path")
  if (request.method !== "GET") return text(405, "GET only")

  const allowed = new Set(deps.allowed.map((entry) => entry.toLowerCase()))
  if (!allowed.has(`${registry}/${repository}`)) return text(403, "repository not declared by this job")

  if (kind === "blobs" && !DIGEST.test(reference)) return text(400, "a blob is addressed by digest")
  const isDigest = reference.includes(":")
  if (isDigest && !SHA256_DIGEST.test(reference)) return text(400, "a digest is sha256:hex")
  if (!isDigest && !/^[\w][\w.-]{0,127}$/.test(reference)) return text(400, "not a tag")

  if (!isDigest && !deps.tags.includes(`${registry}/${repository}:${reference}`)) return text(403, "tag not declared by this job")

  try {
    assertRealm(`https://${registry}`)
    if (kind === "manifests" && !isDigest) {
      const cached = await serveVerified(request, deps.bucket, tagKey(registry, repository, reference), undefined, TAG_CACHE_MILLIS, nowOf(deps))
      if (cached !== undefined) return cached
    } else {
      const cached = await serveVerified(request, deps.bucket, blobKey(reference), reference, undefined, nowOf(deps))
      if (cached !== undefined) return cached
    }

    const accept = request.headers.get("accept") || MANIFEST_ACCEPT
    const upstream = await fetchFirst(deps, registry, repository, kind, reference, kind === "manifests" ? accept : "*/*").catch(async (error: unknown) => {
      // An old answer is better than none: the registry is unreachable, and a tag seldom moves.
      const stale = kind === "manifests" && !isDigest ? await serveVerified(request, deps.bucket, tagKey(registry, repository, reference), undefined, undefined, nowOf(deps)) : undefined
      if (stale !== undefined) return stale
      throw error
    })
    if (upstream instanceof Response) return upstream
    if (upstream.status === 404) return text(404, "image not found upstream")

    if (kind === "manifests") {
      const body = upstream.buffered ?? new Uint8Array()
      const headerDigest = upstream.digest !== undefined && SHA256_DIGEST.test(upstream.digest) ? upstream.digest : undefined
      const digest = headerDigest ?? `sha256:${await sha256Hex(body)}`
      if (isDigest && digest.toLowerCase() !== reference.toLowerCase()) {
        return text(502, "the registry answered another manifest")
      }
      await deps.bucket.put(blobKey(digest), body, {
        sha256: hexOf(digest),
        customMetadata: { sha256: digest, "content-type": upstream.contentType ?? "application/json" },
        httpMetadata: { contentType: upstream.contentType ?? "application/json" },
      })
      if (!isDigest) {
        await deps.bucket.put(tagKey(registry, repository, reference), body, {
          customMetadata: { sha256: digest, "content-type": upstream.contentType ?? "application/json", fetchedAt: String(nowOf(deps)) },
          httpMetadata: { contentType: upstream.contentType ?? "application/json" },
        })
      }
      const headers: Record<string, string> = { "docker-content-digest": digest }
      if (upstream.contentType !== undefined) headers["content-type"] = upstream.contentType
      return new Response(body, { status: 200, headers })
    }

    // A layer: stream the upstream body into R2 with a known length, verified server-side by sha256.
    const body = upstream.body
    const length = upstream.contentLength
    if (body === null || length === undefined) return text(502, "the registry answered a layer without a length")
    const fixed = new FixedLengthStream(length)
    void body.pipeTo(fixed.writable).catch(() => undefined)
    try {
      // The readable crosses into blobs' DOM-typed stream the same way asBucket does at its boundary.
      await deps.bucket.put(blobKey(reference), fixed.readable as unknown as BucketValue, {
        sha256: hexOf(reference).toLowerCase(),
        customMetadata: { sha256: reference, "content-type": upstream.contentType ?? "application/octet-stream" },
        httpMetadata: { contentType: upstream.contentType ?? "application/octet-stream" },
      })
    } catch {
      await deps.bucket.delete(blobKey(reference)).catch(() => undefined)
      return text(502, "the layer failed verification")
    }
    const cached = await serveVerified(request, deps.bucket, blobKey(reference), reference, undefined, nowOf(deps))
    if (cached !== undefined) return cached
    return text(502, "the layer was stored but cannot be read")
  } catch (error) {
    return text(502, error instanceof Error ? `upstream: ${error.message}`.slice(0, 300) : "upstream error")
  }
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>)
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("")
}
