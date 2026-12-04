import { realpath, readdir, stat } from "node:fs/promises"
import { lstat } from "node:fs/promises"
import { mkdir, rm } from "node:fs/promises"
import { readFile } from "node:fs/promises"
import { globSync } from "node:fs"
import { basename, dirname, join, relative, resolve, sep } from "node:path"
import type { Json } from "effect/Schema"
import type { ExprNode, NodeId, PlanStep } from "@cf-ci/plan"
import { createArchive, downloadVerified, extractArtifact, type Digest } from "./archive.ts"
import { hasAsanFailureOutput, mentionsSanitizer, usesSanitizerEnv, withoutEatmydata } from "./asan.ts"
import { diffResourceSnapshot, readResourceSnapshot, type ResourceDelta } from "./metrics.ts"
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
  readonly metrics?: ResourceDelta | undefined
}

export interface StepCommand {
  readonly file: string
  readonly args: ReadonlyArray<string>
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
}

/** How a Shell step runs: bash with `-euo pipefail` when present, otherwise sh with `-eu`. */
export interface ShellCommand {
  readonly file: string
  readonly prefix: ReadonlyArray<string>
}

export interface StepEnv {
  readonly values: Readonly<Record<string, Json>>
  /** Per ArtifactGet step, the control plane's resolution: a presigned GET for exactly this run's object. */
  readonly artifacts: Readonly<Record<string, { readonly url: string; readonly sha256: string; readonly name: string; readonly bytes: number }>> | undefined
  /** The step environment: claim env, the allowlist and Turbo settings. Never the claim or lease token. */
  readonly env: Readonly<Record<string, string>>
  readonly workdir: string
  readonly spoolDir: string
  readonly redactor: Redactor
  readonly spool: Spool
  readonly signal: AbortSignal
  readonly shell: ShellCommand
  readonly noFsyncLib?: string | undefined
  readonly asan?: { active: boolean } | undefined
  readonly commandWrapper?: ((cmd: StepCommand) => StepCommand) | undefined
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
      return runCommandStep(
        { file, args, cwd: step.cwd === undefined ? env.workdir : resolve(env.workdir, step.cwd), env: env.env },
        argv.join(" "),
        step.id,
        env,
      )
    }
    case "Shell": {
      const args = textsOf(step.args, (index) => valueKey(step.id, "args", index), env.values)
      if (typeof args === "string") return failure("Unresolved", args)
      return runCommandStep(
        { file: env.shell.file, args: [...env.shell.prefix, step.script, "cf-ci", ...args], cwd: env.workdir, env: env.env },
        `${step.script} ${args.join(" ")}`,
        step.id,
        env,
      )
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
      if (!validArtifactName(step.name)) {
        return failure("InvalidName", `artifact name ${JSON.stringify(step.name)} must be 1-128 chars with no "/" or control characters`)
      }
      const collected = await collectArtifactPaths(env.workdir, path)
      if (typeof collected === "string") return failure(collected === "outside" ? "OutsideWorkspace" : "NotFound", collected === "outside" ? `artifact path ${path} resolves outside the workspace` : collected)
      if (collected.rels.length === 0) return failure("EmptyArtifact", `artifact ${JSON.stringify(step.name)}: path ${JSON.stringify(path)} matched nothing`)
      const out = join(env.spoolDir, `artifact-${sanitize(step.id)}.tar.zst`)
      let digest: Digest
      try {
        digest = await createArchive({ cwd: collected.base, paths: collected.rels, out })
      } catch (error) {
        return failure("ArchiveFailed", env.redactor.text(errorMessage(error)))
      }
      try {
        await env.publish("artifact", step.name, out, digest)
      } catch (error) {
        return failure("UploadFailed", env.redactor.text(errorMessage(error)))
      }
      if (step.report === "junit") await emitJUnitReport(step, collected, env)
      return { status: "success" }
    }
    case "ArtifactGet": {
      const entry = env.artifacts?.[step.id]
      if (entry === undefined) {
        return failure("Unresolved", `artifact for step ${step.id} did not resolve inside this run`)
      }
      const resolved = await resolveArtifactDest(env.workdir, step.to)
      if (resolved === "outside") return failure("OutsideWorkspace", `artifact destination ${step.to} resolves outside the workspace`)
      if (typeof resolved === "string") return failure("InvalidTo", resolved)
      const dest = resolved.dest
      const tmp = join(env.spoolDir, `artifact-get-${sanitize(step.id)}.tar.zst`)
      try {
        await downloadVerified(entry.url, tmp, entry.sha256)
      } catch (error) {
        return failure("DownloadFailed", env.redactor.text(errorMessage(error)))
      }
      try {
        await extractArtifact({ file: tmp, dest })
      } catch (error) {
        return failure("InvalidArchive", env.redactor.text(errorMessage(error)))
      } finally {
        await rm(tmp, { force: true })
      }
      return { status: "success" }
    }
    case "Program": {
      const input: Record<string, Json> = {}
      for (const [name, expr] of Object.entries(step.input)) {
        const value = resolveExpr(expr, valueKey(step.id, "input", name), env.values)
        if (value === undefined) return failure("Unresolved", `input ${name} is absent`)
        input[name] = value
      }
      const before = await readResourceSnapshot()
      const result = await env.program(nodeId(step.id), input)
      const after = await readResourceSnapshot()
      const metrics = diffResourceSnapshot(before, after)
      if (result.ok) return { status: "success", outputs: result.value, metrics }
      if (env.signal.aborted) return { status: env.signal.reason === "timeout" ? "timeout" : "cancelled", tag: result.tag, message: result.message, metrics }
      return { ...failure(result.tag, result.message), ...(result.data === undefined ? {} : { data: result.data }), metrics }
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
  if (outcome.metrics !== undefined) {
    json["metrics"] = {
      cpuMs: outcome.metrics.cpuMs,
      userMs: outcome.metrics.userMs,
      systemMs: outcome.metrics.systemMs,
      peakMemoryBytes: outcome.metrics.peakMemoryBytes,
    }
  }
  return json
}

function stripEatmydataFromEnv(env: Readonly<Record<string, string>>, noFsyncLib: string | undefined): Record<string, string> {
  const next = { ...env }
  const cleaned = withoutEatmydata(next["LD_PRELOAD"], noFsyncLib)
  if (cleaned === undefined) delete next["LD_PRELOAD"]
  else next["LD_PRELOAD"] = cleaned
  return next
}

function watchSpoolForAsan(spool: Spool, onAsanFailure: () => void): Spool {
  let tail = ""
  return new Proxy(spool, {
    get(target, prop) {
      if (prop === "append") {
        return (event: unknown) => {
          if (
            typeof event === "object" &&
            event !== null &&
            "_tag" in event &&
            (event as { readonly _tag: unknown })._tag === "Log" &&
            "data" in event &&
            typeof (event as { readonly data: unknown }).data === "string"
          ) {
            const combined = tail + (event as { readonly data: string }).data
            if (hasAsanFailureOutput(combined)) onAsanFailure()
            tail = combined.slice(-512)
          }
          return target.append(event)
        }
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
}

async function runCommandStep(
  cmd: StepCommand,
  commandOrScript: string,
  stepId: string,
  env: StepEnv,
): Promise<StepOutcome> {
  const needsAsan = env.asan?.active === true || usesSanitizerEnv(cmd.env) || mentionsSanitizer(commandOrScript)
  if (needsAsan && env.asan !== undefined) env.asan.active = true
  const initialEnv = needsAsan ? stripEatmydataFromEnv(cmd.env, env.noFsyncLib) : cmd.env
  const initialStripped = initialEnv["LD_PRELOAD"] !== cmd.env["LD_PRELOAD"]
  const canRetryWithoutEatmydata =
    !needsAsan &&
    !initialStripped &&
    cmd.env["LD_PRELOAD"] !== undefined &&
    withoutEatmydata(cmd.env["LD_PRELOAD"], env.noFsyncLib) !== cmd.env["LD_PRELOAD"]

  const before = await readResourceSnapshot()
  let asanSawFailure = false
  const firstSpool = canRetryWithoutEatmydata ? watchSpoolForAsan(env.spool, () => { asanSawFailure = true }) : env.spool
  const firstCmd = env.commandWrapper === undefined ? { ...cmd, env: initialEnv } : env.commandWrapper({ ...cmd, env: initialEnv })
  let result = await runLogged({
    file: firstCmd.file,
    args: firstCmd.args,
    cwd: firstCmd.cwd,
    env: firstCmd.env,
    step: stepId,
    redactor: env.redactor,
    spool: firstSpool,
    signal: env.signal,
  })

  if (result.code !== 0 && !env.signal.aborted && canRetryWithoutEatmydata && asanSawFailure) {
    if (env.asan !== undefined) env.asan.active = true
    const retryEnv = stripEatmydataFromEnv(cmd.env, env.noFsyncLib)
    const retryCmd = env.commandWrapper === undefined ? { ...cmd, env: retryEnv } : env.commandWrapper({ ...cmd, env: retryEnv })
    result = await runLogged({
      file: retryCmd.file,
      args: retryCmd.args,
      cwd: retryCmd.cwd,
      env: retryCmd.env,
      step: stepId,
      redactor: env.redactor,
      spool: env.spool,
      signal: env.signal,
    })
  }

  const after = await readResourceSnapshot()
  return { ...fromProcess(result, env), metrics: diffResourceSnapshot(before, after) }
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

/** Artifact names: 1-128 chars, no `/`, no controls. The control plane enforces the same rule. */
function validArtifactName(name: string): boolean {
  if (name.length < 1 || name.length > 128 || name.includes("/")) return false
  for (const char of name) {
    const code = char.codePointAt(0) ?? 0
    if (code < 0x20 || code === 0x7f) return false
  }
  return true
}

interface CollectedPaths {
  /** Entries are archived relative to this directory, so the archive root is the path's contents. */
  readonly base: string
  readonly rels: ReadonlyArray<string>
}

/**
 * What `path` (an already-evaluated ArtifactPut path) selects under `workdir`. A literal names one file or
 * directory: a directory contributes its entries, so `path: "out"` then `to: "dist"` gives `dist/r.txt` and a
 * single file gives `dist/<file>`. A pattern with glob magic selects every match, stored relative to the
 * longest literal directory prefix (`out/​*.xml` stores `r.xml`, not `out/r.xml`). Returns `"outside"` when
 * the path escapes the workspace, otherwise a message for a path that matches nothing on disk.
 */
async function collectArtifactPaths(workdir: string, pattern: string): Promise<CollectedPaths | "outside" | string> {
  if (pattern === "" || pattern.includes("\0") || pattern.startsWith("/") || pattern.split("/").includes("..")) {
    return "outside"
  }
  if (!/[*?[{]/.test(pattern)) {
    const target = await containedPath(workdir, pattern)
    if (target === undefined) return `artifact path ${pattern} does not exist in the workspace`
    if (target === "outside") return "outside"
    const info = await stat(target).catch(() => undefined)
    if (info === undefined) return `artifact path ${pattern} does not exist in the workspace`
    if (info.isDirectory()) {
      const entries = (await readdir(target)).sort()
      return { base: target, rels: entries }
    }
    if (info.isFile()) return { base: dirname(target), rels: [basename(target)] }
    return `artifact path ${pattern} is not a file or directory`
  }
  const leading: Array<string> = []
  for (const segment of pattern.split("/")) {
    if (/[*?[{]/.test(segment)) break
    leading.push(segment)
  }
  const base = leading.length === 0 ? workdir : await containedPath(workdir, leading.join("/"))
  if (base === undefined) return `artifact path ${JSON.stringify(pattern)} matched nothing`
  if (base === "outside") return "outside"
  const baseInfo = await stat(base).catch(() => undefined)
  if (baseInfo === undefined || !baseInfo.isDirectory()) return `artifact path ${JSON.stringify(pattern)} matched nothing`
  let matches: Array<string>
  try {
    matches = globSync(pattern, { cwd: workdir }).map(String).sort()
  } catch {
    return `artifact path ${JSON.stringify(pattern)} is not a valid pattern`
  }
  const rels: Array<string> = []
  for (const match of matches) {
    if (match === "" || match.startsWith("/") || match.split("/").includes("..")) return "outside"
    const seen = await containedPath(workdir, match)
    if (seen === undefined) continue
    if (seen === "outside") return "outside"
    const rel = relative(base, seen)
    if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`)) return "outside"
    rels.push(rel)
  }
  return { base, rels }
}

/**
 * Where an ArtifactGet extracts: `to`, relative to the workdir, never climbing out. The directory is created;
 * every component that already exists must be a real directory, never a link. Returns the destination, or
 * `"outside"` for an escape, or a message for any other refusal.
 */
async function resolveArtifactDest(workdir: string, to: string): Promise<{ readonly dest: string } | "outside" | string> {
  if (to === "" || to.includes("\0")) return "artifact destination must be a non-empty relative path"
  if (to.startsWith("/")) return "outside"
  const root = await realpath(workdir)
  // `to` may not exist yet, so its own real path is unknowable: resolve the nearest existing ancestor
  // (which also normalises symlinked roots like macOS's /tmp) and re-append the rest lexically.
  const dest = await realpathNearest(resolve(workdir, to))
  if (dest !== root && !dest.startsWith(root + sep)) return "outside"
  // `resolve` normalises `..`, so only a symlink could still lead out: refuse those loudly.
  let current = root
  for (const part of relative(root, dest).split(sep).filter((segment) => segment !== "")) {
    current = join(current, part)
    let info
    try {
      info = await lstat(current)
    } catch {
      break
    }
    if (info.isSymbolicLink()) return "outside"
  }
  try {
    await mkdir(dest, { recursive: true })
  } catch (error) {
    return `artifact destination ${to} could not be created: ${errorMessage(error)}`
  }
  return { dest }
}

/** `path` with its nearest existing ancestor resolved through symlinks, the rest re-appended lexically. */
async function realpathNearest(path: string): Promise<string> {
  let current = path
  const rest: Array<string> = []
  for (;;) {
    try {
      return join(await realpath(current), ...rest.reverse())
    } catch {
      const parent = dirname(current)
      if (parent === current) return join(current, ...rest.reverse())
      rest.push(basename(current))
      current = parent
    }
  }
}

/** At most this many failed-test annotations from one JUnit report; the summary always covers the whole file. */
const MAX_JUNIT_ANNOTATIONS = 50
/** A JUnit report is parsed from at most this many bytes; more is a notice, never a failure. */
const MAX_JUNIT_BYTES = 1024 * 1024

interface JUnitFailure {
  readonly file: string
  readonly line: number
  readonly message: string
}

interface JUnitResult {
  readonly tests: number
  readonly failed: number
  readonly skipped: number
  readonly failures: ReadonlyArray<JUnitFailure>
}

/** Attribute string of one XML tag, as `name="value"` pairs. No entity expansion happens anywhere. */
function xmlAttrs(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  for (const match of tag.matchAll(/([A-Za-z_:][\w:.-]*)\s*=\s*"([^"]*)"/g)) {
    attrs[match[1] ?? ""] = match[2] ?? ""
  }
  return attrs
}

/**
 * A small, safe JUnit parser: no DTD, no entities, bounded regexes over a bounded input. Counts come from the
 * `testsuite` attributes when present, otherwise from the test cases. A testcase with a `failure` or `error`
 * child is failed; its `file`/`line` attributes ride along when present. Returns undefined when the text is not
 * a JUnit report at all.
 */
function parseJUnit(text: string): JUnitResult | undefined {
  if (/<\!ENTITY/i.test(text)) return undefined
  const suites = [...text.matchAll(/<testsuite\b([^>]*)>/g)]
  let tests: number | undefined
  let failed: number | undefined
  let skipped: number | undefined
  if (suites.length > 0) {
    tests = 0
    failed = 0
    skipped = 0
    for (const suite of suites) {
      const attrs = xmlAttrs(suite[1] ?? "")
      const num = (key: string): number => {
        const n = Number(attrs[key])
        return Number.isSafeInteger(n) && n >= 0 ? n : 0
      }
      tests += num("tests")
      failed += num("failures") + num("errors")
      skipped += num("skipped")
    }
  }
  const failures: Array<JUnitFailure> = []
  let cases = 0
  let caseFailed = 0
  let caseSkipped = 0
  // Self-closing cases first: otherwise `<testcase .../>` would match a paired tag and swallow the next case.
  const normalized = text.replace(/<testcase\b([^>]*?)\/>/g, "<testcase$1></testcase>")
  for (const match of normalized.matchAll(/<testcase\b([^>]*)>([\s\S]*?)<\/testcase>/g)) {
    cases += 1
    const attrs = xmlAttrs(match[1] ?? "")
    const inner = match[2] ?? ""
    const bad = /<(failure|error)\b([^>]*)>/.exec(inner)
    const name = attrs["name"] ?? "test"
    const classname = attrs["classname"] ?? ""
    if (bad !== null) {
      caseFailed += 1
      const detail = xmlAttrs(bad[2] ?? "")["message"] ?? ""
      const line = Number(attrs["line"] ?? attrs["lineno"] ?? "0")
      failures.push({
        file: attrs["file"] ?? "",
        line: Number.isSafeInteger(line) && line > 0 ? line : 0,
        message: `${classname === "" ? "" : `${classname}.`}${name}${detail === "" ? "" : `: ${detail}`}`.slice(0, 500),
      })
    } else if (/<skipped\b/.test(inner)) {
      caseSkipped += 1
    }
  }
  if (suites.length === 0 && cases === 0) return undefined
  if (suites.length === 0) return { tests: cases, failed: caseFailed, skipped: caseSkipped, failures }
  return { tests: tests ?? cases, failed: failed ?? caseFailed, skipped: skipped ?? caseSkipped, failures }
}

/** Regular files that may hold the JUnit report: one file uploads that file; otherwise every matched `*.xml`. */
async function junitCandidates(base: string, rels: ReadonlyArray<string>): Promise<Array<string>> {
  const abs = rels.map((rel) => join(base, rel))
  if (abs.length === 1) {
    const info = await stat(abs[0] as string).catch(() => undefined)
    if (info?.isFile() === true) return [abs[0] as string]
    return []
  }
  const out: Array<string> = []
  const walk = async (dir: string): Promise<void> => {
    if (out.length >= 100) return
    let entries: Array<string>
    try {
      entries = (await readdir(dir)).sort()
    } catch {
      return
    }
    for (const entry of entries) {
      if (out.length >= 100) return
      const full = join(dir, entry)
      let info
      try {
        info = await lstat(full)
      } catch {
        continue
      }
      if (info.isSymbolicLink()) continue
      if (info.isDirectory()) await walk(full)
      else if (info.isFile() && entry.endsWith(".xml")) out.push(full)
    }
  }
  for (const file of abs) {
    if (out.length >= 100) break
    let info
    try {
      info = await lstat(file)
    } catch {
      continue
    }
    if (info.isSymbolicLink()) continue
    if (info.isDirectory()) await walk(file)
    else if (info.isFile() && file.endsWith(".xml")) out.push(file)
  }
  return out
}

/**
 * Parses `report: "junit"` after a successful upload. Up to 50 failed tests become failure annotations (with
 * file/line when the report names them) plus one summary line. A broken report is a warning notice, never a failure.
 */
async function emitJUnitReport(step: Extract<PlanStepT, { readonly _tag: "ArtifactPut" }>, collected: CollectedPaths, env: StepEnv): Promise<void> {
  const files = await junitCandidates(collected.base, collected.rels)
  if (files.length === 0) {
    await env.spool.append({ _tag: "Annotation", level: "warning", file: "", line: 0, message: `junit report for artifact ${JSON.stringify(step.name)}: no xml file was uploaded` })
    return
  }
  let remaining = MAX_JUNIT_BYTES
  let tests = 0
  let failed = 0
  let skipped = 0
  const failures: Array<JUnitFailure> = []
  for (const file of files) {
    if (remaining <= 0) break
    let bytes: Buffer
    try {
      const handle = await readFile(file)
      bytes = handle.subarray(0, remaining)
      if (handle.length > remaining) {
        await env.spool.append({ _tag: "Annotation", level: "warning", file: "", line: 0, message: `junit report for artifact ${JSON.stringify(step.name)} is larger than 1 MiB and was parsed partially` })
      }
      remaining -= bytes.length
    } catch {
      continue
    }
    const parsed = parseJUnit(bytes.toString("utf8"))
    if (parsed === undefined) continue
    tests += parsed.tests
    failed += parsed.failed
    skipped += parsed.skipped
    for (const failure of parsed.failures) {
      if (failures.length < MAX_JUNIT_ANNOTATIONS) failures.push(failure)
    }
  }
  if (tests === 0 && failures.length === 0) {
    await env.spool.append({ _tag: "Annotation", level: "warning", file: "", line: 0, message: `junit report for artifact ${JSON.stringify(step.name)} was not parsed: not a JUnit report` })
    return
  }
  const passed = Math.max(0, tests - failed - skipped)
  await env.spool.append({ _tag: "Summary", markdown: `${passed} passed, ${failed} failed, ${skipped} skipped` })
  for (const failure of failures) {
    await env.spool.append({ _tag: "Annotation", level: "failure", file: failure.file, line: failure.line, message: failure.message })
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
