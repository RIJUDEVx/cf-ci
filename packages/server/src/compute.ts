import type { Evaluated, ExprNode, JobReport, PlanJob } from "@cf-ci/plan"
import type * as Schema from "effect/Schema"
import { FROZEN_MILLIS, FROZEN_SEED } from "./frozen.ts"

/**
 * A `Job.compute` runs in a Cloudflare Dynamic Worker: the pipeline bundle the evaluation already stored in R2,
 * imported by a generated module that looks the job's program up by step id. No machine, no R2 for the job, and
 * no way out: `globalOutbound: null` and an empty `env` are the whole trust boundary. The plan says "isolate";
 * decode refuses one with caches, secrets, services, a checkout, a workspace or a base, so there is nothing here
 * to grant or withhold.
 */

/** CPU milliseconds the Worker may spend; waiting is capped separately by the job `timeout`. */
export const COMPUTE_CPU_MILLIS = 1_000
/** A compute decides; it does not move data. Anything larger is a mistake, reported as one. */
export const COMPUTE_OUTPUT_LIMIT_BYTES = 64 * 1024
/** Same runtime as the control plane, so the bundle sees the API it was built against. */
export const COMPUTE_COMPATIBILITY_DATE = "2026-11-01"

/** The subset of the Worker Loader binding this file needs: enough to fake in a test, exact at deploy. */
export interface ComputeLoader {
  get(
    name: string,
    getCode: () => WorkerLoaderWorkerCode,
  ): { getEntrypoint(): { fetch(request: Request): Promise<Response> } }
}

export type ComputeStep = Extract<typeof import("@cf-ci/plan").PlanStep.Type, { readonly _tag: "Program" }>

export interface ComputeDeps {
  readonly loader: ComputeLoader
  /** The pipeline bundle, as stored under the plan's digest. */
  readonly bundle: Uint8Array
  readonly attempt: string
  readonly attemptNumber: number
  readonly repository: string
  readonly sha: string
  readonly job: PlanJob
  readonly step: ComputeStep
  readonly planDigest: string
  readonly bundleDigest: string
  readonly evaluate: (node: ExprNode) => Evaluated
  /** The point of no return. False means this attempt is no longer wanted; nothing runs. */
  readonly claim: (leaseUntil: number) => Promise<boolean>
  readonly report: (report: JobReport) => Promise<void>
  /** Default: the job's timeout, less a second so the failure lands before the reducer's deadline. */
  readonly timeoutMillis?: number
}

/** The generated entry. `cfCiHost.compute` re-reads the bundle's plan and runs one compute program. */
const COMPUTE_MAIN = `
import { cfCiHost } from "./bundle.js"
export default {
  async fetch(request) {
    const began = Date.now()
    let result
    try {
      // A bundle evaluated before Job.compute existed has no such method: say so instead of a TypeError.
      if (typeof cfCiHost.compute !== "function") throw new Error("this bundle predates Job.compute: evaluate the pipeline again")
      result = await cfCiHost.compute(await request.json())
    } catch (error) {
      result = { ok: false, tag: "ComputeError", message: String(error && error.message !== undefined ? error.message : error) }
    }
    return Response.json({ ...result, ranMillis: Date.now() - began })
  },
}
`

/** What the dynamic Worker is asked to run. Inputs only: no secrets, no bindings, no element. */
export const computeRequest = (deps: ComputeDeps, input: Readonly<Record<string, Schema.Json>>): Record<string, unknown> => ({
  bundleDigest: deps.bundleDigest,
  planDigest: deps.planDigest,
  // Frozen, like every other place the bundle is evaluated, so two runs of one job see the same clock.
  commitMillis: FROZEN_MILLIS,
  seed: FROZEN_SEED,
  step: deps.step.id,
  input,
  context: { repository: deps.repository, sha: deps.sha, attempt: deps.attemptNumber, deploymentId: null },
})

/**
 * Everything the load needs, in one place so a test can assert the sandbox: an empty `env` (no bindings, no
 * secrets) and `globalOutbound: null` (no network). The bundle is a module, not data the worker may write.
 */
export const loadOptions = (deps: ComputeDeps, input: Readonly<Record<string, Schema.Json>>): WorkerLoaderWorkerCode => ({
  compatibilityDate: COMPUTE_COMPATIBILITY_DATE,
  compatibilityFlags: ["nodejs_compat"],
  mainModule: "compute.js",
  modules: {
    "compute.js": COMPUTE_MAIN,
    "bundle.js": new TextDecoder().decode(deps.bundle),
  },
  env: {},
  globalOutbound: null,
  limits: { cpuMs: COMPUTE_CPU_MILLIS },
})

interface Reply {
  readonly ranMillis?: number
  readonly ok?: boolean
  readonly value?: Schema.Json
  readonly tag?: string
  readonly message?: string
}

const replyOf = (body: string): Reply => {
  try {
    const parsed: unknown = JSON.parse(body)
    return typeof parsed === "object" && parsed !== null ? (parsed as Reply) : {}
  } catch {
    return {}
  }
}

const bytesOf = (value: Schema.Json): number => new TextEncoder().encode(JSON.stringify(value)).byteLength

/** One attempt runs once: a second launch of the same attempt waits for the first instead of running it again. */
const running = new Map<string, Promise<void>>()

/** Run one compute job: claim, run the bundle in a Dynamic Worker, report. A throw, a bad value or a timeout is a failure. */
export const runCompute = (deps: ComputeDeps): Promise<void> => {
  const already = running.get(deps.attempt)
  if (already !== undefined) return already
  const once = computeOnce(deps).finally(() => running.delete(deps.attempt))
  running.set(deps.attempt, once)
  return once
}

const computeOnce = async (deps: ComputeDeps): Promise<void> => {
  const limit = Math.max(1, deps.timeoutMillis ?? deps.job.timeoutMillis - 1_000)
  if (!(await deps.claim(Date.now() + Math.max(1, deps.job.timeoutMillis)))) return
  const input: Record<string, Schema.Json> = {}
  let missing: string | undefined
  for (const [key, node] of Object.entries(deps.step.input)) {
    const value = deps.evaluate(node)
    if (value._tag === "Value") input[key] = value.value
    else missing ??= key
  }
  if (missing !== undefined) return deps.report(failed(deps, `input "${missing}" is not ready`, "InputAbsent"))
  const sent = Date.now()
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), limit)
  })
  try {
    const reply = await Promise.race([send(deps, input), late])
    if (reply === "late") {
      console.log(`compute ${deps.job.id}: timed out after ${Date.now() - sent} ms`)
      return deps.report({ ...failed(deps, `compute ${deps.job.id} did not finish in ${limit} ms`, "Timeout"), status: "timed-out" })
    }
    const ran = typeof reply.ranMillis === "number" ? reply.ranMillis : 0
    // Everything before the program runs: loading the isolate and its modules. Plan re-reading is inside `ran`.
    const started = Math.max(0, Date.now() - sent - ran)
    console.log(`compute ${deps.job.id}: started in ${started} ms, ran in ${ran} ms`)
    if (reply.ok !== true) {
      console.error(`compute ${deps.job.id}: ${typeof reply.message === "string" ? reply.message : "failed"}`)
      return deps.report(failed(deps, typeof reply.message === "string" ? reply.message : "the compute program failed", typeof reply.tag === "string" ? reply.tag : "ComputeError"))
    }
    const value = reply.value ?? null
    if (bytesOf(value) > COMPUTE_OUTPUT_LIMIT_BYTES) {
      return deps.report(failed(deps, `compute ${deps.job.id} returned more than ${COMPUTE_OUTPUT_LIMIT_BYTES} bytes of JSON`, "OutputTooLarge"))
    }
    await deps.report({ status: "success", outputs: { [deps.step.id]: value } })
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error)
    console.error(`compute ${deps.job.id}: failed to start: ${text}`)
    await deps.report(failed(deps, text, "ComputeError"))
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

const send = async (deps: ComputeDeps, input: Readonly<Record<string, Schema.Json>>): Promise<Reply> => {
  const stub = deps.loader.get(deps.attempt, () => loadOptions(deps, input))
  const response = await stub.getEntrypoint().fetch(
    new Request("https://compute.invalid/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(computeRequest(deps, input)),
    }),
  )
  const body = await response.text()
  if (!response.ok) return { ok: false, tag: "ComputeError", message: `the compute worker answered HTTP ${response.status}: ${body.slice(0, 500)}` }
  return replyOf(body)
}

const failed = (deps: ComputeDeps, message: string, tag: string): JobReport => ({
  status: "failure",
  outputs: {},
  failure: { step: deps.step.id, tag, message: message.slice(0, 4_000) },
})
