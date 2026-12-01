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
  "/api/attempts/att-ok/events": {
    code: 200,
    body: { events: [{ seq: 0, step: "s", fd: "stdout", text: "\u001b[2Jhello", at: 1 }], next: 1, done: true },
  },
  "/api/attempts/att-bad/events": { code: 200, body: { events: [], next: 0, done: true } },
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
  ])("run --wait on %s exits %i", async (id, code) => {
    expect(await cli(["run", id, "--wait"])).toBe(code)
  })

  it("logs --follow --job exits with the job's verdict", async () => {
    expect(await cli(["logs", "r-job-ok", "--job", "check/test", "--follow"])).toBe(0)
    expect(await cli(["logs", "r-job-bad", "--job", "check/test", "--follow"])).toBe(1)
    expect(await cli(["logs", "r-job-skipped", "--job", "check/test", "--follow"])).toBe(2)
  })

  it("a bad token is no verdict, not a pass", async () => {
    expect(await cli(["run", "r-success", "--wait"], { CF_CI_URL: base, CF_CI_TOKEN: "wrong" })).toBe(2)
  })

  it("an unreachable server is no verdict", async () => {
    expect(await cli(["run", "r-success", "--wait"], { CF_CI_URL: "http://127.0.0.1:1", CF_CI_TOKEN: "good" })).toBe(2)
  })

  it("a reply the CLI cannot read is no verdict", async () => {
    expect(await cli(["run", "r-garbage", "--wait"])).toBe(2)
  })

  it("missing configuration is no verdict and sends nothing", async () => {
    const before = hits.length
    expect(await cli(["run", "r-success", "--wait"], { CF_CI_TOKEN: "good" })).toBe(2)
    expect(await cli(["run", "r-success", "--wait"], { CF_CI_URL: base })).toBe(2)
    expect(await cli(["run", "r-success", "--wait"], { CF_CI_URL: "ftp://example", CF_CI_TOKEN: "good" })).toBe(2)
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
    await cli(["run", "r-success", "--wait"])
    expect(hits.at(-1)).toMatchObject({ method: "GET", path: "/api/runs/r-success", auth: "Bearer good" })
  })
})
