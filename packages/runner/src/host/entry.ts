/**
 * The in-bundle host. Everything that touches `effect`, `@cf-ci/pipeline` or `@cf-ci/plan` runs here, in the same
 * module instance as the user's `ci/` code, because the runner concatenates this text into the bundle's entry.
 * A child process imports the bundle and calls `cfCiHost`; it never imports effect itself.
 *
 * Determinism: the Clock and Random this host provides are frozen by the commit time and the seed the control
 * plane gives. Stack positions are mapped through the bundle's inline sourcemap, so a `source` in the plan names
 * `ci/index.ts` and never the bundle's path, which would differ between directories.
 */
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Option from "effect/Option"
import * as Random from "effect/Random"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, JobContext, OidcUnavailable, SecretUnavailable } from "@cf-ci/pipeline"
import type { JobContextService, ProgramRecord, Repository } from "@cf-ci/pipeline"
import { BundleDigest, canonicalJson, decodePlan, Plan, PlanDigest, PlanInvalid } from "@cf-ci/plan"

export interface Problem {
  readonly file: string
  readonly line: number
  readonly message: string
}

/** Lines the child writes on fd 3 while a program runs. */
export type ChildEvent =
  | { readonly _tag: "Annotation"; readonly level: string; readonly file: string; readonly line: number; readonly message: string }
  | { readonly _tag: "Summary"; readonly markdown: string }

export interface EvaluateRequest {
  readonly bundleDigest: string
  readonly commitMillis: number
  readonly seed: string
}

export type EvaluateResult = { readonly ok: true; readonly plan: string } | { readonly ok: false; readonly problems: ReadonlyArray<Problem> }

export interface ProgramRequest {
  readonly bundleDigest: string
  readonly planDigest: string
  readonly commitMillis: number
  readonly seed: string
  readonly step: string
  readonly input: Readonly<Record<string, unknown>>
  readonly secrets: Readonly<Record<string, string>>
  readonly oidc?: { readonly url: string; readonly token: string }
  readonly context: {
    readonly repository: string
    readonly sha: string
    readonly attempt: number
    readonly deploymentId: number | null
  }
}

/** A `Job.compute` request: the same lookup as a Program step, without the secrets that step may be given. */
export interface ComputeRequest {
  readonly bundleDigest: string
  readonly planDigest: string
  readonly commitMillis: number
  readonly seed: string
  readonly step: string
  readonly input: Readonly<Record<string, unknown>>
  readonly context: {
    readonly repository: string
    readonly sha: string
    readonly attempt: number
    readonly deploymentId: number | null
  }
}

export type ProgramResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly tag: string; readonly message: string; readonly data?: unknown }

export interface Host {
  /** The repository's declared `reads`, as the bundle sees them. The runner embeds their contents before the real build. */
  readonly reads: () => ReadonlyArray<string>
  readonly evaluate: (request: EvaluateRequest) => Promise<EvaluateResult>
  readonly program: (request: ProgramRequest, emit: (event: ChildEvent) => void, signal: AbortSignal) => Promise<ProgramResult>
  /** A Dynamic Worker calls this for `Job.compute`: no sandbox services, no secrets, no network. */
  readonly compute: (request: ComputeRequest) => Promise<ProgramResult>
}

// ── Frozen services ──────────────────────────────────────────────────────────

/** Mulberry32, seeded by FNV-1a of the seed string. The same seed gives the same sequence in every process. */
function seededSequence(seed: string): () => number {
  let state = 0x811c9dc5
  for (let i = 0; i < seed.length; i++) {
    state ^= seed.charCodeAt(i)
    state = Math.imul(state, 0x01000193)
  }
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const frozenClock = (commitMillis: number): Clock.Clock => {
  const nanos = BigInt(commitMillis) * 1_000_000n
  return {
    currentTimeMillisUnsafe: () => commitMillis,
    currentTimeMillis: Effect.succeed(commitMillis),
    currentTimeNanosUnsafe: () => nanos,
    currentTimeNanos: Effect.succeed(nanos),
    monotonicTimeNanosUnsafe: () => 0n,
    monotonicTimeNanos: Effect.succeed(0n),
    sleep: () => Effect.void,
  }
}

const seededRandom = (seed: string): Random.Random => {
  const next = seededSequence(seed)
  return {
    nextDoubleUnsafe: next,
    nextIntUnsafe: () => Math.floor(next() * Number.MAX_SAFE_INTEGER),
  }
}

/** Describe the repository with the frozen Clock and Random, and the files its `reads` name. */
const describeFrozen = (
  repository: Repository,
  files: Readonly<Record<string, string>>,
  bundleDigest: string,
  commitMillis: number,
  seed: string,
) =>
  describe(repository, { files, bundle: Schema.decodeUnknownSync(BundleDigest)(bundleDigest) }).pipe(
    Effect.provideService(Clock.Clock, frozenClock(commitMillis)),
    Effect.provideService(Random.Random, seededRandom(seed)),
  )

// ── Source positions ─────────────────────────────────────────────────────────

interface SourceIndex {
  readonly sources: ReadonlyArray<string>
  /** Per generated line: [generated column, source index, source line, source column] per mapped segment. */
  readonly lines: ReadonlyArray<ReadonlyArray<readonly [number, number, number, number]>>
}

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
const DIGITS: ReadonlyArray<number> = (() => {
  const table = new Array<number>(128).fill(-1)
  for (let i = 0; i < BASE64.length; i++) table[BASE64.charCodeAt(i)] = i
  return table
})()

/** Decodes a source map's VLQ `mappings`. Each segment keeps its generated column and its original position. */
function indexSourceMap(map: { readonly sources: ReadonlyArray<string>; readonly mappings: string }): SourceIndex {
  const text = map.mappings
  let at = 0
  const vlq = (): number => {
    let result = 0
    let shift = 0
    for (;;) {
      const digit = DIGITS[text.charCodeAt(at++)] ?? 0
      result += (digit & 31) * 2 ** shift
      shift += 5
      if ((digit & 32) === 0) break
    }
    return result % 2 === 1 ? -Math.floor(result / 2) : Math.floor(result / 2)
  }
  const lines: Array<Array<readonly [number, number, number, number]>> = []
  let source = 0
  let sourceLine = 0
  let sourceColumn = 0
  while (at <= text.length) {
    const line: Array<readonly [number, number, number, number]> = []
    let generatedColumn = 0
    while (at < text.length && text[at] !== ";") {
      if (text[at] === ",") {
        at++
        continue
      }
      generatedColumn += vlq()
      if (at < text.length && text[at] !== "," && text[at] !== ";") {
        source += vlq()
        sourceLine += vlq()
        sourceColumn += vlq()
        if (at < text.length && text[at] !== "," && text[at] !== ";") vlq()
        line.push([generatedColumn, source, sourceLine, sourceColumn])
      }
    }
    lines.push(line)
    at++
  }
  return { sources: map.sources, lines }
}

/** The inline map of this bundle: `//# sourceMappingURL=data:application/json;base64,…` at its end. */
function ownSourceIndex(bundleFile: string): SourceIndex {
  const text = readFileSync(bundleFile, "utf8")
  const marker = "sourceMappingURL=data:application/json;base64,"
  const at = text.lastIndexOf(marker)
  if (at === -1) return { sources: [], lines: [] }
  const encoded = text.slice(at + marker.length).split(/\s/, 1)[0] ?? ""
  const parsed = JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) as { sources: string[]; mappings: string }
  return indexSourceMap(parsed)
}

function positionIn(index: SourceIndex, line: number, column: number): { file: string; line: number; column: number } {
  const segments = index.lines[line - 1]
  if (segments === undefined) return { file: "<bundle>", line, column }
  // Last segment at or before the column.
  let found: readonly [number, number, number, number] | undefined
  for (const segment of segments) {
    if (segment[0] > column - 1) break
    found = segment
  }
  if (found === undefined) return { file: "<bundle>", line, column }
  return { file: index.sources[found[1]] ?? "<bundle>", line: found[2] + 1, column: found[3] + 1 }
}

/**
 * Runs `run` with V8's stack formatting replaced, so frames inside this bundle name their original file and line.
 * Pipeline's `captureSource` reads `new Error().stack`; this makes what it reads independent of the bundle's path.
 */
async function withSourcePositions<A>(run: () => Promise<A>): Promise<A> {
  const bundleFile = fileURLToPath(import.meta.url)
  let index: SourceIndex | undefined
  const previous = Error.prepareStackTrace
  const previousLimit = Error.stackTraceLimit
  Error.stackTraceLimit = 100
  Error.prepareStackTrace = (error, sites) => {
    const lines = [`${error.name}: ${error.message}`]
    for (const site of sites) {
      const name = site.getFunctionName() ?? "<anonymous>"
      const file = site.getFileName()
      if (file === undefined || file === null) {
        lines.push(`    at ${name} (native)`)
        continue
      }
      const bare = file.startsWith("file://") ? fileURLToPath(file) : file
      if (bare === bundleFile) {
        index ??= ownSourceIndex(bundleFile)
        const at = positionIn(index, site.getLineNumber() ?? 0, site.getColumnNumber() ?? 0)
        lines.push(`    at ${name} (${at.file}:${at.line}:${at.column})`)
      } else {
        lines.push(`    at ${name} (${file}:${site.getLineNumber() ?? 0}:${site.getColumnNumber() ?? 0})`)
      }
    }
    return lines.join("\n")
  }
  try {
    return await run()
  } finally {
    Error.prepareStackTrace = previous
    Error.stackTraceLimit = previousLimit
  }
}

// ── Outcomes ─────────────────────────────────────────────────────────────────

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** Problems from a failed describe. A defect in user code is reported as one problem with its message. */
function problemsOf(cause: Cause.Cause<unknown>): ReadonlyArray<Problem> {
  if (Cause.hasInterruptsOnly(cause)) return [{ file: "plan", line: 0, message: "evaluation was interrupted" }]
  const failure = Cause.findFail(cause)
  if (failure._tag === "Success" && failure.success.error instanceof PlanInvalid) return failure.success.error.problems
  if (failure._tag === "Success") return [{ file: "plan", line: 0, message: messageOf(failure.success.error) }]
  return [{ file: "plan", line: 0, message: `ci/index.ts threw: ${messageOf(Cause.squash(cause))}` }]
}

/**
 * Encodes a value with a step's schema. The pipeline types a step's schema as `Schema.Constraint`, which leaves its encoding
 * services `unknown`. A step's schema is built from plain schemas and needs none, so the effect runs with its requirement
 * narrowed to nothing.
 */
const encodeWith = (schema: Schema.Constraint, value: unknown) =>
  Effect.runPromiseExit(Schema.encodeUnknownEffect(schema)(value) as Effect.Effect<unknown, Schema.SchemaError>)

/** Canonical plan bytes as text, then the digest decodePlan computes from them. */
const planText = (plan: typeof Plan.Type): string => canonicalJson(Schema.encodeSync(Plan)(plan))

// ── Host ─────────────────────────────────────────────────────────────────────

async function evaluateOnce(repository: Repository, files: Readonly<Record<string, string>>, request: EvaluateRequest): Promise<EvaluateResult> {
  const exit = await withSourcePositions(() =>
    Effect.runPromiseExit(describeFrozen(repository, files, request.bundleDigest, request.commitMillis, request.seed)),
  )
  if (Exit.isFailure(exit)) return { ok: false, problems: problemsOf(exit.cause) }
  try {
    return { ok: true, plan: planText(exit.value.plan) }
  } catch (error) {
    // A value of the wrong type, which the type checker would have refused. Its path says which job it is in.
    const text = error instanceof Error ? error.message : String(error)
    const at = /\["pipelines"\]\[(\d+)\]\["jobs"\]\[(\d+)\](.*)/.exec(text)
    const job = at === null ? undefined : exit.value.plan.pipelines[Number(at[1])]?.jobs[Number(at[2])]
    return { ok: false, problems: [{ ...(job?.source ?? { file: "ci/index.ts", line: 0 }), message: job === undefined ? text.slice(0, 500) : `job "${job.id}": ${at?.[3] ?? ""}: ${text.split("\n")[0]}` }] }
  }
}

function jobContext(
  context: ProgramRequest["context"],
  emit: (event: ChildEvent) => void,
  secrets: Readonly<Record<string, string>>,
  oidc: ProgramRequest["oidc"] | string,
): JobContextService {
  return {
    repository: context.repository,
    sha: context.sha,
    attempt: context.attempt,
    deploymentId: context.deploymentId === null ? Option.none() : Option.some(context.deploymentId),
    secret: (name) => {
      const value = secrets[name]
      return value === undefined ? Effect.fail(new SecretUnavailable({ name })) : Effect.succeed(Redacted.make(value))
    },
    oidcToken: (audience) => {
      if (typeof oidc === "string") return Effect.fail(new OidcUnavailable({ reason: oidc }))
      if (oidc === undefined) return Effect.fail(new OidcUnavailable({ reason: "OIDC tokens are not configured for this job" }))
      return Effect.tryPromise({
        try: async () => {
          const response = await fetch(oidc.url, {
            method: "POST",
            headers: {
              authorization: `Bearer ${oidc.token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ audience }),
          })
          if (!response.ok) {
            const detail = await response.text().catch(() => "")
            throw new OidcUnavailable({
              reason: detail === "" ? `OIDC token request failed with HTTP ${response.status}` : `OIDC token request failed (${response.status}): ${detail}`,
            })
          }
          const parsed = (await response.json()) as { readonly token?: unknown }
          if (typeof parsed.token !== "string" || parsed.token === "") {
            throw new OidcUnavailable({ reason: "OIDC token response did not contain a token" })
          }
          return parsed.token
        },
        catch: (error) => (error instanceof OidcUnavailable ? error : new OidcUnavailable({ reason: messageOf(error) })),
      })
    },
    annotate: (annotation) =>
      Effect.sync(() => emit({ _tag: "Annotation", level: annotation.level, file: annotation.file, line: annotation.line, message: annotation.message })),
    summary: (markdown) => Effect.sync(() => emit({ _tag: "Summary", markdown })),
  }
}

const failed = (tag: string, message: string, data?: unknown): ProgramResult =>
  data === undefined ? { ok: false, tag, message } : { ok: false, tag, message, data }

async function programStep(
  repository: Repository,
  files: Readonly<Record<string, string>>,
  request: ProgramRequest,
  emit: (event: ChildEvent) => void,
  signal: AbortSignal,
): Promise<ProgramResult> {
  const described = await withSourcePositions(() =>
    Effect.runPromiseExit(describeFrozen(repository, files, request.bundleDigest, request.commitMillis, request.seed)),
  )
  if (Exit.isFailure(described)) return failed("PlanInvalid", problemsOf(described.cause).map((p) => p.message).join("; "))
  const decoded = await Effect.runPromiseExit(decodePlan(new TextEncoder().encode(planText(described.value.plan))))
  if (Exit.isFailure(decoded)) return failed("PlanInvalid", problemsOf(decoded.cause).map((p) => p.message).join("; "))
  const actual = Schema.decodeUnknownSync(PlanDigest)(decoded.value.digest)
  if (actual !== Schema.decodeUnknownSync(PlanDigest)(request.planDigest)) {
    return failed("PlanDrift", `the bundle plans ${actual}, not ${request.planDigest}`, { expected: request.planDigest, actual })
  }

  const record: ProgramRecord | undefined = described.value.programs.get(request.step)
  if (record === undefined) return failed("UnknownStep", `the plan has no program step "${request.step}"`)
  if (record.kind !== "run") return failed("UnknownStep", `"${request.step}" is not a Step.run program`)
  const program = record.execute(request.input).pipe(
    Effect.provide(NodeServices.layer),
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(JobContext, jobContext(request.context, emit, request.secrets, request.oidc)),
    Effect.scoped,
  )
  return outcomeOf(record, request.step, await Effect.runPromiseExit(program, { signal }), signal)
}

/** Encode a program's success or typed failure the same way for both hosts. A defect keeps its message only. */
async function outcomeOf(
  record: ProgramRecord,
  step: string,
  exit: Exit.Exit<unknown, unknown>,
  signal?: AbortSignal,
): Promise<ProgramResult> {
  if (Exit.isSuccess(exit)) {
    const encoded = await encodeWith(record.successSchema, exit.value)
    if (Exit.isFailure(encoded)) return failed("OutputInvalid", `step "${step}" returned a value its success schema does not encode`)
    return { ok: true, value: encoded.value }
  }
  if (signal?.aborted === true || Cause.hasInterruptsOnly(exit.cause)) return failed("Interrupted", "the step was interrupted")
  const typed = Cause.findFail(exit.cause)
  if (typed._tag === "Success") {
    const error = typed.success.error
    const tag = typeof error === "object" && error !== null && "_tag" in error && typeof error._tag === "string" ? error._tag : "Error"
    const message = messageOf(error)
    const data = await encodeWith(record.errorSchema, error)
    return failed(tag, message === "" ? tag : message, Exit.isSuccess(data) ? data.value : undefined)
  }
  // A defect: its message only. The stack is not reported; it names files that do not exist outside the sandbox.
  return failed("Defect", messageOf(Cause.squash(exit.cause)))
}

/**
 * A `Job.compute` in a Dynamic Worker. Only `ComputeServices` are provided; the Worker's `globalOutbound: null` refuses network
 * even to a body that asks for it, and `JobContext.secret` always fails because there are none.
 */
async function computeStep(
  repository: Repository,
  files: Readonly<Record<string, string>>,
  request: ComputeRequest,
): Promise<ProgramResult> {
  // No plan-digest check here, unlike a machine's Program step: a Worker has no file system for the source map, so
  // the plan's source positions (part of its digest) cannot be rebuilt. The bundle was fetched by the digest the plan
  // pins, so it is the code the plan was made from, and the program is found by its step id.
  const described = await Effect.runPromiseExit(describeFrozen(repository, files, request.bundleDigest, request.commitMillis, request.seed))
  if (Exit.isFailure(described)) return failed("PlanInvalid", problemsOf(described.cause).map((p) => p.message).join("; "))
  const record: ProgramRecord | undefined = described.value.programs.get(request.step)
  if (record === undefined) return failed("UnknownStep", `the plan has no program step "${request.step}"`)
  if (record.kind !== "compute") return failed("UnknownStep", `"${request.step}" is not a Job.compute program`)
  const program = record.execute(request.input).pipe(
    // The client exists so a body that asks for one compiles and runs; `globalOutbound: null` is what refuses the call.
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(JobContext, jobContext(request.context, () => undefined, {}, "OIDC tokens are not available in Job.compute isolates")),
    Effect.scoped,
  )
  return outcomeOf(record, request.step, await Effect.runPromiseExit(program))
}

/**
 * The host exported from the bundle. `ci/index.ts` supplies the repository; `files` are the contents of its `reads`, embedded
 * by the runner when it built this bundle. The host reads nothing else: an evaluation and a Program step see the same bytes.
 */
export function makeHost(repository: Repository, files: Readonly<Record<string, string>>): Host {
  return {
    reads: () => [...repository.reads],
    evaluate: (request) => evaluateOnce(repository, files, request),
    program: (request, emit, signal) => programStep(repository, files, request, emit, signal),
    compute: (request) => computeStep(repository, files, request),
  }
}
