/**
 * The runner's half of the OCI pull-through cache: every byte comes from the control plane
 * (`GET {base}/oci/{registry}/{repository}/manifests/{tag or digest}` and `.../blobs/{digest}`),
 * authenticated with the attempt's lease token. The runner never speaks to a registry itself.
 */
import { createHash } from "node:crypto"
import { createWriteStream } from "node:fs"
import { rm } from "node:fs/promises"
import { Readable, Transform } from "node:stream"
import { pipeline } from "node:stream/promises"
import { manifestReference, parseRef, type OciRef } from "@cf-ci/plan"

export interface OciClientOptions {
  /** Control-plane base URL (`CF_CI_URL`, which already names the attempt). */
  readonly baseUrl: string
  /** The attempt's lease token. It authenticates the OCI calls and never enters a step environment. */
  readonly lease: string
  readonly fetchImpl?: typeof fetch | undefined
  /** Downloads at once across all images of one job. */
  readonly concurrency?: number | undefined
}

export interface OciDescriptor {
  readonly mediaType: string
  readonly digest: string
  readonly size: number
}

export interface OciImageConfig {
  readonly env: ReadonlyArray<string>
  readonly user: string
  readonly workingDir: string
  readonly entrypoint: ReadonlyArray<string>
  readonly cmd: ReadonlyArray<string>
}

export interface OciManifest {
  readonly ref: OciRef
  /** Canonical `sha256:hex` digest of the manifest bytes. */
  readonly digest: string
  readonly config: OciDescriptor
  readonly layers: ReadonlyArray<OciDescriptor>
}

const MANIFEST_ACCEPT = [
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
].join(", ")

const ATTEMPTS = 4
export const DOWNLOAD_PARALLEL = 6

/** Refused by the control plane or malformed: retrying the same bytes cannot help. */
export class OciRefused extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = "OciRefused"
    this.status = status
  }
}

/** The bytes are not the ones their digest names. Never retried: the same bytes would fail again. */
export class OciDigestMismatch extends Error {
  constructor(what: string) {
    super(`${what} does not match its sha256 digest`)
    this.name = "OciDigestMismatch"
  }
}

const fetchOf = (options: OciClientOptions): typeof fetch => options.fetchImpl ?? fetch

const repoPath = (ref: OciRef): string => `${ref.registry}/${ref.repository}`

function isRetryable(error: unknown): boolean {
  if (error instanceof OciRefused) return error.status === 429 || error.status >= 500
  // A network failure surfaces as a TypeError from fetch.
  return error instanceof TypeError
}

/** Runs `run` up to ATTEMPTS times with backoff. Refusals and digest mismatches fail at once. */
async function retried<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run()
    } catch (caught) {
      if (!isRetryable(caught) || attempt + 1 >= ATTEMPTS) throw caught
      await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt))
    }
  }
}

async function get(
  options: OciClientOptions,
  path: string,
  accept: string,
): Promise<Response> {
  const url = `${options.baseUrl}/oci/${path}`
  return retried(async () => {
    const response = await fetchOf(options)(url, {
      headers: { authorization: `Bearer ${options.lease}`, accept },
    })
    if (!response.ok) {
      if (response.status === 404) throw new OciRefused(404, `image not found: ${path}`)
      throw new OciRefused(response.status, `GET ${path} refused: HTTP ${response.status} ${(await response.text()).slice(0, 200)}`)
    }
    return response
  })
}

interface RawManifest {
  readonly mediaType?: unknown
  readonly manifests?: unknown
  readonly config?: unknown
  readonly layers?: unknown
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== "string") return undefined
    out.push(item)
  }
  return out
}

function descriptorOf(value: unknown): OciDescriptor | undefined {
  const record = asRecord(value)
  if (record === undefined) return undefined
  const { mediaType, digest, size } = record
  if (typeof mediaType !== "string" || typeof digest !== "string" || typeof size !== "number") return undefined
  if (!/^[A-Za-z][A-Za-z0-9+_.-]*:[0-9A-Fa-f]{32,}$/.test(digest)) return undefined
  return { mediaType, digest, size }
}

const sha256Hex = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex")

function checkDigestHex(digest: string, actual: string, what: string): void {
  const hex = digest.includes(":") ? (digest.split(":")[1] ?? "") : digest
  if (hex.toLowerCase() !== actual.toLowerCase()) throw new OciDigestMismatch(what)
}

interface FetchedManifest {
  readonly digest: string
  readonly body: RawManifest
  readonly raw: Buffer
}

/** One manifest document, verified when fetched by digest. Follows a `linux/amd64` index entry. */
async function fetchManifest(options: OciClientOptions, ref: OciRef, reference: string): Promise<FetchedManifest> {
  const response = await get(options, `${repoPath(ref)}/manifests/${encodeURIComponent(reference)}`, MANIFEST_ACCEPT)
  const raw = Buffer.from(await response.arrayBuffer())
  const header = response.headers.get("docker-content-digest") ?? undefined
  const byDigest = reference.includes(":")
  if (byDigest) checkDigestHex(reference, sha256Hex(raw), `manifest ${reference}`)
  let body: RawManifest
  try {
    body = JSON.parse(raw.toString("utf8")) as RawManifest
  } catch {
    throw new OciRefused(502, `manifest ${reference} is not JSON`)
  }
  const mediaType = typeof body.mediaType === "string" ? body.mediaType : (response.headers.get("content-type")?.split(";")[0]?.trim() ?? "")
  const digest = header ?? `sha256:${sha256Hex(raw)}`
  if (header !== undefined && byDigest) checkDigestHex(reference, (header.split(":")[1] ?? "").toLowerCase(), `manifest ${reference}`)
  return { digest, body: { ...body, mediaType }, raw }
}

function pickAmd64(body: RawManifest, ref: OciRef): OciDescriptor {
  if (!Array.isArray(body.manifests)) throw new OciRefused(502, `image ${ref.original} has no manifests list and no config`)
  const platforms: string[] = []
  for (const entry of body.manifests) {
    const record = asRecord(entry)
    const descriptor = descriptorOf(entry)
    if (record === undefined || descriptor === undefined) throw new OciRefused(502, `image ${ref.original} has a malformed index entry`)
    const platform = asRecord(record["platform"])
    const os = platform?.["os"]
    const arch = platform?.["architecture"]
    platforms.push(`${typeof os === "string" ? os : "?"}/${typeof arch === "string" ? arch : "?"}`)
    if (os === "linux" && arch === "amd64") return descriptor
  }
  throw new OciRefused(502, `image ${ref.original} has no linux/amd64 manifest (has: ${platforms.join(", ") || "none"})`)
}

/** The manifest chain for a reference: resolves a tag once, follows one index, verifies every digest fetch. */
export async function fetchImageManifest(options: OciClientOptions, ref: OciRef): Promise<OciManifest> {
  const first = await fetchManifest(options, ref, manifestReference(ref))
  const mediaType = first.body.mediaType ?? ""
  const index = mediaType === "application/vnd.docker.distribution.manifest.list.v2+json" || mediaType === "application/vnd.oci.image.index.v1+json"
  const resolved = index ? pickAmd64(first.body, ref) : { mediaType, digest: first.digest, size: first.raw.length }
  const leaf = index ? await fetchManifest(options, ref, resolved.digest) : first
  const config = descriptorOf(leaf.body.config)
  const layers = Array.isArray(leaf.body.layers) ? leaf.body.layers.map(descriptorOf) : undefined
  if (config === undefined || layers === undefined || layers.some((layer) => layer === undefined)) {
    throw new OciRefused(502, `image ${ref.original} has a manifest without a config or layers`)
  }
  return { ref, digest: leaf.digest, config, layers: layers as OciDescriptor[] }
}

/** The image's config blob: Env, User, WorkingDir, Entrypoint, Cmd. Verified against its digest. */
export async function fetchImageConfig(options: OciClientOptions, ref: OciRef, config: OciDescriptor): Promise<OciImageConfig> {
  const response = await get(options, `${repoPath(ref)}/blobs/${encodeURIComponent(config.digest)}`, "application/json")
  const raw = Buffer.from(await response.arrayBuffer())
  checkDigestHex(config.digest, sha256Hex(raw), `config ${config.digest}`)
  return parseImageConfig(ref, raw)
}

/** The image's config from already-verified bytes (a cached blob on disk). */
export function parseImageConfig(ref: OciRef, raw: Buffer): OciImageConfig {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.toString("utf8"))
  } catch {
    throw new OciRefused(502, `image ${ref.original} has a config that is not JSON`)
  }
  const inner = asRecord(asRecord(parsed)?.["config"]) ?? {}
  const env = asStringArray(inner["Env"]) ?? []
  const entrypoint = asStringArray(inner["Entrypoint"]) ?? []
  const cmd = asStringArray(inner["Cmd"]) ?? []
  const user = typeof inner["User"] === "string" ? inner["User"] : ""
  const workingDir = typeof inner["WorkingDir"] === "string" && inner["WorkingDir"] !== "" ? inner["WorkingDir"] : "/"
  return { env, user, workingDir, entrypoint, cmd }
}

/**
 * Streams one blob to `dest` and fails (deleting `dest`) unless its SHA-256 is `digest`.
 * Verified on every download; a cached copy is re-verified by the store before it is trusted.
 */
export async function downloadBlob(
  options: OciClientOptions,
  ref: OciRef,
  descriptor: OciDescriptor,
  dest: string,
): Promise<void> {
  await retried(async () => {
    const url = `${options.baseUrl}/oci/${repoPath(ref)}/blobs/${encodeURIComponent(descriptor.digest)}`
    let response: Response
    try {
      response = await fetchOf(options)(url, { headers: { authorization: `Bearer ${options.lease}` } })
    } catch (error) {
      throw error instanceof TypeError ? error : new TypeError(String(error))
    }
    if (!response.ok || response.body === null) throw new OciRefused(response.status, `blob ${descriptor.digest} unavailable: HTTP ${response.status} ${(await response.text()).slice(0, 200)}`)
    const hash = createHash("sha256")
    try {
      const tap = new Transform({
        transform(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null, data?: unknown) => void): void {
          hash.update(chunk)
          callback(null, chunk)
        },
      })
      await pipeline(Readable.from(readChunks(response.body)), tap, createWriteStream(dest))
    } catch (error) {
      await rm(dest, { force: true })
      throw error
    }
    checkDigestHex(descriptor.digest, hash.digest("hex"), `blob ${descriptor.digest}`)
  }).catch(async (error: unknown) => {
    await rm(dest, { force: true })
    throw error
  })
}

async function* readChunks(body: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return
    yield value
  }
}

/** Parses a service reference: the single place Docker naming rules live in the runner. */
export function parseServiceRef(ref: string): OciRef {
  return parseRef(ref)
}
