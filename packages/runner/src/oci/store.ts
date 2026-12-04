/**
 * Where images live on the warm disk: `/opt/cf-ci/oci/<manifest digest>/rootfs`, with the image config
 * beside it and an atomic `.complete` marker written last. An image whose marker is present and names its
 * digest is reused on the next boot and never half-trusted: a failed unpack removes the directory, so a
 * missing or mismatched marker always means "unpack again".
 *
 * Blobs are content-addressed at `<dir>/blobs/<hex>` and re-verified before a cached copy is trusted.
 *
 * The `refs` record maps the reference as written (`pgvector/pgvector:pg18`) to the digest it resolved
 * to and when. A restored job whose record is under 24 h old skips re-resolving and pulls only what
 * changed; anything older re-resolves the tag.
 */
import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

export const OCI_DIR = "/opt/cf-ci/oci"
/** A reference resolves to at most one digest for this long; afterwards the tag is resolved again. */
export const REFS_MAX_AGE_MILLIS = 24 * 3_600_000

/** Overridable for tests (`CF_CI_OCI_DIR`); the machine uses `/opt/cf-ci/oci`. */
export function ociDir(): string {
  return process.env["CF_CI_OCI_DIR"] ?? OCI_DIR
}

export const digestHex = (digest: string): string => {
  const hex = digest.includes(":") ? (digest.split(":")[1] ?? "") : digest
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error(`digest ${JSON.stringify(digest)} is not a sha256 digest`)
  return hex.toLowerCase()
}

/** The image's directory names the full manifest digest, as unpacked: `<dir>/sha256:<hex>`. */
const digestDir = (digest: string): string => {
  if (!/^sha256:[0-9a-fA-F]{64}$/.test(digest)) throw new Error(`digest ${JSON.stringify(digest)} is not a sha256 digest`)
  return digest.toLowerCase()
}

export const imageDir = (dir: string, digest: string): string => join(dir, digestDir(digest))
export const imageRootfs = (dir: string, digest: string): string => join(imageDir(dir, digest), "rootfs")
export const imageConfigFile = (dir: string, digest: string): string => join(imageDir(dir, digest), "config.json")
const imageMarker = (dir: string, digest: string): string => join(imageDir(dir, digest), ".complete")
export const blobFile = (dir: string, digest: string): string => join(dir, "blobs", digestHex(digest) + ".blob")
const refsFile = (dir: string): string => join(dir, "refs.json")

/** The unpack marker names the digest it unpacked. Present and matching: reuse. Anything else: unpack again. */
export async function isComplete(dir: string, digest: string): Promise<boolean> {
  let text: string
  try {
    text = await readFile(imageMarker(dir, digest), "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
    throw error
  }
  return text.trim() === digestHex(digest)
}

/** Records a finished unpack. Atomic: the marker appears only when the whole image is on disk. */
export async function markComplete(dir: string, digest: string): Promise<void> {
  const marker = imageMarker(dir, digest)
  const tmp = `${marker}.tmp-${process.pid}`
  await mkdir(imageDir(dir, digest), { recursive: true })
  await writeFile(tmp, `${digestHex(digest)}\n`)
  await rename(tmp, marker)
}

/** Drops a failed or superseded unpack so it is never trusted. */
export async function clearImage(dir: string, digest: string): Promise<void> {
  await rm(imageDir(dir, digest), { recursive: true, force: true })
}

export interface RefsRecord {
  readonly [ref: string]: { readonly digest: string; readonly at: number } | undefined
}

export async function readRefs(dir: string): Promise<RefsRecord> {
  let text: string
  try {
    text = await readFile(refsFile(dir), "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return {}
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {}
  const out: Record<string, { readonly digest: string; readonly at: number }> = {}
  for (const [ref, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== "object" || value === null) continue
    const record = value as Record<string, unknown>
    if (typeof record["digest"] === "string" && typeof record["at"] === "number") {
      out[ref] = { digest: record["digest"], at: record["at"] }
    }
  }
  return out
}

/** Atomic: a reader sees the old record or the new one, never a half-written file. */
export async function writeRefs(dir: string, refs: RefsRecord): Promise<void> {
  await mkdir(dir, { recursive: true })
  const file = refsFile(dir)
  const tmp = `${file}.tmp-${process.pid}`
  await writeFile(tmp, JSON.stringify(refs))
  await rename(tmp, file)
}

/** The recorded digest for `ref`, when the record is present, well-formed and under 24 h old. */
export function freshDigest(refs: RefsRecord, ref: string, now: number): string | undefined {
  const record = refs[ref]
  if (record === undefined) return undefined
  if (!/^[A-Za-z][A-Za-z0-9+_.-]*:[0-9A-Fa-f]{32,}$/.test(record.digest)) return undefined
  if (!Number.isFinite(record.at) || now - record.at > REFS_MAX_AGE_MILLIS || record.at > now) return undefined
  return record.digest
}

/** SHA-256 of a whole file, streamed. A cached blob is re-verified with this before it is trusted. */
export async function sha256File(file: string): Promise<string> {
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(file) as AsyncIterable<Buffer>) hash.update(chunk)
  return hash.digest("hex")
}
