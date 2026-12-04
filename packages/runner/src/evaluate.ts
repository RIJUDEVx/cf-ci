import { randomUUID } from "node:crypto"
import { existsSync, lstatSync } from "node:fs"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Schema from "effect/Schema"
import { BundleDigest, decodePlan, PlanInvalid, type PlanDigest, type EvaluateResult } from "@cf-ci/plan"
import { bundleTree, digestOf, installDependencies, toolEnvironment, type Problem } from "./bundle.ts"
import { checkout } from "./checkout.ts"
import type { Config } from "./config.ts"
import { EXIT } from "./exit.ts"
import { readDeclaredReads } from "./reads.ts"
import { Redactor } from "./redact.ts"
import { Spool } from "./spool.ts"
import { runChild } from "./spawn-child.ts"
import { claimEvaluate, postEvaluateResult } from "./wire.ts"

/** The evaluator's wall-clock limit and output cap. Evaluation is pure: no network, no environment, no token. */
const EVALUATE_TIMEOUT_MILLIS = 60_000
const EVALUATE_OUTPUT_LIMIT_BYTES = 4 * 1024 * 1024
/** Dependency installs of `ci/` get a longer limit: they fetch, and nothing they do is user code. */
const INSTALL_TIMEOUT_MILLIS = 5 * 60_000

export interface EvaluateOptions {
  /** The checkout at the commit being evaluated. */
  readonly tree: string
  /** Where the shared packages resolve from (`CF_CI_HOME`). */
  readonly home: string
  /** Scratch for the bundles and the children's requests. Nothing is written into `tree` except `ci/`'s installed packages. */
  readonly scratch: string
  readonly commitMillis: number
  readonly seed: string
  readonly timeoutMillis?: number
  readonly outputLimitBytes?: number
}

export type EvaluateOutcome =
  | {
      readonly ok: true
      readonly plan: Uint8Array
      readonly planDigest: PlanDigest
      readonly bundle: Uint8Array
      readonly bundleDigest: BundleDigest
      /** The declared `reads`, sorted. The bundle embeds their contents. */
      readonly reads: ReadonlyArray<string>
    }
  | { readonly ok: false; readonly problems: ReadonlyArray<Problem> }

interface Limits {
  readonly scratch: string
  readonly commitMillis: number
  readonly seed: string
  readonly timeoutMillis: number
  readonly outputLimitBytes: number
}

/**
 * Evaluates the tree: installs `ci/`'s pinned dependencies, learns the repository's `reads` from a first bundle, embeds their
 * contents in the bundle (rebuilding only when there are reads), and runs `describe` in a child with the frozen clock and
 * random. The plan is validated with decodePlan before it is returned. The same tree, commit time and seed give the same
 * bytes, whatever directory the tree lives in.
 */
export async function evaluateTree(options: EvaluateOptions): Promise<EvaluateOutcome> {
  const ci = join(options.tree, "ci")
  if (existsSync(ci) && lstatSync(ci).isSymbolicLink()) return { ok: false, problems: [{ file: "ci", line: 0, message: "ci is a symbolic link" }] }

  const installed = await installDependencies(ci, { env: toolEnvironment(process.env), timeoutMillis: INSTALL_TIMEOUT_MILLIS })
  if (installed.length > 0) return { ok: false, problems: installed }

  const limits: Limits = {
    scratch: options.scratch,
    commitMillis: options.commitMillis,
    seed: options.seed,
    timeoutMillis: options.timeoutMillis ?? EVALUATE_TIMEOUT_MILLIS,
    outputLimitBytes: options.outputLimitBytes ?? EVALUATE_OUTPUT_LIMIT_BYTES,
  }

  // First bundle: it embeds nothing, and the `reads` op runs no describe, so it needs no file contents.
  const learning = await bundleTree({ tree: options.tree, home: options.home, scratch: options.scratch, files: {} })
  if (Array.isArray(learning)) return { ok: false, problems: learning }
  const learned = await learnReads(await writeBundle(learning, options.scratch), limits)
  if (!learned.ok) return { ok: false, problems: learned.problems }

  const reads = [...learned.reads].sort()
  const read = await readDeclaredReads(options.tree, reads)
  if (read.problems.length > 0) return { ok: false, problems: read.problems }

  // Second bundle, with the contents embedded. No reads means nothing to embed: the first bundle is the bundle.
  const built = reads.length === 0 ? learning : await bundleTree({ tree: options.tree, home: options.home, scratch: options.scratch, files: read.files })
  if (Array.isArray(built)) return { ok: false, problems: built }
  const bundleDigest = digestOf(built)
  const bundlePath = await writeBundle(built, options.scratch)

  const planned = await runEvaluation(bundlePath, bundleDigest, limits)
  if (!planned.ok) return planned

  const decoded = await Effect.runPromiseExit(decodePlan(planned.plan))
  if (Exit.isFailure(decoded)) {
    const error = Cause.squash(decoded.cause)
    const problems = error instanceof PlanInvalid ? error.problems : [{ file: "plan", line: 0, message: messageOf(error) }]
    return { ok: false, problems }
  }
  return {
    ok: true,
    plan: planned.plan,
    planDigest: decoded.value.digest,
    bundle: built,
    bundleDigest: Schema.decodeUnknownSync(BundleDigest)(bundleDigest),
    reads,
  }
}

async function writeBundle(bytes: Uint8Array, scratch: string): Promise<string> {
  const path = join(scratch, `bundle-${digestOf(bytes)}.mjs`)
  await writeFile(path, bytes)
  return path
}

type Learned = { readonly ok: true; readonly reads: ReadonlyArray<string> } | { readonly ok: false; readonly problems: Problem[] }

/** Asks the bundle which `reads` it declares, under the frozen services. */
async function learnReads(bundlePath: string, limits: Limits): Promise<Learned> {
  const result = await runChildOnce({ op: "reads", bundle: bundlePath, commitMillis: limits.commitMillis, seed: limits.seed }, limits)
  if (!result.ok) return result
  const reads = result.value["reads"]
  if (result.value["ok"] === true && Array.isArray(reads) && reads.every((name) => typeof name === "string")) return { ok: true, reads }
  if (result.value["ok"] === false) return { ok: false, problems: problemsFrom(result.value) }
  return { ok: false, problems: [{ file: "ci/index.ts", line: 0, message: "evaluation did not report its reads" }] }
}

/** Runs the evaluate child on the bundle and reads its one Result line. Returns the canonical plan bytes, or the problems. */
async function runEvaluation(bundlePath: string, bundleDigest: string, limits: Limits): Promise<{ ok: true; plan: Uint8Array } | { ok: false; problems: Problem[] }> {
  const result = await runChildOnce({ op: "evaluate", bundle: bundlePath, bundleDigest, commitMillis: limits.commitMillis, seed: limits.seed }, limits)
  if (!result.ok) return result
  if (result.value["ok"] === true && typeof result.value["plan"] === "string") return { ok: true, plan: new TextEncoder().encode(result.value["plan"]) }
  if (result.value["ok"] === false) return { ok: false, problems: problemsFrom(result.value) }
  return { ok: false, problems: [{ file: "ci/index.ts", line: 0, message: "evaluation did not report a plan" }] }
}

type ChildOutcome = { readonly ok: true; readonly value: Readonly<Record<string, unknown>> } | { readonly ok: false; readonly problems: Problem[] }

/**
 * Runs one child under the evaluator's limits. Its last Result line is its answer; anything else it wrote is ignored. A child
 * that times out, writes past its cap, or ends without a Result is a problem.
 */
async function runChildOnce(request: object, limits: Limits): Promise<ChildOutcome> {
  const lines: string[] = []
  let stderrTail = ""
  const outcome = await runChild({
    stdin: JSON.stringify(request),
    // The child inherits nothing: no PATH, no token, no secret. Node needs none of it.
    env: {},
    cwd: limits.scratch,
    timeoutMillis: limits.timeoutMillis,
    outputLimitBytes: limits.outputLimitBytes,
    onStdout: () => undefined,
    onStderr: (chunk) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2048)
    },
    onLine: (line) => {
      lines.push(line)
    },
  })

  if (outcome.timedOut) return { ok: false, problems: [{ file: "ci/index.ts", line: 0, message: `evaluation exceeded ${limits.timeoutMillis / 1000} s` }] }
  if (outcome.overLimit) return { ok: false, problems: [{ file: "ci/index.ts", line: 0, message: `evaluation wrote more than ${limits.outputLimitBytes} bytes` }] }

  for (let index = lines.length - 1; index >= 0; index--) {
    const parsed = parseObject(lines[index] ?? "")
    if (parsed !== undefined && parsed["_tag"] === "Result") return { ok: true, value: parsed }
  }
  const how = outcome.code === null ? `signal ${outcome.signal ?? "unknown"}` : `exit ${outcome.code}`
  // Node prints the error, then a stack, then its version: the error is the line worth showing.
  const said = stderrTail.trim().split("\n")
  const hint = said.find((line) => /^\w*Error\b/.test(line)) ?? said.at(-1) ?? ""
  return { ok: false, problems: [{ file: "ci/index.ts", line: 0, message: `evaluation ended without a result (${how})${hint === "" ? "" : `: ${hint.slice(0, 300)}`}` }] }
}

function problemsFrom(parsed: Readonly<Record<string, unknown>>): Problem[] {
  const problems = parsed["problems"]
  if (Array.isArray(problems)) {
    return problems.flatMap((item): Problem[] => {
      if (typeof item !== "object" || item === null) return []
      const record = item as Readonly<Record<string, unknown>>
      if (typeof record["file"] !== "string" || typeof record["line"] !== "number" || typeof record["message"] !== "string") return []
      return [{ file: record["file"], line: record["line"], message: record["message"] }]
    })
  }
  const message = typeof parsed["message"] === "string" ? parsed["message"] : "evaluation failed"
  return [{ file: "ci/index.ts", line: 0, message }]
}

function parseObject(line: string): Readonly<Record<string, unknown>> | undefined {
  try {
    const value = JSON.parse(line) as unknown
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Readonly<Record<string, unknown>>) : undefined
  } catch {
    return undefined
  }
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 500)

/**
 * `CF_CI_MODE=evaluate`: claims the evaluation, checks out the commit, evaluates it, and posts the plan, bundle and reads (or the
 * problems) under the lease. Exit 0 once the result is accepted; 9 if another runner holds the claim.
 */
export async function evaluateMain(config: Config): Promise<number> {
  const claim = await claimEvaluate(config.url, config.claimToken, randomUUID(), Date.now())
  const scratch = config.spoolDir ?? (await mkdtemp(join(tmpdir(), "cf-ci-eval-")))
  await mkdir(scratch, { recursive: true })
  await mkdir(config.workdir, { recursive: true })

  let body: EvaluateResult
  const redactor = new Redactor([claim.leaseToken])
  const spool = await Spool.open(join(scratch, "checkout.jsonl"), () => undefined)
  try {
    await checkout({
      workdir: config.workdir,
      url: claim.checkout.url,
      sha: claim.checkout.sha,
      depth: claim.checkout.depth,
      lease: claim.leaseToken,
      redactor,
      spool,
      signal: new AbortController().signal,
    })
    const outcome = await evaluateTree({ tree: config.workdir, home: config.home, scratch, commitMillis: claim.commitMillis, seed: claim.seed })
    body = outcome.ok
      ? { planBase64: Buffer.from(outcome.plan).toString("base64"), bundleBase64: Buffer.from(outcome.bundle).toString("base64"), reads: [...outcome.reads] }
      : { problems: outcome.problems }
  } catch (error) {
    body = { problems: [{ file: "checkout", line: 0, message: redactor.text(messageOf(error)) }] }
  } finally {
    await spool.close()
  }

  await postEvaluateResult(config.url, claim.leaseToken, body)
  if (config.spoolDir === undefined) await rm(scratch, { recursive: true, force: true })
  return EXIT.ok
}
