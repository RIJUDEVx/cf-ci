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
})
