import { assertArtifactName, artifactObjectKey } from "@cf-ci/blobs"
import type { ExprNode, PlanStep } from "@cf-ci/plan"
import type * as Schema from "effect/Schema"
import { config, type Env } from "./config.ts"
import { sha256 } from "./util.ts"

/** What the control plane records for one upload: the attempt that ran it, and the name it was uploaded under.
 *  Bytes and checksums always come from R2 (head), never from this value: step outputs cross the sandbox wall. */
export interface ArtifactDescriptor {
  readonly attempt: string
  readonly name: string
}

/** Strict shape check on a recorded output. Anything else is not an artifact, and never resolves. */
export const asArtifactDescriptor = (value: unknown): ArtifactDescriptor | undefined => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const attempt = (value as Record<string, unknown>)["attempt"]
  const name = (value as Record<string, unknown>)["name"]
  if (typeof attempt !== "string" || typeof name !== "string") return undefined
  if (attempt.length === 0 || attempt.length > 1024) return undefined
  try {
    assertArtifactName(name)
  } catch {
    return undefined
  }
  return { attempt, name }
}

/** The step a `from` reads: an `Output`, or a field of one. Anything that can build a value of its own is refused. */
export const outputStep = (node: ExprNode): string | undefined =>
  node._tag === "Output" ? node.step : node._tag === "Get" ? outputStep(node.of) : undefined

export interface ArtifactClaim {
  readonly url: string
  readonly sha256: string
  readonly name: string
  readonly bytes: number
}

/**
 * Resolves one ArtifactGet `from` to a download. `from` must read an ArtifactPut step of this pipeline. The value of
 * such a step is only ever written by the control plane (`trustedOutputs`), in this run, in the run it repeats, or in
 * the run whose result it reuses, however long that chain is; so the value itself is proof, and no list of runs is kept.
 * Bytes and checksum come from R2. Anything else is undefined: the step fails instead of fetching.
 */
export const resolveArtifactClaim = async (options: {
  readonly uploads: ReadonlySet<string>
  readonly from: ExprNode
  readonly evaluated: unknown
  readonly head: (object: string) => Promise<{ readonly size: number; readonly sha256: string } | null>
  readonly signUrl: (object: string) => Promise<string>
}): Promise<ArtifactClaim | undefined> => {
  const producer = outputStep(options.from)
  if (producer === undefined || !options.uploads.has(producer)) return undefined
  const descriptor = asArtifactDescriptor(options.evaluated)
  if (descriptor === undefined) return undefined
  const object = artifactObjectKey(await sha256(descriptor.attempt), descriptor.name)
  const found = await options.head(object)
  if (found === null) return undefined
  return { url: await options.signUrl(object), sha256: found.sha256, name: descriptor.name, bytes: found.size }
}

/**
 * What a report may say: the outputs of its own job's Program steps, and for each upload the control plane's own record.
 * The sandbox writes the report, so a step of another job in it is dropped: it could otherwise speak for that job.
 */
export const trustedOutputs = (o: {
  readonly steps: ReadonlyArray<typeof PlanStep.Type>
  readonly attempt: string
  readonly outputs: Readonly<Record<string, Schema.Json>>
  readonly confirmed: ReadonlySet<string>
}): Record<string, Schema.Json> => {
  const out: Record<string, Schema.Json> = {}
  for (const s of o.steps) {
    const reported = s._tag === "Program" ? o.outputs[s.id] : undefined
    if (reported !== undefined) out[s.id] = reported
    if (s._tag === "ArtifactPut" && o.confirmed.has(s.name)) out[s.id] = { attempt: o.attempt, name: s.name }
  }
  return out
}

export interface ArtifactListing {
  readonly job: string
  readonly key: string
  readonly attempt: string
  readonly name: string
  readonly bytes: number
  readonly sha256: string
}

/** Every confirmed artifact of one run. A failed job's count too: its report is what a person came for. */
export const listArtifacts = async (env: Env, runId: string): Promise<ReadonlyArray<ArtifactListing>> => {
  const stub = env.RUN.getByName(runId, { locationHint: config().locationHint })
  if (!(await stub.exists())) return []
  const view = await stub.view()
  const out: Array<ArtifactListing> = []
  for (const job of view.jobs) {
    if (job.attempt === undefined) continue
    const confirmed = await env.ATTEMPT.getByName(job.attempt, { locationHint: config().locationHint }).artifacts()
    for (const artifact of confirmed) {
      out.push({ job: job.job, key: job.key, attempt: job.attempt, name: artifact.name, bytes: artifact.bytes, sha256: artifact.sha256 })
    }
  }
  return out
}

const safeFilename = (name: string): string => {
  const safe = name.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "").slice(0, 100) || "artifact"
  return safe.endsWith(".tar.zst") ? safe : `${safe}.tar.zst`
}

/** One artifact as a download. Streams from R2; 404 when it is not there. */
export const downloadArtifact = async (env: Env, request: Request, attempt: string, name: string): Promise<Response> => {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return Response.json({ error: { tag: "method_not_allowed", message: "expected GET or HEAD" } }, { status: 405 })
  }
  let object: string
  try {
    assertArtifactName(name)
    object = artifactObjectKey(await sha256(attempt), name)
  } catch {
    return Response.json({ error: { tag: "bad_request", message: "invalid artifact" } }, { status: 400 })
  }
  const head = await env.BUCKET.head(object)
  const digest = head?.customMetadata?.["sha256"] ?? ""
  if (head === null || digest === "") {
    return Response.json({ error: { tag: "not_found", message: "no such artifact" } }, { status: 404 })
  }
  const headers: Record<string, string> = {
    "content-type": "application/zstd",
    "content-length": String(head.size),
    "content-disposition": `attachment; filename="${safeFilename(name)}"`,
    etag: `"${digest}"`,
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
  }
  if (request.method === "HEAD") return new Response(null, { status: 200, headers })
  const body = await env.BUCKET.get(object)
  if (body === null) return Response.json({ error: { tag: "not_found", message: "no such artifact" } }, { status: 404 })
  return new Response(body.body as unknown as BodyInit, { status: 200, headers })
}
