import { randomBytes } from "node:crypto"
import { existsSync } from "node:fs"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { join } from "node:path"
import type { Json } from "effect/Schema"
import type { BundleDigest, PlanDigest } from "@cf-ci/plan"
import { downloadVerified, DigestMismatch, digestFile } from "./archive.ts"
import type { Redactor } from "./redact.ts"
import { runChild } from "./spawn-child.ts"

/** A Program step's outcome, every string redacted. `value` is JSON: the child's own bytes, parsed. */
export type ProgramOutcome =
  | { readonly ok: true; readonly value: Json }
  | { readonly ok: false; readonly tag: string; readonly message: string; readonly data?: Json }

/** Verdicts a bundle can reach before any step runs. */
export type BundleFile =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly tag: "PlanDrift" | "BundleUnavailable"; readonly message: string }

export interface BundleSource {
  /** `CF_CI_BUNDLE`: an operator-supplied file. Still verified against the claim's digest. */
  readonly local: string | undefined
  readonly digest: BundleDigest
  readonly url: string
  readonly lease: string
  readonly spoolDir: string
}

/**
 * Returns the bundle the claim planned, verified. Downloaded once per job, on the first Program step. A file whose
 * digest is not the planned one is PlanDrift: it is not the bundle that was evaluated.
 */
export function bundleLoader(source: BundleSource): () => Promise<BundleFile> {
  let pending: Promise<BundleFile> | undefined
  const load = async (): Promise<BundleFile> => {
    if (source.local !== undefined) {
      if (!existsSync(source.local)) return { ok: false, tag: "BundleUnavailable", message: "CF_CI_BUNDLE does not exist" }
      const { sha256 } = await digestFile(source.local)
      return sha256 === source.digest
        ? { ok: true, path: source.local }
        : { ok: false, tag: "PlanDrift", message: `the bundle is ${sha256}, but the plan was evaluated from ${source.digest}` }
    }
    const dest = join(source.spoolDir, `bundle-${source.digest}.mjs`)
    try {
      await downloadVerified(`${source.url}/bundle/${source.digest}`, dest, source.digest, { authorization: `Bearer ${source.lease}` })
      return { ok: true, path: dest }
    } catch (error) {
      if (error instanceof DigestMismatch) return { ok: false, tag: "PlanDrift", message: "the downloaded bundle is not the one the plan was evaluated from" }
      return { ok: false, tag: "BundleUnavailable", message: error instanceof Error ? error.message : String(error) }
    }
  }
  return () => (pending ??= load())
}

export interface ProgramContext {
  readonly commitMillis: number
  readonly seed: string
  readonly repository: string
  readonly sha: string
  readonly attempt: number
  readonly deploymentId: number | null
}

export interface ProgramCall {
  readonly step: string
  readonly input: Readonly<Record<string, Json>>
  /** The checkout: the child's working directory. The bundle carries its `reads`, so nothing is read from here. */
  readonly root: string
  /** The step environment: the allowlist and the claim's env. Never the claim or lease token. */
  readonly env: Readonly<Record<string, string>>
  readonly context: ProgramContext
  /** Every secret the claim carries, by name. A step reads one through `JobContext.secret`. */
  readonly secrets: Readonly<Record<string, string>>
  readonly oidc?: { readonly url: string; readonly lease: string } | undefined
  readonly planDigest: PlanDigest
  readonly bundleDigest: BundleDigest
  readonly bundle: () => Promise<BundleFile>
  readonly redactor: Redactor
  readonly timeoutMillis: number
  readonly signal: AbortSignal
  /** Annotation and Summary events, in order. Already redacted. */
  readonly onEvent: (event: ProgramEvent) => Promise<void>
  readonly logs: { readonly stdout: (chunk: Buffer) => Promise<void>; readonly stderr: (chunk: Buffer) => Promise<void>; readonly finish: () => Promise<void> }
}

export type ProgramEvent =
  | { readonly _tag: "Annotation"; readonly level: string; readonly file: string; readonly line: number; readonly message: string }
  | { readonly _tag: "Summary"; readonly markdown: string }

export interface OidcBridge {
  readonly url: string
  readonly token: string
  readonly close: () => Promise<void>
}

/**
 * Starts an ephemeral loopback HTTP bridge for OIDC token requests so the child step process never
 * receives the attempt's `leaseToken`. It accepts `POST /oidc` with `Bearer <stepSecret>` and
 * `{ audience }`, and forwards `POST <upstreamUrl>` with `Bearer <lease>` and `{ aud: audience }`.
 */
export async function startOidcBridge(upstreamUrl: string, lease: string): Promise<OidcBridge> {
  const token = randomBytes(24).toString("hex")
  const server = createServer((req, res) => {
    void handleOidcRequest(req, res, upstreamUrl, lease, token).catch((error: unknown) => {
      if (!res.headersSent) {
        res.statusCode = 502
        res.setHeader("content-type", "application/json")
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      } else {
        res.end()
      }
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject)
      resolve()
    })
  })
  const address = server.address()
  const port = typeof address === "object" && address !== null ? address.port : 0
  return {
    url: `http://127.0.0.1:${port}/oidc`,
    token,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

async function handleOidcRequest(
  req: IncomingMessage,
  res: ServerResponse,
  upstreamUrl: string,
  lease: string,
  stepSecret: string,
): Promise<void> {
  if (req.method !== "POST" || (req.url ?? "/") !== "/oidc") {
    res.statusCode = 404
    res.end()
    return
  }
  if (req.headers["authorization"] !== `Bearer ${stepSecret}`) {
    res.statusCode = 401
    res.end()
    return
  }
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  let audience: string
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { readonly audience?: unknown }
    if (typeof parsed.audience !== "string" || parsed.audience === "") {
      res.statusCode = 400
      res.end("missing audience")
      return
    }
    audience = parsed.audience
  } catch {
    res.statusCode = 400
    res.end("invalid JSON")
    return
  }
  const upstream = await fetch(upstreamUrl, {
    method: "POST",
    headers: {
      authorization: `Bearer ${lease}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ aud: audience }),
  })
  const text = await upstream.text()
  res.statusCode = upstream.status
  const contentType = upstream.headers.get("content-type")
  if (contentType !== null) res.setHeader("content-type", contentType)
  res.end(text)
}

/**
 * Runs one Program step in a child process: `runner --child`, with the bundle, the planned digests, the frozen services and
 * the step's input. The child re-evaluates the bundle under those services, with the `reads` contents the bundle embeds, and
 * refuses to run a step whose plan digest differs from the claim's (PlanDrift). Every string that leaves this function
 * passes through the redactor.
 */
export async function runProgram(call: ProgramCall): Promise<ProgramOutcome> {
  const bundle = await call.bundle()
  if (!bundle.ok) return { ok: false, tag: bundle.tag, message: call.redactor.text(bundle.message) }

  const bridge = call.oidc === undefined ? undefined : await startOidcBridge(call.oidc.url, call.oidc.lease)
  try {
    const request = JSON.stringify({
      op: "program",
      bundle: bundle.path,
      bundleDigest: call.bundleDigest,
      planDigest: call.planDigest,
      commitMillis: call.context.commitMillis,
      seed: call.context.seed,
      step: call.step,
      input: call.input,
      secrets: call.secrets,
      ...(bridge === undefined ? {} : { oidc: { url: bridge.url, token: bridge.token } }),
      context: {
        repository: call.context.repository,
        sha: call.context.sha,
        attempt: call.context.attempt,
        deploymentId: call.context.deploymentId,
      },
    })

    let result: ProgramOutcome | undefined
    const outcome = await runChild({
      stdin: request,
      env: call.env,
      cwd: call.root,
      timeoutMillis: call.timeoutMillis,
      signal: call.signal,
      outputLimitBytes: Number.POSITIVE_INFINITY,
      onStdout: call.logs.stdout,
      onStderr: call.logs.stderr,
      onLine: async (line) => {
        const event = parseLine(line)
        if (event === undefined) return
        if (event["_tag"] === "Result") {
          result = toResult(event, call.redactor) ?? result
        } else if (event["_tag"] === "Annotation" && typeof event["message"] === "string") {
          await call.onEvent({
            _tag: "Annotation",
            level: String(event["level"]),
            file: String(event["file"]),
            line: Number(event["line"]),
            message: call.redactor.text(event["message"]),
          })
        } else if (event["_tag"] === "Summary" && typeof event["markdown"] === "string") {
          await call.onEvent({ _tag: "Summary", markdown: call.redactor.text(event["markdown"]) })
        }
      },
    })
    await call.logs.finish()

    if (result !== undefined) return result
    if (call.signal.aborted || outcome.cancelled) return { ok: false, tag: "Interrupted", message: "the step was cancelled" }
    if (outcome.timedOut) return { ok: false, tag: "Timeout", message: "the step exceeded its time limit" }
    if (outcome.spawnError !== undefined) return { ok: false, tag: "ProgramCrashed", message: call.redactor.text(outcome.spawnError) }
    const how = outcome.code === null ? `signal ${outcome.signal ?? "unknown"}` : `exit ${outcome.code}`
    return { ok: false, tag: "ProgramCrashed", message: `the program process ended without a result (${how})` }
  } finally {
    await bridge?.close()
  }
}

type ChildLine = Readonly<Record<string, unknown>> & { readonly _tag: string }

function parseLine(line: string): ChildLine | undefined {
  try {
    const parsed = JSON.parse(line) as unknown
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || !("_tag" in parsed)) return undefined
    return parsed as ChildLine
  } catch {
    return undefined
  }
}

/** The child's Result line as a step outcome. Every string is redacted; a value or data field leaf by leaf. */
function toResult(line: ChildLine, redactor: Redactor): ProgramOutcome | undefined {
  if (line["ok"] === true) return { ok: true, value: redactJson(line["value"], redactor) }
  if (line["ok"] !== false || typeof line["tag"] !== "string" || typeof line["message"] !== "string") return undefined
  const message = redactor.text(line["message"])
  return line["data"] === undefined
    ? { ok: false, tag: line["tag"], message }
    : { ok: false, tag: line["tag"], message, data: redactJson(line["data"], redactor) }
}

/** Redacts every string leaf of a JSON value. The shape is kept, so a consumer sees the same structure. */
function redactJson(value: unknown, redactor: Redactor): Json {
  if (typeof value === "string") return redactor.text(value)
  if (Array.isArray(value)) return value.map((item) => redactJson(item, redactor))
  if (typeof value === "object" && value !== null) {
    const out: Record<string, Json> = {}
    for (const [key, item] of Object.entries(value)) out[key] = redactJson(item, redactor)
    return out
  }
  return value === undefined ? null : (value as Json)
}
