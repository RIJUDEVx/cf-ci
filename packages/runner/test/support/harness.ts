import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import * as Schema from "effect/Schema"
import { ClaimReply, SyncRequest } from "@cf-ci/plan"
import type { Plane } from "./plane.ts"

type WireEvent = (typeof SyncRequest.Type)["events"][number]

/** The runner under test: from source, or `CF_CI_TEST_MAIN` (the built `dist/runner.mjs`, to test the single file). */
const MAIN = process.env["CF_CI_TEST_MAIN"] ?? resolve(dirname(fileURLToPath(import.meta.url)), "../../src/main.ts")
export const CLAIM_TOKEN = "claim-token-secret-7f3a"

/** A Shell step with an always-true `when`. */
export function shell(id: string, script: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { _tag: "Shell", id, script, args: [], when: literal(true), ...extra }
}

export const literal = (value: unknown): Record<string, unknown> => ({ _tag: "Literal", value })

/** A PlanJob literal that the schema accepts. */
export function job(steps: ReadonlyArray<Record<string, unknown>>, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "build",
    effect: { _tag: "Restartable", infrastructureRetries: 2, failureRetries: 0, retryTags: [], backoffMillis: 1000 },
    needs: [],
    when: literal(true),
    host: "sandbox",
    nestedContainers: false,
    pool: "default",
    image: { _tag: "Host" },
    machine: { cpu: 1, memoryMiB: 512, diskMiB: 1024 },
    checkout: { _tag: "None" },
    services: [],
    remoteCache: [],
    caches: [],
    secrets: [],
    env: {},
    network: { _tag: "Open" },
    github: {},
    privileged: false,
    continueOnError: false,
    timeoutMillis: 60_000,
    steps,
    source: { file: "ci/index.ts", line: 1 },
    ...extra,
  }
}

/** A decoded ClaimReply. `input` holds the plain JSON fields; everything the schema brands is filled in here. */
export function claim(input: Record<string, unknown>): typeof ClaimReply.Type {
  return Schema.decodeUnknownSync(ClaimReply)({
    leaseToken: "lease-token-9c1e",
    leaseMillis: 3000,
    plan: "plan-digest-1",
    bundle: "bundle-digest-1",
    values: {},
    env: {},
    redact: [],
    caches: [],
    ...input,
  })
}

export interface RunnerProcess {
  readonly child: ChildProcess
  readonly exit: Promise<{ readonly code: number | null; readonly stderr: string }>
}

/** Starts the runner as its own process, with a clean environment that only the test sets. */
export function startRunner(plane: Plane, extra: Record<string, string>): RunnerProcess {
  const child = spawn(process.execPath, [MAIN], {
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: process.env["HOME"] ?? tmpdir(),
      CF_CI_URL: plane.url,
      CF_CI_CLAIM_TOKEN: CLAIM_TOKEN,
      ...extra,
    },
    stdio: ["ignore", "ignore", "pipe"],
  })
  let stderr = ""
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8")
  })
  const exit = new Promise<{ code: number | null; stderr: string }>((resolve) => {
    child.once("close", (code) => resolve({ code, stderr }))
  })
  return { child, exit }
}

/** A fresh directory for one test: workdir, spool, stats. */
export function sandboxDir(): string {
  return mkdtempSync(join(tmpdir(), "cf-ci-test-"))
}

/**
 * The text of one step's stream, in order. `offset` is a raw byte offset, and `data` is already redacted, so a
 * reader cannot recompute raw lengths: this checks only that offsets never go backwards. Gaps are caught by
 * tests that compare the exact text.
 */
export function streamText(events: ReadonlyArray<WireEvent>, step: string, fd: "stdout" | "stderr"): string {
  let text = ""
  let last = -1
  for (const event of events) {
    if (event._tag !== "Log" || event.step !== step || event.fd !== fd) continue
    if (event.offset <= last) throw new Error(`offset ${event.offset} does not advance past ${last} in ${step}/${fd}`)
    text += event.data
    last = event.offset
  }
  return text
}

/** Everything an observer of the wire can read, joined: log data, summaries, outcomes, reports. */
export function allData(events: ReadonlyArray<WireEvent>): string {
  return events.map((event) => JSON.stringify(event)).join("\n")
}

/** Polls until `predicate` holds. Fails the test after `timeoutMillis`. */
export async function waitUntil(predicate: () => boolean, timeoutMillis = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMillis
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitUntil: timed out")
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

/** Runs git in `dir` with a fixed identity, so commits work on any machine. */
export function gitIn(dir: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  })
}

/** A git repository with one commit. Returns its directory and that commit's sha. */
export function gitFixture(files: Record<string, string>): { dir: string; sha: string } {
  const dir = mkdtempSync(join(tmpdir(), "cf-ci-repo-"))
  gitIn(dir, ["init", "--quiet", "-b", "main"])
  gitIn(dir, ["config", "uploadpack.allowAnySHA1InWant", "true"])
  commitFiles(dir, files)
  return { dir, sha: gitIn(dir, ["rev-parse", "HEAD"]).trim() }
}

/** Writes `files` into `dir` and commits them. Returns the new commit's sha. */
export function commitFiles(dir: string, files: Record<string, string>): string {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), content)
  }
  gitIn(dir, ["add", "-A"])
  gitIn(dir, ["commit", "--quiet", "-m", "fixture"])
  return gitIn(dir, ["rev-parse", "HEAD"]).trim()
}
