/**
 * Ensures every service image of a job is on disk before its services start. A restored job whose `refs`
 * record is fresh reuses the recorded digest with no resolve; a complete unpack is reused with no downloads
 * at all. Anything missing is pulled through the control plane (blobs in parallel, at most six at once)
 * and unpacked in layer order, and the refs record is updated. The same digest unpacks once per call.
 */
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  DOWNLOAD_PARALLEL,
  downloadBlob,
  parseImageConfig,
  fetchImageManifest,
  type OciClientOptions,
  type OciDescriptor,
  type OciImageConfig,
} from "./client.ts"
import { parseRef } from "@cf-ci/plan"
import {
  blobFile,
  clearImage,
  digestHex,
  freshDigest,
  imageConfigFile,
  imageRootfs,
  isComplete,
  markComplete,
  ociDir,
  readRefs,
  sha256File,
  writeRefs,
  type RefsRecord,
} from "./store.ts"
import { unpackLayers } from "./unpack.ts"

export interface ServiceImageSpec {
  readonly name: string
  /** As written in the plan (`pgvector/pgvector:pg18`). */
  readonly ref: string
  readonly env: Readonly<Record<string, string>>
  readonly command: ReadonlyArray<string>
  readonly readyPort: number | undefined
  readonly readyMillis: number
}

export interface ServiceImage extends ServiceImageSpec {
  /** Canonical `sha256:hex` digest of the image manifest. */
  readonly digest: string
  readonly rootfs: string
  readonly config: OciImageConfig
}

/** Runs `run` over `items` with at most `limit` in flight. No task starts after the first failure throws. */
export async function eachLimit<T>(items: ReadonlyArray<T>, limit: number, run: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  let failed = false
  let firstError: unknown
  const worker = async (): Promise<void> => {
    while (!failed) {
      const index = next++
      if (index >= items.length) return
      try {
        await run(items[index] as T)
      } catch (error) {
        failed = true
        firstError = error
        return
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(Math.max(limit, 1), items.length) }, worker))
  if (failed) throw firstError
}

interface Resolved {
  readonly spec: ServiceImageSpec
  readonly digest: string
  /** Undefined when the unpack is complete on disk: nothing left to download. */
  readonly layers: ReadonlyArray<OciDescriptor> | undefined
  readonly configDescriptor: OciDescriptor | undefined
  /** Set when the config was read from disk rather than pulled. */
  readonly config: OciImageConfig | undefined
}

function isImageConfig(value: unknown): value is OciImageConfig {
  if (typeof value !== "object" || value === null) return false
  const record = value as Record<string, unknown>
  const strings = (key: string): boolean => Array.isArray(record[key]) && (record[key] as unknown[]).every((item) => typeof item === "string")
  return strings("env") && typeof record["user"] === "string" && typeof record["workingDir"] === "string" && strings("entrypoint") && strings("cmd")
}

async function resolveOne(
  spec: ServiceImageSpec,
  refs: RefsRecord,
  now: number,
  client: OciClientOptions,
  dir: string,
): Promise<Resolved> {
  const ref = parseRef(spec.ref)
  const pinned = ref.digest ?? freshDigest(refs, spec.ref, now)
  const onDisk = async (digest: string): Promise<Resolved | undefined> => {
    if (!(await isComplete(dir, digest))) return undefined
    try {
      const config: unknown = JSON.parse(await readFile(imageConfigFile(dir, digest), "utf8"))
      if (isImageConfig(config)) return { spec, digest, layers: undefined, configDescriptor: undefined, config }
    } catch {
      // A corrupt config file is a failed unpack by another name: pull again.
    }
    await clearImage(dir, digest)
    return undefined
  }
  const held = pinned === undefined ? undefined : await onDisk(pinned)
  if (held !== undefined) return held
  const manifest = await fetchImageManifest(client, pinned !== undefined && ref.digest === undefined ? { ...ref, digest: pinned, tag: undefined } : ref)
  return (await onDisk(manifest.digest)) ?? { spec, digest: manifest.digest, layers: manifest.layers, configDescriptor: manifest.config, config: undefined }
}

function named(spec: ServiceImageSpec, error: unknown): Error {
  return new Error(`service ${JSON.stringify(spec.name)} (${spec.ref}): ${error instanceof Error ? error.message : String(error)}`)
}

export async function ensureServiceImages(
  specs: ReadonlyArray<ServiceImageSpec>,
  client: OciClientOptions,
): Promise<ServiceImage[]> {
  const dir = ociDir()
  await mkdir(dir, { recursive: true })
  await mkdir(join(dir, "blobs"), { recursive: true })
  const refs = await readRefs(dir)
  const now = Date.now()

  const manifests = await Promise.all(
    specs.map(async (spec) => {
      try {
        return await resolveOne(spec, refs, now, client, dir)
      } catch (error) {
        throw named(spec, error)
      }
    }),
  )

  // Every blob of every image, at most six downloads at once. Cached copies are re-verified before use.
  const seen = new Set<string>()
  const downloads: Array<{ readonly spec: ServiceImageSpec; readonly descriptor: OciDescriptor }> = []
  for (const resolved of manifests) {
    if (resolved.layers === undefined || resolved.configDescriptor === undefined) continue
    for (const descriptor of [resolved.configDescriptor, ...resolved.layers]) {
      if (seen.has(descriptor.digest)) continue
      seen.add(descriptor.digest)
      downloads.push({ spec: resolved.spec, descriptor })
    }
  }
  await eachLimit(downloads, DOWNLOAD_PARALLEL, async ({ spec, descriptor }) => {
    const file = blobFile(dir, descriptor.digest)
    try {
      if ((await sha256File(file)).toLowerCase() === digestHex(descriptor.digest)) return
    } catch {
      // Missing or unreadable: download below.
    }
    try {
      await downloadBlob(client, parseRef(spec.ref), descriptor, file)
    } catch (error) {
      throw named(spec, error)
    }
  })

  // Unpack each digest once, in layer order. A complete unpack is never touched.
  const unpacked = new Set<string>()
  const images: ServiceImage[] = []
  const updates: Record<string, { readonly digest: string; readonly at: number }> = {}
  for (const resolved of manifests) {
    const { spec, digest } = resolved
    try {
      if (!unpacked.has(digest)) {
        unpacked.add(digest)
        if (!(await isComplete(dir, digest))) {
          if (resolved.layers === undefined || resolved.configDescriptor === undefined) {
            throw new Error("the unpack is incomplete but no manifest was fetched")
          }
          const files = resolved.layers.map((layer) => blobFile(dir, layer.digest))
          await unpackLayers(files, imageRootfs(dir, digest))
          // The config blob is already on disk and verified; parse it rather than fetching it again.
          const unpackedConfig: OciImageConfig =
            resolved.config ?? parseImageConfig(parseRef(spec.ref), await readFile(blobFile(dir, resolved.configDescriptor.digest)))
          await writeFile(imageConfigFile(dir, digest), JSON.stringify(unpackedConfig))
          await markComplete(dir, digest)
        }
      }
      const config: unknown = JSON.parse(await readFile(imageConfigFile(dir, digest), "utf8"))
      if (!isImageConfig(config)) throw new Error("the stored image config is corrupt")
      images.push({ ...spec, digest, rootfs: imageRootfs(dir, digest), config })
      updates[spec.ref] = { digest, at: now }
    } catch (error) {
      if (!(await isComplete(dir, digest))) await clearImage(dir, digest)
      throw named(spec, error)
    }
  }
  // The unpacked files are what a job uses; keeping the layers too would double the disk every later job restores.
  await rm(join(dir, "blobs"), { recursive: true, force: true })
  if (Object.keys(updates).length > 0) {
    await writeRefs(dir, { ...refs, ...updates })
  }
  return images
}
