import { afterAll, beforeAll, describe, expect, it } from "vitest"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import { FetchHttpClient } from "effect/http"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { ApiError, makeClient } from "../src/index.ts"

// Silent failures this guards: the token not reaching the server (every call looks unauthenticated but "works" on a
// public route); an HTML error page from a proxy being read as an empty success; a typed refusal being swallowed.

const seen: Array<{ method: string | undefined; url: string | undefined; auth: string | undefined }> = []
let server: Server
let base: string

beforeAll(async () => {
  server = createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization })
    if (req.url?.startsWith("/api/runs/missing")) {
      res.writeHead(404, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: { tag: "NotFound", message: "no such run" } }))
      return
    }
    if (req.url?.startsWith("/api/runs/proxy")) {
      res.writeHead(502, { "content-type": "text/html" })
      res.end("<html>bad gateway</html>")
      return
    }
    if (req.url?.startsWith("/api/runs?")) {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ runs: [] }))
      return
    }
    if (req.url === "/api/schedules?repository=acme%2Fshop") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ schedules: [] }))
      return
    }
    if (req.url === "/api/hooks/acme/shop/erp") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ secret: "s3cr3t" }))
      return
    }
    if (req.url === "/api/dispatch/" + "a".repeat(20)) {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ state: "pending" }))
      return
    }
    if (req.url === "/api/audit?repository=acme%2Fshop&action=shell&limit=10") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ entries: [{ id: "a1", at: 1, action: "shell", actor: "op", repository: "acme/shop", target: "att-1", detail: "pwd" }] }))
      return
    }
    if (req.url === "/api/stats?repository=acme%2Fshop") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({
        waits: { count: 1, p50Ms: 50, p95Ms: 50, maxMs: 50, countsByReason: { lock: 1 } },
        advice: {},
        cost: { totalUsd: 0.01, byJob: { "check/test": 0.01 } },
      }))
      return
    }
    if (req.method === "POST" && req.url === "/api/attempts/att-1/release") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({}))
      return
    }
    if (req.method === "POST" && req.url === "/api/attempts/att-1/shell") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ exitCode: 0, stdout: "ok\n", stderr: "" }))
      return
    }
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ id: "x" }))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

const client = (token: string) =>
  makeClient({ url: base, token }).pipe(Effect.provide(FetchHttpClient.layer))

describe("operator client against a real HTTP server", () => {
  it("sends the bearer token as an Authorization header and the repository as a query parameter", async () => {
    seen.length = 0
    await Effect.runPromise(client("tok-1").pipe(Effect.flatMap((c) => c.listRuns({ repository: "acme/shop", limit: 5 }))))
    expect(seen.at(-1)).toEqual({ method: "GET", url: "/api/runs?repository=acme%2Fshop&limit=5", auth: "Bearer tok-1" })
  })

  it("turns a typed refusal into an ApiError carrying its tag and status", async () => {
    const exit = await Effect.runPromiseExit(client("t").pipe(Effect.flatMap((c) => c.getRun("missing"))))
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      const failure = exit.cause.reasons.find((r) => r._tag === "Fail")
      expect(failure?.error).toBeInstanceOf(ApiError)
      expect(failure?.error).toMatchObject({ status: 404, tag: "NotFound", message: "no such run" })
    }
  })

  it("does not read a proxy's HTML error page as a success", async () => {
    const exit = await Effect.runPromiseExit(client("t").pipe(Effect.flatMap((c) => c.getRun("proxy"))))
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      const failure = exit.cause.reasons.find((r) => r._tag === "Fail")
      expect(failure?.error).toMatchObject({ status: 502, tag: "unparsed" })
    }
  })

  it("reads dispatch status, schedules and hook secrets from their routes", async () => {
    seen.length = 0
    const status = await Effect.runPromise(client("tok-1").pipe(Effect.flatMap((c) => c.dispatchStatus("a".repeat(20)))))
    expect(status).toEqual({ state: "pending" })
    expect(seen.at(-1)).toMatchObject({ method: "GET", url: "/api/dispatch/" + "a".repeat(20), auth: "Bearer tok-1" })
    await Effect.runPromise(client("tok-1").pipe(Effect.flatMap((c) => c.schedules("acme/shop"))))
    expect(seen.at(-1)).toMatchObject({ method: "GET", url: "/api/schedules?repository=acme%2Fshop" })
    const hook = await Effect.runPromise(client("tok-1").pipe(Effect.flatMap((c) => c.hookSecret("acme", "shop", "erp"))))
    expect(hook).toEqual({ secret: "s3cr3t" })
    expect(seen.at(-1)).toMatchObject({ method: "GET", url: "/api/hooks/acme/shop/erp" })
  })

  it("reads audit, stats, and executes releaseAttempt and shellAttempt", async () => {
    seen.length = 0
    const audit = await Effect.runPromise(client("tok-1").pipe(Effect.flatMap((c) => c.audit({ repository: "acme/shop", action: "shell", limit: 10 }))))
    expect(audit.entries).toHaveLength(1)
    expect(seen.at(-1)).toMatchObject({ method: "GET", url: "/api/audit?repository=acme%2Fshop&action=shell&limit=10" })

    const stats = await Effect.runPromise(client("tok-1").pipe(Effect.flatMap((c) => c.stats("acme/shop"))))
    expect(stats.cost.totalUsd).toBe(0.01)
    expect(seen.at(-1)).toMatchObject({ method: "GET", url: "/api/stats?repository=acme%2Fshop" })

    await Effect.runPromise(client("tok-1").pipe(Effect.flatMap((c) => c.releaseAttempt("att-1"))))
    expect(seen.at(-1)).toMatchObject({ method: "POST", url: "/api/attempts/att-1/release" })

    const shell = await Effect.runPromise(client("tok-1").pipe(Effect.flatMap((c) => c.shellAttempt("att-1", { command: "pwd" }))))
    expect(shell).toEqual({ exitCode: 0, stdout: "ok\n", stderr: "" })
    expect(seen.at(-1)).toMatchObject({ method: "POST", url: "/api/attempts/att-1/shell" })
  })
})
