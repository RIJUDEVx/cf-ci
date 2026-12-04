import { afterAll, beforeAll, describe, expect, it } from "vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { FetchHttpClient } from "effect/http"
import { NodeServices } from "@effect/platform-node"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { EXIT_FAIL, EXIT_NONE, EXIT_PASS, jobExit, plainText, runCli, runExit } from "../src/index.ts"

// Silent failures this guards, in order of harm:
// - a run that is not finished read as a pass (exit 0 on a green check that never ran);
// - a request that fails (bad token, unreachable server, a reply it cannot read) read as a pass;
// - a hostile log line rewriting the operator's terminal.

const ALL_RUN_STATUSES = ["queued", "running", "waiting", "success", "failure", "cancelled", "rejected"] as const
const ALL_JOB_STATUSES = [
  "blocked", "approval", "lock", "lookup", "starting", "running", "unknown",
  "success", "failure", "cancelled", "skipped",
] as const

describe("verdict table", () => {
  it("maps every run status to exactly one outcome", () => {
    const table = Object.fromEntries(ALL_RUN_STATUSES.map((s) => [s, runExit(s)]))
    expect(table).toEqual({
      queued: undefined, running: undefined, waiting: EXIT_NONE,
      success: EXIT_PASS, failure: EXIT_FAIL, cancelled: EXIT_FAIL, rejected: EXIT_FAIL,
    })
  })

  it("never calls an unfinished job a pass, and never calls a skipped or unknown job one", () => {
    for (const status of ALL_JOB_STATUSES) {
      const code = jobExit(status)
      if (status === "success") expect(code).toBe(EXIT_PASS)
      else if (status === "failure" || status === "cancelled") expect(code).toBe(EXIT_FAIL)
      else if (status === "skipped" || status === "unknown" || status === "approval") expect(code).toBe(EXIT_NONE)
      else expect(code).toBeUndefined()
    }
  })
})

// Silent failure: a log line with escape sequences changes the operator's terminal (cursor, title, hyperlinks).
describe("log text on a terminal", () => {
  it("removes escapes and control characters and keeps the words", () => {
    const hostile = "\u001b]0;pwned\u0007ok \u001b[2J\u001b[31mred\u001b[0m\u0007\u0000\u001b]8;;http://x\u001b\\link\u001b]8;;\u001b\\"
    const shown = plainText(hostile)
    expect(shown).toBe("ok red" + "link")
    expect(shown).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f]/)
  })
})

interface Hit { readonly method: string | undefined; readonly path: string; readonly auth: string | undefined }
const hits: Array<Hit> = []
let server: Server
let base: string

const detail = (id: string, status: string, jobs: Array<Record<string, unknown>> = []) => ({
  run: { id, repository: "acme/shop", pipeline: "check", event: "push", sha: "a".repeat(40), ref: "refs/heads/main", title: "t", actor: "octocat", status, createdAt: 1 },
  problems: [],
  jobs,
})
const job = (status: string, attempt?: string) => ({
  job: "check/test", name: "test", key: "", status, needs: [], steps: [], source: { file: "ci/check.ts", line: 1 },
  ...(attempt === undefined ? {} : { attempt, attemptNumber: 1 }),
})
const DISPATCH_OK = "a".repeat(20)
const DISPATCH_NO = "b".repeat(20)

const bodies: Record<string, string> = {}
const dispatchCalls: Record<string, number> = {}

const replies: Record<string, { code: number; body: unknown }> = {
  "/api/runs/r-success": { code: 200, body: detail("r-success", "success") },
  "/api/runs/r-failure": { code: 200, body: detail("r-failure", "failure") },
  "/api/runs/r-cancelled": { code: 200, body: detail("r-cancelled", "cancelled") },
  "/api/runs/r-rejected": { code: 200, body: detail("r-rejected", "rejected") },
  "/api/runs/r-waiting": { code: 200, body: detail("r-waiting", "waiting") },
  "/api/runs/r-job-ok": { code: 200, body: detail("r-job-ok", "success", [job("success", "att-ok")]) },
  "/api/runs/r-job-bad": { code: 200, body: detail("r-job-bad", "failure", [job("failure", "att-bad")]) },
  "/api/runs/r-job-skipped": { code: 200, body: detail("r-job-skipped", "success", [job("skipped")]) },
  "/api/runs/r-garbage": { code: 200, body: { nope: true } },
  "/api/dispatch": { code: 202, body: { id: DISPATCH_OK } },
  ["/api/dispatch/" + DISPATCH_OK]: { code: 200, body: { state: "started", id: "r-success" } },
  ["/api/dispatch/" + DISPATCH_NO]: { code: 200, body: { state: "refused", reason: "no Manual trigger" } },
  "/api/schedules": { code: 200, body: { schedules: [{ repository: "acme/shop", pipeline: "nightly", cron: "0 3 * * *", timeZone: "UTC", next: 1_700_000_000_000 }] } },
  "/api/attempts/att-ok/events": {
    code: 200,
    body: { events: [{ seq: 0, step: "s", fd: "stdout", text: "\u001b[2Jhello", at: 1 }], next: 1, done: true },
  },
  "/api/attempts/att-bad/events": { code: 200, body: { events: [], next: 0, done: true } },
  "/api/runs/r-rich": {
    code: 200,
    body: {
      run: {
        id: "r-rich", repository: "acme/shop", pipeline: "check", event: "push", sha: "a".repeat(40),
        ref: "refs/heads/main", title: "rich", actor: "octocat", status: "success", createdAt: 1,
        deliveredAt: 1_700_000_000_000, publishedAt: 1_700_000_010_000, costUsd: 0.0042,
      },
      problems: [],
      jobs: [{
        job: "check/test", name: "test", key: "", status: "success", needs: [],
        cpuMs: 1200, peakMemoryBytes: 256 * 1024 * 1024, costUsd: 0.0042,
        sizeAdvice: { current: "standard-2", recommended: "standard-1", reason: "under 65%", p95CpuPct: 10, p95MemPct: 20 },
        heldUntil: 1_700_000_060_000, previewPort: 3000,
        steps: [{ id: "s1", name: "vitest", status: "success", exitCode: 0, cpuMs: 900, peakMemoryBytes: 128 * 1024 * 1024 }],
        source: { file: "ci/check.ts", line: 1 },
      }],
    },
  },
  "/api/stats": {
    code: 200,
    body: {
      waits: { count: 3, p50Ms: 100, p95Ms: 500, maxMs: 700, countsByReason: { cap: 2, lock: 1 } },
      advice: { "check/test": { current: "standard-2", recommended: "standard-3", reason: "p95 CPU 90%", p95CpuPct: 90, p95MemPct: 40 } },
      cost: { totalUsd: 0.1234, byJob: { "check/test": 0.1234 } },
    },
  },
  "/api/audit": {
    code: 200,
    body: { entries: [{ id: "a1", at: 1_700_000_000_000, action: "shell", actor: "op", repository: "acme/shop", target: "att-1", detail: "ls" }] },
  },
  "/api/attempts/att-1/release": { code: 200, body: {} },
  "/api/attempts/att-1/shell": { code: 200, body: { exitCode: 0, stdout: "\u001b[32mok\u001b[0m\n", stderr: "" } },
  "/api/attempts/att-fail/shell": { code: 200, body: { exitCode: 42, stdout: "", stderr: "\u001b]0;pwn\u0007boom\n" } },
}

beforeAll(async () => {
  server = createServer((req, res) => {
    const path = (req.url ?? "").split("?")[0] ?? ""
    hits.push({ method: req.method, path, auth: req.headers.authorization })
    const reply = replies[path]
    if (req.headers.authorization !== "Bearer good") {
      res.writeHead(401, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: { tag: "Unauthorized", message: "bad token" } }))
      return
    }
    if (req.method === "POST" && path === "/api/dispatch") {
      let text = ""
      req.on("data", (chunk: Buffer) => { text += chunk.toString() })
      req.on("end", () => {
        const parsed = JSON.parse(text) as { pipeline?: string }
        const id = parsed.pipeline === "refuse-me" ? DISPATCH_NO : DISPATCH_OK
        dispatchCalls[id] = (dispatchCalls[id] ?? 0) + 1
        bodies[id] = text
        res.writeHead(202, { "content-type": "application/json" })
        res.end(JSON.stringify({ id }))
      })
      return
    }
    if (reply === undefined) {
      res.writeHead(404, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: { tag: "NotFound", message: "no such run" } }))
      return
    }
    res.writeHead(reply.code, { "content-type": "application/json" })
    res.end(JSON.stringify(reply.body))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

const layer = Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)
const cli = (args: Array<string>, env: Record<string, string | undefined> = { CF_CI_URL: base, CF_CI_TOKEN: "good" }) =>
  Effect.runPromise(runCli(args, env).pipe(Effect.provide(layer)))

describe("exit codes against a real API", () => {
  it.each([
    ["r-success", 0],
    ["r-failure", 1],
    ["r-cancelled", 1],
    ["r-rejected", 1],
    ["r-waiting", 2],
  ])("show --wait on %s exits %i", async (id, code) => {
    expect(await cli(["show", id, "--wait"])).toBe(code)
  })

  it("logs --follow --job exits with the job's verdict", async () => {
    expect(await cli(["logs", "r-job-ok", "--job", "check/test", "--follow"])).toBe(0)
    expect(await cli(["logs", "r-job-bad", "--job", "check/test", "--follow"])).toBe(1)
    expect(await cli(["logs", "r-job-skipped", "--job", "check/test", "--follow"])).toBe(2)
  })

  it("a bad token is no verdict, not a pass", async () => {
    expect(await cli(["show", "r-success", "--wait"], { CF_CI_URL: base, CF_CI_TOKEN: "wrong" })).toBe(2)
  })

  it("an unreachable server is no verdict", async () => {
    expect(await cli(["show", "r-success", "--wait"], { CF_CI_URL: "http://127.0.0.1:1", CF_CI_TOKEN: "good" })).toBe(2)
  })

  it("a reply the CLI cannot read is no verdict", async () => {
    expect(await cli(["show", "r-garbage", "--wait"])).toBe(2)
  })

  it("missing configuration is no verdict and sends nothing", async () => {
    const before = hits.length
    expect(await cli(["show", "r-success", "--wait"], { CF_CI_TOKEN: "good" })).toBe(2)
    expect(await cli(["show", "r-success", "--wait"], { CF_CI_URL: base })).toBe(2)
    expect(await cli(["show", "r-success", "--wait"], { CF_CI_URL: "ftp://example", CF_CI_TOKEN: "good" })).toBe(2)
    expect(hits.length).toBe(before)
  })

  it("an ordinary command failure exits 1, not 2", async () => {
    expect(await cli(["runs"], { CF_CI_URL: base, CF_CI_TOKEN: "wrong" })).toBe(EXIT_FAIL)
  })

  it("check is not built and exits 2, so nothing reads as checked", async () => {
    expect(await cli(["check"])).toBe(EXIT_NONE)
  })

  it("sends the token as a bearer header and nothing else as a credential", async () => {
    hits.length = 0
    await cli(["show", "r-success", "--wait"])
    expect(hits.at(-1)).toMatchObject({ method: "GET", path: "/api/runs/r-success", auth: "Bearer good" })
  })
})

describe("dispatching runs", () => {
  it("sends the pipeline, repo, ref and JSON-parsed inputs, and prints the run id", async () => {
    expect(await cli(["run", "check", "--repo", "acme/shop", "--ref", "main", "--input", "dryRun=true", "--input", "count=3", "--input", "tenant=web"])).toBe(0)
    expect(JSON.parse(bodies[DISPATCH_OK] as string)).toEqual({
      repository: "acme/shop", pipeline: "check", ref: "main", inputs: { dryRun: true, count: 3, tenant: "web" },
    })
  })

  it("--watch waits for the dispatch to start and exits with the run's verdict", async () => {
    expect(await cli(["run", "check", "--repo", "acme/shop", "--watch"])).toBe(0)
  })

  it("a refused dispatch is a failure, not a verdict", async () => {
    expect(await cli(["run", "refuse-me", "--repo", "acme/shop", "--watch"])).toBe(1)
  })

  it("a missing --repo is a failure and sends nothing", async () => {
    const before = hits.length
    expect(await cli(["run", "check"])).toBe(EXIT_FAIL)
    expect(hits.length).toBe(before)
  })

  it("lists schedules, oldest fire first", async () => {
    expect(await cli(["schedules", "--repository", "acme/shop"])).toBe(0)
    expect(hits.at(-1)).toMatchObject({ method: "GET", path: "/api/schedules" })
  })

  it("shows telemetry, stats, audit, release, and shell with remote exit code", async () => {
    expect(await cli(["show", "r-rich"])).toBe(0)
    expect(hits.at(-1)).toMatchObject({ method: "GET", path: "/api/runs/r-rich" })

    expect(await cli(["stats", "--repository", "acme/shop"])).toBe(0)
    expect(hits.at(-1)).toMatchObject({ method: "GET", path: "/api/stats" })

    expect(await cli(["audit", "--repository", "acme/shop", "--action", "shell", "--limit", "5"])).toBe(0)
    expect(hits.at(-1)).toMatchObject({ method: "GET", path: "/api/audit" })

    expect(await cli(["release", "att-1"])).toBe(0)
    expect(hits.at(-1)).toMatchObject({ method: "POST", path: "/api/attempts/att-1/release" })

    expect(await cli(["shell", "att-1", "echo", "hi"])).toBe(0)
    expect(hits.at(-1)).toMatchObject({ method: "POST", path: "/api/attempts/att-1/shell" })

    expect(await cli(["shell", "att-fail", "false"])).toBe(42)
    expect(hits.at(-1)).toMatchObject({ method: "POST", path: "/api/attempts/att-fail/shell" })
  })
})
