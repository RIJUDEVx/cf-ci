import { realpath } from "node:fs/promises"
import { basename, dirname, join, resolve, sep } from "node:path"
import type { Json } from "effect/Schema"
import type { ExprNode, NodeId, PlanStep } from "@cf-ci/plan"
import { createArchive, type Digest } from "./archive.ts"
import type { PresignKind } from "./sync.ts"
import { runLogged, type ProcessResult } from "./process.ts"
import type { Redactor } from "./redact.ts"
import type { ProgramOutcome } from "./program.ts"
import type { Spool } from "./spool.ts"
import { nodeId } from "./ids.ts"
import { resolveExpr, valueKey } from "./values.ts"

export type PlanStepT = typeof PlanStep.Type
export type StepStatus = "success" | "failure" | "skipped" | "cancelled" | "timeout"

export interface StepOutcome {
  readonly status: StepStatus
  readonly outputs?: Json | undefined
  readonly tag?: string | undefined
  readonly message?: string | undefined
  readonly exitCode?: number | undefined
  readonly data?: Json | undefined
}

/** How a Shell step runs: bash with `-euo pipefail` when present, otherwise sh with `-eu`. */
export interface ShellCommand {
  readonly file: string
  readonly prefix: ReadonlyArray<string>
}

export interface StepEnv {
  readonly values: Readonly<Record<string, Json>>
  /** The step environment: claim env, the allowlist and Turbo settings. Never the claim or lease token. */
  readonly env: Readonly<Record<string, string>>
  readonly workdir: string
  readonly spoolDir: string
  readonly redactor: Redactor
  readonly spool: Spool
  readonly signal: AbortSignal
  readonly shell: ShellCommand
  /** Runs a Program step: the claim's plan and bundle, the step's input. Never throws. */
  readonly program: (step: NodeId, input: Readonly<Record<string, Json>>) => Promise<ProgramOutcome>
  /** Uploads a finished archive through the control plane's presigned URL. */
  readonly publish: (kind: PresignKind, name: string, file: string, digest: Digest) => Promise<void>
}

/** Emits StepStarted, runs the step, emits StepEnded. A failed step never throws out of this function. */
export async function runStep(step: PlanStepT, env: StepEnv, failed: boolean): Promise<StepOutcome> {
  const id = nodeId(step.id)
  await env.spool.append({ _tag: "StepStarted", step: id, at: Date.now() })
  let outcome: StepOutcome
  try {
    outcome = await execute(step, env, failed)
  } catch (error) {
    outcome = { status: "failure", tag: "StepError", message: env.redactor.text(errorMessage(error)) }
  }
  await env.spool.append({ _tag: "StepEnded", step: id, at: Date.now(), outcome: toJson(outcome) })
  return outcome
}

async function execute(step: PlanStepT, env: StepEnv, failed: boolean): Promise<StepOutcome> {
  if (env.signal.aborted) return { status: "skipped", tag: "Cancelled" }
  const run = decideWhen(step.when, valueKey(step.id, "when"), env.values, failed)
  if (run === undefined) return { status: "failure", tag: "InvalidWhen", message: "when did not evaluate to a boolean" }
  if (!run) return { status: "skipped" }

  switch (step._tag) {
    case "Exec": {
      const argv = textsOf(step.argv, (index) => valueKey(step.id, "argv", index), env.values)
      if (typeof argv === "string") return failure("Unresolved", argv)
      const [file, ...args] = argv
      if (file === undefined) return failure("EmptyArgv", "argv is empty")
      const result = await runLogged({
        file,
        args,
        cwd: step.cwd === undefined ? env.workdir : resolve(env.workdir, step.cwd),
        env: env.env,
        step: step.id,
        redactor: env.redactor,
        spool: env.spool,
        signal: env.signal,
      })
      return fromProcess(result, env)
    }
    case "Shell": {
      const args = textsOf(step.args, (index) => valueKey(step.id, "args", index), env.values)
      if (typeof args === "string") return failure("Unresolved", args)
      const result = await runLogged({
        file: env.shell.file,
        args: [...env.shell.prefix, step.script, "cf-ci", ...args],
        cwd: env.workdir,
        env: env.env,
        step: step.id,
        redactor: env.redactor,
        spool: env.spool,
        signal: env.signal,
      })
      return fromProcess(result, env)
    }
    case "Summary": {
      const markdown = textOf(step.markdown, valueKey(step.id, "markdown"), env.values)
      if (typeof markdown !== "string") return failure("Unresolved", markdown.message)
      await env.spool.append({ _tag: "Summary", markdown: env.redactor.text(markdown) })
      return { status: "success" }
    }
    case "ArtifactPut": {
      const path = textOf(step.path, valueKey(step.id, "path"), env.values)
      if (typeof path !== "string") return failure("Unresolved", path.message)
      const artifact = await containedPath(env.workdir, path)
      if (artifact === undefined) return failure("NotFound", `artifact path ${path} does not exist in the workspace`)
      if (artifact === "outside") return failure("OutsideWorkspace", `artifact path ${path} resolves outside the workspace`)
      const out = join(env.spoolDir, `artifact-${sanitize(step.id)}.tar.zst`)
      const digest = await createArchive({ cwd: dirname(artifact), paths: [basename(artifact)], out })
      await env.publish("artifact", step.name, out, digest)
      return { status: "success" }
    }
    case "ArtifactGet":
      return failure("NotSupported", "ArtifactGet is not supported by this runner yet")
    case "Program": {
      const input: Record<string, Json> = {}
      for (const [name, expr] of Object.entries(step.input)) {
        const value = resolveExpr(expr, valueKey(step.id, "input", name), env.values)
        if (value === undefined) return failure("Unresolved", `input ${name} is absent`)
        input[name] = value
      }
      const result = await env.program(nodeId(step.id), input)
      if (result.ok) return { status: "success", outputs: result.value }
      if (env.signal.aborted) return { status: env.signal.reason === "timeout" ? "timeout" : "cancelled", tag: result.tag, message: result.message }
      return { ...failure(result.tag, result.message), ...(result.data === undefined ? {} : { data: result.data }) }
    }
  }
}

/**
 * `when`, as a boolean, or `undefined` when it is not one. A bare `Literal true` is how the authoring layer writes
 * "no condition": run unless an earlier step failed. `Literal "always"` runs regardless, and `event.failed` is this
 * job's own state, which only the runner knows.
 */
function decideWhen(expr: ExprNode, key: string, values: Readonly<Record<string, Json>>, failed: boolean): boolean | undefined {
  if (expr._tag === "Literal" && expr.value === true) return !failed
  if (expr._tag === "Literal" && expr.value === "always") return true
  if (expr._tag === "Event" && expr.field === "failed") return failed
  const value = resolveExpr(expr, key, values)
  if (value === undefined) return !failed
  return typeof value === "boolean" ? value : undefined
}

function textOf(expr: ExprNode, key: string, values: Readonly<Record<string, Json>>): string | Error {
  const value = resolveExpr(expr, key, values)
  if (value === undefined) return new Error(`${key} is absent`)
  return asText(value, key)
}

function textsOf(exprs: ReadonlyArray<ExprNode>, keyOf: (index: number) => string, values: Readonly<Record<string, Json>>): string[] | string {
  const texts: string[] = []
  for (const [index, expr] of exprs.entries()) {
    const text = textOf(expr, keyOf(index), values)
    if (typeof text !== "string") return text.message
    texts.push(text)
  }
  return texts
}

function asText(value: Json, key: string): string | Error {
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  return new Error(`${key} is not a string, number or boolean`)
}

function fromProcess(result: ProcessResult, env: StepEnv): StepOutcome {
  if (env.signal.aborted) return { status: env.signal.reason === "timeout" ? "timeout" : "cancelled" }
  if (result.spawnError !== undefined) return failure("SpawnFailed", env.redactor.text(result.spawnError.message))
  if (result.code === 0) return { status: "success" }
  if (result.code === null) return { status: "failure", tag: "Signal", message: `killed by ${result.signal ?? "a signal"}` }
  return { status: "failure", tag: "ExitCode", exitCode: result.code, message: `exited with ${result.code}` }
}

function failure(tag: string, message: string): StepOutcome {
  return { status: "failure", tag, message }
}

function toJson(outcome: StepOutcome): Json {
  const json: Record<string, Json> = { status: outcome.status }
  if (outcome.tag !== undefined) json["tag"] = outcome.tag
  if (outcome.message !== undefined) json["message"] = outcome.message
  if (outcome.exitCode !== undefined) json["exitCode"] = outcome.exitCode
  if (outcome.outputs !== undefined) json["outputs"] = outcome.outputs
  return json
}

/**
 * `path` under `workdir`, followed through symbolic links: the real location, or `"outside"` when it is not under the
 * workdir's real location. `undefined` when nothing exists there.
 */
async function containedPath(workdir: string, path: string): Promise<string | "outside" | undefined> {
  let target: string
  try {
    target = await realpath(resolve(workdir, path))
  } catch {
    return undefined
  }
  const root = await realpath(workdir)
  return target === root || target.startsWith(root + sep) ? target : "outside"
}

function sanitize(id: string): string {
  return id.replaceAll(/[^A-Za-z0-9._-]/g, "_")
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
