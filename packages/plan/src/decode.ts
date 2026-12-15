import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { Plan, PlanInvalid } from "./plan.ts"
import type { PlanJob, PlanStep } from "./plan.ts"
import type { ExprNode } from "./expr.ts"
import type { PlanDigest } from "./ids.ts"

/**
 * The only door for untrusted bytes. Size cap, UTF-8, JSON, raw depth/node
 * caps (iterative, before schema decoding so hostile nesting cannot overflow
 * the stack), schema decode, then semantic validation: unique ids, acyclic
 * graph, every reference resolves, Output/from producers are ancestors,
 * recomputed `needs` covered by the transitive needs closure (a plan that
 * under-declares is rejected; extra ordering edges are legal), Element only
 * inside matrix jobs, matrix bounds, no reuse/base on Once, per-expression
 * node-count and depth caps, no duplicate output names.
 *
 * On success the digest is the sha256 of the canonical JSON (sorted keys) of
 * the validated plan.
 */

export const MAX_PLAN_BYTES = 4 * 1024 * 1024
const MAX_RAW_DEPTH = 256
const MAX_RAW_NODES = 1_000_000
const MAX_EXPR_NODES = 4096
const MAX_EXPR_DEPTH = 128
const MIN_MATRIX_MAX = 1
const MAX_MATRIX_MAX = 256

const EVENT_FIELDS: ReadonlySet<string> = new Set([
  "kind",
  "sha",
  "baseSha",
  "ref",
  "actor",
  // Synthetic field provided by the reducer when evaluating a job `when`:
  // true when any dependency finished unsuccessfully. Absent as `failed`
  // means "not failed", evaluated through the generic Event path.
  "failed",
  "pullRequest.number",
  "pullRequest.title",
  "pullRequest.draft",
  "pullRequest.labels",
  "deployment.id",
  "deployment.environment",
])

type Problem = { readonly file: string; readonly line: number; readonly message: string }

/**
 * Canonical JSON: object keys sorted recursively, no whitespace. Implemented
 * iteratively so arbitrarily nested input cannot overflow the stack.
 */
export const canonicalJson = (value: unknown): string => {
  const parts: Array<string> = []
  type Frame =
    | { readonly _tag: "Array"; readonly items: ReadonlyArray<unknown>; index: number }
    | { readonly _tag: "Object"; readonly keys: ReadonlyArray<string>; readonly obj: Record<string, unknown>; index: number }
  const frames: Array<Frame> = []
  const pushValue = (v: unknown): void => {
    if (v === null) {
      parts.push("null")
      return
    }
    switch (typeof v) {
      case "string": {
        parts.push(JSON.stringify(v))
        return
      }
      case "number": {
        if (!Number.isFinite(v)) throw new Error("canonicalJson: non-finite number")
        parts.push(JSON.stringify(v))
        return
      }
      case "boolean": {
        parts.push(v ? "true" : "false")
        return
      }
      case "object": {
        if (Array.isArray(v)) {
          if (v.length === 0) {
            parts.push("[]")
            return
          }
          parts.push("[")
          frames.push({ _tag: "Array", items: v, index: 0 })
          return
        }
        const record = v as Record<string, unknown>
        const keys = Object.keys(record).filter((k) => record[k] !== undefined).sort()
        if (keys.length === 0) {
          parts.push("{}")
          return
        }
        parts.push("{")
        frames.push({ _tag: "Object", keys, obj: record, index: 0 })
        return
      }
      default:
        throw new Error(`canonicalJson: unsupported value of type ${typeof v}`)
    }
  }
  pushValue(value)
  while (frames.length > 0) {
    const top = frames[frames.length - 1] as { _tag: "Array" | "Object"; index: number } & Frame
    if (top._tag === "Array") {
      if (top.index >= top.items.length) {
        parts.push("]")
        frames.pop()
        continue
      }
      if (top.index > 0) parts.push(",")
      const item = top.items[top.index] as unknown
      top.index += 1
      pushValue(item)
    } else {
      if (top.index >= top.keys.length) {
        parts.push("}")
        frames.pop()
        continue
      }
      if (top.index > 0) parts.push(",")
      const key = top.keys[top.index] as string
      top.index += 1
      parts.push(JSON.stringify(key))
      parts.push(":")
      pushValue(top.obj[key])
    }
  }
  return parts.join("")
}

/** sha256 of bytes as lowercase hex. Uses Web Crypto so it runs in Workers and Node. */
export const sha256Hex = async (bytes: Uint8Array): Promise<string> => {
  const copy = Uint8Array.from(bytes)
  const digest = await crypto.subtle.digest("SHA-256", copy)
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("")
}

const failWith = (problems: ReadonlyArray<Problem>): Effect.Effect<never, PlanInvalid> =>
  Effect.fail(new PlanInvalid({ problems: [...problems] }))

interface ExprScan {
  readonly nodes: number
  readonly depth: number
  readonly outputs: Array<string>
  readonly statuses: Array<string>
  readonly inputs: Array<string>
  readonly events: Array<string>
  readonly hasElement: boolean
}

const scanExpr = (root: ExprNode): ExprScan => {
  let nodes = 0
  let maxDepth = 0
  const outputs: Array<string> = []
  const statuses: Array<string> = []
  const inputs: Array<string> = []
  const events: Array<string> = []
  let hasElement = false
  const stack: Array<{ readonly node: ExprNode; readonly depth: number }> = [{ node: root, depth: 1 }]
  while (stack.length > 0) {
    const item = stack.pop()
    if (item === undefined) break
    const { node, depth } = item
    nodes += 1
    if (depth > maxDepth) maxDepth = depth
    switch (node._tag) {
      case "Literal":
        break
      case "Output":
        outputs.push(node.step)
        break
      case "Status":
        statuses.push(node.job)
        break
      case "Event":
        events.push(node.field)
        break
      case "Input":
        inputs.push(node.name)
        break
      case "Element":
        hasElement = true
        break
      case "FilesHash":
      case "FilesList":
      case "FilesChanged":
        break
      case "Get":
        stack.push({ node: node.of, depth: depth + 1 })
        break
      case "Split":
        stack.push({ node: node.files, depth: depth + 1 })
        break
      case "Op":
        for (const arg of node.args) stack.push({ node: arg, depth: depth + 1 })
        break
    }
  }
  return { nodes, depth: maxDepth, outputs, statuses, inputs, events, hasElement }
}

type PlanStepType = typeof PlanStep.Type

const stepExprs = (step: PlanStepType): Array<ExprNode> => {
  const exprs: Array<ExprNode> = [step.when]
  switch (step._tag) {
    case "Exec":
      exprs.push(...step.argv)
      break
    case "Shell":
      exprs.push(...step.args)
      break
    case "Program":
      exprs.push(...Object.values(step.input))
      break
    case "ArtifactPut":
      exprs.push(step.path)
      break
    case "ArtifactGet":
      exprs.push(step.from)
      break
    case "Summary":
      exprs.push(step.markdown)
      break
  }
  return exprs
}

type PlanJobType = typeof PlanJob.Type

const jobExprs = (job: PlanJobType): Array<ExprNode> => {
  const exprs: Array<ExprNode> = [job.when]
  if (job.matrix !== undefined) {
    exprs.push(job.matrix.over, job.matrix.key)
  }
  if (job.checkout._tag === "Commit" && job.checkout.ref !== undefined) exprs.push(job.checkout.ref)
  if (job.effect._tag === "Once") {
    exprs.push(job.effect.lock)
    if (job.effect.url !== undefined) exprs.push(job.effect.url)
  }
  for (const cache of job.caches) exprs.push(cache.key)
  for (const key of Object.keys(job.env)) {
    const e = job.env[key]
    if (e !== undefined) exprs.push(e)
  }
  if (job.reuse !== undefined) exprs.push(job.reuse.key)
  if (job.base !== undefined) {
    exprs.push(job.base.key)
    for (const step of job.base.steps) exprs.push(...stepExprs(step))
  }
  for (const step of job.steps) exprs.push(...stepExprs(step))
  return exprs
}

/** Iterative raw-JSON guard: depth and total node count. Returns a message or undefined. */
const checkRaw = (value: unknown): string | undefined => {
  let count = 0
  let maxDepth = 0
  const stack: Array<{ readonly value: unknown; readonly depth: number }> = [{ value, depth: 0 }]
  while (stack.length > 0) {
    const item = stack.pop()
    if (item === undefined) break
    count += 1
    if (count > MAX_RAW_NODES) return `plan has more than ${MAX_RAW_NODES} JSON nodes`
    if (item.depth > maxDepth) maxDepth = item.depth
    if (maxDepth > MAX_RAW_DEPTH) return `plan nests deeper than ${MAX_RAW_DEPTH}`
    const v = item.value
    if (Array.isArray(v)) {
      for (const entry of v) stack.push({ value: entry, depth: item.depth + 1 })
    } else if (typeof v === "object" && v !== null) {
      for (const key of Object.keys(v)) {
        stack.push({ value: (v as Record<string, unknown>)[key], depth: item.depth + 1 })
      }
    }
  }
  return undefined
}

const jobOfStep = (stepId: string): string => stepId.split("/").slice(0, -1).join("/")

/**
 * A parallel group runs as one unit, so its steps must be consecutive: a
 * group number seen again after another step (or after an ungrouped step) is rejected.
 */
const checkStepGroups = (
  steps: ReadonlyArray<PlanStepType>,
  job: PlanJobType,
  at: (file: string, line: number, message: string) => void,
): void => {
  const finished = new Set<number>()
  let current: number | undefined
  for (const step of steps) {
    const group = step.group
    if (group === undefined) {
      if (current !== undefined) {
        finished.add(current)
        current = undefined
      }
      continue
    }
    if (group === current) continue
    if (finished.has(group)) {
      at(job.source.file, job.source.line, `job "${job.id}" has non-consecutive parallel group ${group}`)
    } else if (current !== undefined) {
      finished.add(current)
    }
    current = group
  }
}

export const decodePlan = (bytes: Uint8Array): Effect.Effect<{ readonly plan: Plan; readonly digest: PlanDigest }, PlanInvalid> =>
  Effect.gen(function* () {
    if (bytes.byteLength > MAX_PLAN_BYTES) {
      return yield* failWith([{
        file: "plan",
        line: 0,
        message: `plan is ${bytes.byteLength} bytes, larger than the 4 MiB cap`,
      }])
    }
    let text: string
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes)
    } catch {
      return yield* failWith([{ file: "plan", line: 0, message: "plan is not valid UTF-8" }])
    }
    let raw: unknown
    try {
      raw = JSON.parse(text) as unknown
    } catch {
      return yield* failWith([{ file: "plan", line: 0, message: "plan is not valid JSON" }])
    }
    const rawProblem = checkRaw(raw)
    if (rawProblem !== undefined) {
      return yield* failWith([{ file: "plan", line: 0, message: rawProblem }])
    }
    const plan = yield* Schema.decodeUnknownEffect(Plan)(raw).pipe(
      Effect.mapError((issue) => new PlanInvalid({ problems: [{ file: "plan", line: 0, message: `schema: ${String(issue).slice(0, 500)}` }] })),
    )

    const problems: Array<Problem> = []
    const at = (file: string, line: number, message: string): void => {
      problems.push({ file, line, message: message.slice(0, 500) })
    }

    if (plan.bundle.length === 0) at("plan", 0, "bundle digest is empty")

    const pipelinesByName = new Map<string, typeof plan.pipelines[number]>()
    for (const pipeline of plan.pipelines) {
      if (pipeline.name.length === 0) {
        at("plan", 0, "pipeline name is empty")
        continue
      }
      if (pipelinesByName.has(pipeline.name)) {
        at("plan", 0, `duplicate pipeline name "${pipeline.name}"`)
        continue
      }
      pipelinesByName.set(pipeline.name, pipeline)
    }

    interface JobInfo {
      readonly pipeline: string
      readonly job: PlanJobType
    }
    interface StepInfo {
      readonly pipeline: string
      readonly job: string
      readonly inBase: boolean
    }
    const jobsById = new Map<string, JobInfo>()
    const stepsById = new Map<string, StepInfo>()

    for (const pipeline of plan.pipelines) {
      for (const job of pipeline.jobs) {
        const file = job.source.file
        const line = job.source.line
        const prefix = `${pipeline.name}/`
        const local = job.id.startsWith(prefix) ? job.id.slice(prefix.length) : undefined
        if (local === undefined || local.length === 0 || local.includes("/")) {
          at(file, line, `job id "${job.id}" must be "<pipeline>/<name>" without "/" in <name>`)
        }
        if (jobsById.has(job.id)) {
          at(file, line, `duplicate job id "${job.id}"`)
        } else {
          jobsById.set(job.id, { pipeline: pipeline.name, job })
        }
        const registerStep = (step: PlanStepType, inBase: boolean): void => {
          const stepPrefix = `${job.id}/`
          const stepLocal = step.id.startsWith(stepPrefix) ? step.id.slice(stepPrefix.length) : undefined
          if (stepLocal === undefined || stepLocal.length === 0 || stepLocal.includes("/")) {
            at(file, line, `step id "${step.id}" must be "<job>/<name>" without "/" in <name>`)
          }
          if (stepsById.has(step.id)) {
            at(file, line, `duplicate step id "${step.id}"`)
          } else {
            stepsById.set(step.id, { pipeline: pipeline.name, job: job.id, inBase })
          }
        }
        for (const step of job.steps) registerStep(step, false)
        if (job.base !== undefined) {
          for (const step of job.base.steps) registerStep(step, true)
        }
      }
    }

    const needsOf = new Map<string, ReadonlyArray<string>>()
    for (const [id, info] of jobsById) needsOf.set(id, [...info.job.needs])

    const ancestorsOf = (jobId: string): Set<string> => {
      const seen = new Set<string>()
      const stack = [...(needsOf.get(jobId) ?? [])]
      while (stack.length > 0) {
        const next = stack.pop() as string
        if (seen.has(next)) continue
        seen.add(next)
        if (!jobsById.has(next)) continue
        stack.push(...(needsOf.get(next) ?? []))
      }
      return seen
    }

    // Acyclicity per pipeline (iterative DFS with colors).
    for (const pipeline of plan.pipelines) {
      const color = new Map<string, number>()
      for (const job of pipeline.jobs) {
        if (!jobsById.has(job.id)) continue
        if ((color.get(job.id) ?? 0) !== 0) continue
        const path: Array<string> = [job.id]
        const stack: Array<{ id: string; index: number }> = [{ id: job.id, index: 0 }]
        color.set(job.id, 1)
        while (stack.length > 0) {
          const top = stack[stack.length - 1] as { id: string; index: number }
          const deps = needsOf.get(top.id) ?? []
          if (top.index >= deps.length) {
            color.set(top.id, 2)
            stack.pop()
            path.pop()
            continue
          }
          top.index += 1
          const dep = deps[top.index - 1] as string
          if (!jobsById.has(dep)) continue
          const depPipeline = (jobsById.get(dep) as JobInfo).pipeline
          if (depPipeline !== pipeline.name) continue
          if ((color.get(dep) ?? 0) === 1) {
            const cycle = [...path.slice(path.indexOf(dep)), dep].join(" -> ")
            const info = jobsById.get(top.id) as JobInfo
            at(info.job.source.file, info.job.source.line, `needs cycle: ${cycle}`)
            continue
          }
          if ((color.get(dep) ?? 0) === 0) {
            color.set(dep, 1)
            path.push(dep)
            stack.push({ id: dep, index: 0 })
          }
        }
      }
    }

    for (const pipeline of plan.pipelines) {
      if (pipeline.statusContext !== undefined && pipeline.statusContext.trim() === "") {
        at("plan", 0, `pipeline "${pipeline.name}" has an empty statusContext`)
      }
      // Pipeline-level concurrency expression: no job context, so no Output/Status/Element.
      if (pipeline.concurrency !== undefined) {
        const scan = scanExpr(pipeline.concurrency.group)
        if (scan.outputs.length > 0 || scan.statuses.length > 0 || scan.hasElement) {
          at("plan", 0, `pipeline "${pipeline.name}" concurrency group must only use event, inputs and files`)
        }
        if (scan.nodes > MAX_EXPR_NODES || scan.depth > MAX_EXPR_DEPTH) {
          at("plan", 0, `pipeline "${pipeline.name}" concurrency group exceeds expression limits`)
        }
        for (const name of scan.inputs) {
          if (!pipelineInputNames(pipeline.inputs).has(name)) {
            at("plan", 0, `pipeline "${pipeline.name}" concurrency group references unknown input "${name}"`)
          }
        }
        for (const field of scan.events) {
          if (!EVENT_FIELDS.has(field)) {
            at("plan", 0, `pipeline "${pipeline.name}" concurrency group references unknown event field "${field}"`)
          }
        }
      }

      for (const trigger of pipeline.on) {
        switch (trigger._tag) {
          case "Schedule":
            if (trigger.cron.length === 0) at("plan", 0, `pipeline "${pipeline.name}" has a schedule trigger with an empty cron`)
            if (trigger.timeZone.length === 0) at("plan", 0, `pipeline "${pipeline.name}" has a schedule trigger with an empty timeZone`)
            break
          case "Deployment":
            if (trigger.environments.length === 0) {
              at("plan", 0, `pipeline "${pipeline.name}" has a deployment trigger with no environments`)
            }
            break
          case "Webhook":
            if (trigger.name.length === 0) at("plan", 0, `pipeline "${pipeline.name}" has a webhook trigger with an empty name`)
            break
          case "Pipeline":
            if (trigger.name.length === 0) at("plan", 0, `pipeline "${pipeline.name}" has a pipeline trigger with an empty name`)
            break
          case "MergeGroup":
            break
          default:
            break
        }
      }

      const inputNames = pipelineInputNames(pipeline.inputs)
      const statusContexts = new Set<string>()

      for (const job of pipeline.jobs) {
        if (!jobsById.has(job.id)) continue
        const file = job.source.file
        const line = job.source.line
        const ancestors = ancestorsOf(job.id)

        if (job.steps.length === 0) at(file, line, `job "${job.id}" has no steps`)
        if (job.commitStatus !== undefined) {
          const context = job.commitStatus.context
          if (context.trim() === "") at(file, line, `job "${job.id}" has an empty commitStatus context`)
          else if (context === pipeline.statusContext) at(file, line, `job "${job.id}" commitStatus context "${context}" collides with the pipeline statusContext`)
          else if (statusContexts.has(context)) at(file, line, `job "${job.id}" has duplicate commitStatus context "${context}"`)
          else statusContexts.add(context)
        }
        if (job.timeoutMillis < 1) at(file, line, `job "${job.id}" has timeoutMillis ${job.timeoutMillis}, must be >= 1`)
        if (job.holdOnFailureMillis !== undefined) {
          if (!Number.isInteger(job.holdOnFailureMillis) || job.holdOnFailureMillis < 0 || job.holdOnFailureMillis > 3_600_000) {
            at(file, line, `job "${job.id}" has holdOnFailureMillis ${job.holdOnFailureMillis}, must be 0..3600000`)
          }
        }
        if (job.previewPort !== undefined) {
          if (!Number.isInteger(job.previewPort) || job.previewPort < 1 || job.previewPort > 65535) {
            at(file, line, `job "${job.id}" has previewPort ${job.previewPort}, must be 1..65535`)
          }
        }
        if (job.effect._tag === "Restartable") {
          if (job.effect.infrastructureRetries < 0 || job.effect.failureRetries < 0) {
            at(file, line, `job "${job.id}" has negative retries`)
          }
          if (job.effect.backoffMillis < 0) at(file, line, `job "${job.id}" has negative backoffMillis`)
        }
        if (job.machine.cpu <= 0 || !Number.isFinite(job.machine.cpu)) {
          at(file, line, `job "${job.id}" has non-positive machine cpu`)
        }
        if (job.machine.memoryMiB <= 0) at(file, line, `job "${job.id}" has non-positive machine memoryMiB`)
        if (job.machine.diskMiB < 0) at(file, line, `job "${job.id}" has negative machine diskMiB`)
        if (job.image._tag === "Oci" && job.image.ref.length === 0) {
          at(file, line, `job "${job.id}" has an empty OCI image ref`)
        }
        if (job.checkout._tag === "Commit" && job.checkout.depth < 0) {
          at(file, line, `job "${job.id}" has negative checkout depth`)
        }
        for (const service of job.services) {
          if (service.name.length === 0 || service.ref.length === 0) {
            at(file, line, `job "${job.id}" has a service with an empty name or ref`)
          }
          if (service.readyPort !== undefined && (service.readyPort < 1 || service.readyPort > 65535)) {
            at(file, line, `job "${job.id}" service "${service.name}" has an invalid readyPort`)
          }
          if (service.readyMillis < 0) at(file, line, `job "${job.id}" service "${service.name}" has negative readyMillis`)
        }
        for (const cache of job.caches) {
          if (cache.name.length === 0) at(file, line, `job "${job.id}" has a cache with an empty name`)
          if (cache.paths.length === 0) at(file, line, `job "${job.id}" cache "${cache.name}" has no paths`)
        }
        for (const secret of job.secrets) {
          if (secret.name.length === 0) at(file, line, `job "${job.id}" has a secret with an empty name`)
          if (secret._tag === "Injected") {
            if (secret.hosts.length === 0) at(file, line, `job "${job.id}" secret "${secret.name}" names no hosts`)
            if (secret.header.length === 0) at(file, line, `job "${job.id}" secret "${secret.name}" has an empty header`)
          } else if (secret.as.length === 0) {
            at(file, line, `job "${job.id}" secret "${secret.name}" has an empty target name`)
          }
        }
        for (const key of Object.keys(job.env)) {
          if (key.length === 0) at(file, line, `job "${job.id}" has an env entry with an empty name`)
        }

        if (job.effect._tag === "Once") {
          if (job.reuse !== undefined) at(file, line, `job "${job.id}" is Once and must not declare reuse`)
          if (job.base !== undefined) at(file, line, `job "${job.id}" is Once and must not declare base steps`)
        }
        if (job.host === "isolate") {
          if (job.steps.length !== 1 || (job.steps[0] as PlanStepType | undefined)?._tag !== "Program") {
            at(file, line, `job "${job.id}" runs in an isolate and must have exactly one Program step`)
          }
          if (job.matrix !== undefined) at(file, line, `job "${job.id}" runs in an isolate and must not be a matrix`)
          if (job.services.length > 0) at(file, line, `job "${job.id}" runs in an isolate and must not declare services`)
          if (job.caches.length > 0) at(file, line, `job "${job.id}" runs in an isolate and must not declare caches`)
          if (job.secrets.length > 0) at(file, line, `job "${job.id}" runs in an isolate and must not declare secrets`)
          if (job.from !== undefined) at(file, line, `job "${job.id}" runs in an isolate and must not start from a workspace`)
          if (job.image._tag !== "Host") at(file, line, `job "${job.id}" runs in an isolate and must use the host image`)
          if (job.checkout._tag !== "None") at(file, line, `job "${job.id}" runs in an isolate and must not check out code`)
          if (job.privileged) at(file, line, `job "${job.id}" runs in an isolate and must not be privileged`)
          if (job.reuse !== undefined) at(file, line, `job "${job.id}" runs in an isolate and must not declare reuse`)
          if (job.base !== undefined) at(file, line, `job "${job.id}" runs in an isolate and must not declare base steps`)
          if (job.holdOnFailureMillis !== undefined) {
            at(file, line, `job "${job.id}" runs in an isolate and must not set holdOnFailureMillis`)
          }
          if (job.previewPort !== undefined) {
            at(file, line, `job "${job.id}" runs in an isolate and must not set previewPort`)
          }
        }

        if (job.matrix !== undefined) {
          const matrix = job.matrix
          if (!Number.isInteger(matrix.max) || matrix.max < MIN_MATRIX_MAX || matrix.max > MAX_MATRIX_MAX) {
            at(file, line, `job "${job.id}" matrix max ${matrix.max} is outside 1..256`)
          }
          if (matrix.concurrency < 1) at(file, line, `job "${job.id}" matrix concurrency must be >= 1`)
          const overScan = scanExpr(matrix.over)
          const keyScan = scanExpr(matrix.key)
          if (!keyScan.hasElement) at(file, line, `job "${job.id}" matrix key must reference the matrix element`)
          if (overScan.hasElement) at(file, line, `job "${job.id}" matrix over must not reference the matrix element`)
          for (const ref of overScan.outputs) {
            if (jobOfStep(ref) === job.id) {
              at(file, line, `job "${job.id}" matrix over references its own step "${ref}"`)
            }
          }
        }

        // Duplicate output names: Program step trailing names and ArtifactPut names, per job.
        const programNames = new Set<string>()
        for (const step of job.steps) {
          if (step._tag === "Program") {
            const name = step.id.slice(job.id.length + 1)
            if (programNames.has(name)) at(file, line, `job "${job.id}" has duplicate output "${name}"`)
            else programNames.add(name)
          }
        }
        if (job.base !== undefined) {
          for (const step of job.base.steps) {
            if (step._tag === "Program") {
              const name = step.id.slice(job.id.length + 1)
              if (programNames.has(name)) at(file, line, `job "${job.id}" has duplicate output "${name}"`)
              else programNames.add(name)
            }
          }
        }
        const artifactNames = new Set<string>()
        for (const step of [...job.steps, ...(job.base?.steps ?? [])]) {
          if (step._tag === "ArtifactPut") {
            if (artifactNames.has(step.name)) at(file, line, `job "${job.id}" uploads duplicate artifact "${step.name}"`)
            else artifactNames.add(step.name)
          }
        }
        checkStepGroups(job.steps, job, at)
        if (job.base !== undefined) checkStepGroups(job.base.steps, job, at)

        // Expression scans: limits first, then references.
        const exprs = jobExprs(job)
        const scans = exprs.map(scanExpr)
        let hasElement = false
        const outputRefs: Array<string> = []
        const statusRefs: Array<string> = []
        for (const scan of scans) {
          if (scan.nodes > MAX_EXPR_NODES) {
            at(file, line, `job "${job.id}" has an expression with ${scan.nodes} nodes, more than the ${MAX_EXPR_NODES} cap`)
          }
          if (scan.depth > MAX_EXPR_DEPTH) {
            at(file, line, `job "${job.id}" has an expression ${scan.depth} deep, more than the ${MAX_EXPR_DEPTH} cap`)
          }
          if (scan.hasElement) hasElement = true
          outputRefs.push(...scan.outputs)
          statusRefs.push(...scan.statuses)
          for (const name of scan.inputs) {
            if (!inputNames.has(name)) at(file, line, `job "${job.id}" references unknown input "${name}"`)
          }
          for (const field of scan.events) {
            if (!EVENT_FIELDS.has(field)) at(file, line, `job "${job.id}" references unknown event field "${field}"`)
          }
        }
        if (hasElement && job.matrix === undefined) {
          at(file, line, `job "${job.id}" references the matrix element but is not a matrix job`)
        }

        for (const ref of outputRefs) {
          const target = stepsById.get(ref)
          if (target === undefined) {
            at(file, line, `job "${job.id}" references unknown step "${ref}"`)
            continue
          }
          if (target.job !== job.id && !ancestors.has(target.job)) {
            at(file, line, `job "${job.id}" references step "${ref}" whose job is not an ancestor`)
          }
        }
        for (const ref of statusRefs) {
          const target = jobsById.get(ref)
          if (target === undefined) {
            at(file, line, `job "${job.id}" references unknown job "${ref}"`)
          } else if (target.pipeline !== pipeline.name) {
            at(file, line, `job "${job.id}" references job "${ref}" from another pipeline`)
          }
        }

        if (job.from !== undefined) {
          const target = jobsById.get(job.from)
          if (target === undefined) {
            at(file, line, `job "${job.id}" starts from unknown job "${job.from}"`)
          } else {
            if (target.pipeline !== pipeline.name) {
              at(file, line, `job "${job.id}" starts from job "${job.from}" in another pipeline`)
            }
            if (target.job.id === job.id) at(file, line, `job "${job.id}" starts from itself`)
          }
        }

        const declared = new Set<string>(job.needs)
        for (const need of declared) {
          if (need === job.id) at(file, line, `job "${job.id}" needs itself`)
          const target = jobsById.get(need)
          if (target === undefined) {
            at(file, line, `job "${job.id}" needs unknown job "${need}"`)
          } else if (target.pipeline !== pipeline.name) {
            at(file, line, `job "${job.id}" needs job "${need}" from another pipeline`)
          }
        }
        // Recomputed needs: every Output producer, every Status job and `from`
        // must be covered by the transitive closure of declared `needs`.
        // Over-declaring (extra ordering edges, as in usage.md's report job)
        // is legal; under-declaring is rejected.
        const direct = new Set<string>()
        for (const ref of outputRefs) {
          const producer = jobOfStep(ref)
          if (producer !== job.id && jobsById.has(producer)) direct.add(producer)
        }
        for (const ref of statusRefs) {
          if (ref !== job.id && jobsById.has(ref)) direct.add(ref)
        }
        if (job.from !== undefined && job.from !== job.id && jobsById.has(job.from)) direct.add(job.from)
        const missing = [...direct].filter((d) => !ancestors.has(d)).sort()
        if (missing.length > 0) {
          at(file, line, `job "${job.id}" under-declares needs, missing: ${missing.join(", ")}`)
        }
      }
    }

    if (problems.length > 0) return yield* failWith(problems)

    const encoded = Schema.encodeSync(Plan)(plan) as unknown
    const digestBytes = new TextEncoder().encode(canonicalJson(encoded))
    const digest = yield* Effect.promise(() => sha256Hex(digestBytes))
    return { plan, digest: digest as PlanDigest }
  })

const pipelineInputNames = (inputs: Schema.JsonObject): Set<string> => {
  const properties = (inputs as Record<string, unknown>)["properties"]
  if (typeof properties !== "object" || properties === null) return new Set()
  return new Set(Object.keys(properties as Record<string, unknown>))
}
