import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import { describe, expect, it } from "vitest"
import { gitProxy, GitProxyRefused, GitProxyUpstream, type LeaseGrant, parseLeaseGrant } from "../src/git-proxy.ts"

interface Upstream {
  readonly method: string
  readonly url: string
  readonly headers: Record<string, string>
}

// The fake github.com sits at the HttpClient boundary and records every request it is asked to make.
const fakeUpstream = (reply: () => Response) => {
  const calls: Array<Upstream> = []
  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      const headers: Record<string, string> = {}
      for (const [name, value] of Object.entries(request.headers)) headers[name.toLowerCase()] = value as string
      calls.push({ method: request.method, url: url.toString(), headers })
      return HttpClientResponse.fromWeb(request, reply())
    }),
  )
  return { calls, layer: Layer.succeed(HttpClient.HttpClient)(client) }
}

const advertisement = () =>
  new Response("001e# service=git-upload-pack\n0000", { status: 200, headers: { "content-type": "application/x-git-upload-pack-advertisement", "set-cookie": "x=1" } })

const grant = (contents: "read" | "write"): LeaseGrant => Effect.runSync(parseLeaseGrant({ repository: "acme/app", contents }))
const BASIC = `Basic ${btoa("x-access-token:ghs_proxy")}`

const proxy = (req: Request, lease: LeaseGrant, up: ReturnType<typeof fakeUpstream>, minted: Array<string>) =>
  Effect.runPromise(
    gitProxy({
      request: req,
      grant: lease,
      token: (contents) => Effect.sync(() => {
        minted.push(contents)
        return Redacted.make("ghs_proxy")
      }),
    }).pipe(Effect.provide(up.layer)),
  )

const refusal = async (req: Request, lease: LeaseGrant, up: ReturnType<typeof fakeUpstream>, minted: Array<string>) => {
  const error = await Effect.runPromise(
    gitProxy({ request: req, grant: lease, token: (c) => Effect.sync(() => (minted.push(c), Redacted.make("ghs_proxy"))) }).pipe(
      Effect.flip,
      Effect.provide(up.layer),
    ),
  )
  return error
}

describe("git proxy: what it refuses", () => {
  // A read-only lease must never reach the receive-pack endpoint, and must never mint a write token either.
  it("refuses receive-pack advertisement without contents: write, before any upstream call", async () => {
    const up = fakeUpstream(advertisement)
    const minted: Array<string> = []
    const error = await refusal(new Request("https://ci.example/git/acme/app/info/refs?service=git-receive-pack"), grant("read"), up, minted)
    expect(error).toBeInstanceOf(GitProxyRefused)
    expect(error.status).toBe(403)
    expect(up.calls).toHaveLength(0)
    expect(minted).toHaveLength(0)
  })

  it("refuses a receive-pack POST without contents: write", async () => {
    const up = fakeUpstream(advertisement)
    const error = await refusal(new Request("https://ci.example/git/acme/app/git-receive-pack", { method: "POST" }), grant("read"), up, [])
    expect(error.status).toBe(403)
    expect(up.calls).toHaveLength(0)
  })

  // `..` and %2e are resolved by the URL parser before the path is compared, so they cannot name another repository.
  it.each([
    "https://ci.example/git/acme/app/../../../etc/passwd",
    "https://ci.example/git/acme/app/%2e%2e/info/refs?service=git-upload-pack",
    "https://ci.example/git/acme/other/info/refs?service=git-upload-pack",
    "https://ci.example/git/acme/app.evil.example/info/refs?service=git-upload-pack",
    "https://ci.example/git/acme/app/info/refs?service=git-upload-pack&repo=other",
    "https://ci.example/git/acme/app/git-upload-pack/../../x",
  ])("refuses %s", async (url) => {
    const up = fakeUpstream(advertisement)
    const error = await refusal(new Request(url, { method: url.includes("upload-pack") && !url.includes("info") ? "POST" : "GET" }), grant("write"), up, [])
    expect(error).toBeInstanceOf(GitProxyRefused)
    expect(up.calls).toHaveLength(0)
  })

  it("refuses a method other than GET for info/refs", async () => {
    const up = fakeUpstream(advertisement)
    const error = await refusal(new Request("https://ci.example/git/acme/app/info/refs?service=git-upload-pack", { method: "POST" }), grant("read"), up, [])
    expect(error.status).toBe(405)
  })

  // Another host can only enter through the repository name, which must be exactly owner/repo of plain characters.
  it.each([
    ["acme/app/extra"],
    ["evil.example/app/x"],
    ["acme/.."],
    ["acme/app@evil.example"],
    ["acme"],
  ])("refuses the lease repository %s", async (repository) => {
    const error = await Effect.runPromise(parseLeaseGrant({ repository, contents: "read" }).pipe(Effect.flip))
    expect(error).toBeInstanceOf(GitProxyRefused)
  })

  it("refuses a 3xx from upstream and does not follow it", async () => {
    const up = fakeUpstream(() => new Response(null, { status: 302, headers: { location: "https://evil.example/steal" } }))
    const error = await Effect.runPromise(
      gitProxy({ request: new Request("https://ci.example/git/acme/app/info/refs?service=git-upload-pack"), grant: grant("read"), token: () => Effect.succeed(Redacted.make("ghs_proxy")) }).pipe(
        Effect.flip,
        Effect.provide(up.layer),
      ),
    )
    expect(error).toBeInstanceOf(GitProxyUpstream)
    expect(up.calls).toHaveLength(1)
    expect(up.calls[0]!.url.startsWith("https://github.com/")).toBe(true)
  })
})

describe("git proxy: what it sends", () => {
  it("sends the installation token as basic auth to github.com only, and drops the caller's credentials", async () => {
    const up = fakeUpstream(advertisement)
    const minted: Array<string> = []
    const req = new Request("https://ci.example/git/acme/app/info/refs?service=git-upload-pack", {
      headers: { authorization: "Bearer lease-token", cookie: "session=1", "git-protocol": "version=2" },
    })
    const res = await proxy(req, grant("read"), up, minted)
    expect(res.status).toBe(200)
    expect(await res.text()).toContain("# service=git-upload-pack")
    expect(minted).toEqual(["read"])
    const sent = up.calls[0]!
    expect(sent.url).toBe("https://github.com/acme/app.git/info/refs?service=git-upload-pack")
    expect(sent.headers.authorization).toBe(BASIC)
    expect(sent.headers.cookie).toBeUndefined()
    expect(sent.headers["git-protocol"]).toBe("version=2")
  })

  it("a write lease mints a write token for receive-pack", async () => {
    const up = fakeUpstream(advertisement)
    const minted: Array<string> = []
    await proxy(new Request("https://ci.example/git/acme/app/info/refs?service=git-receive-pack"), grant("write"), up, minted)
    expect(minted).toEqual(["write"])
    expect(up.calls[0]!.url).toBe("https://github.com/acme/app.git/info/refs?service=git-receive-pack")
  })

  // The request body streams through; a runtime failure here would only show on a real clone without this test.
  it("streams an upload-pack POST body to github.com and returns the pack", async () => {
    const up = fakeUpstream(() => new Response("PACK-BYTES", { status: 200, headers: { "content-type": "application/x-git-upload-pack-result" } }))
    const req = new Request("https://ci.example/git/acme/app/git-upload-pack", {
      method: "POST",
      headers: { "content-type": "application/x-git-upload-pack-request", "content-encoding": "gzip" },
      body: "0014command=ls-refs\n0000",
    })
    const res = await proxy(req, grant("read"), up, [])
    expect(await res.text()).toBe("PACK-BYTES")
    expect(up.calls[0]!.method).toBe("POST")
    expect(up.calls[0]!.url).toBe("https://github.com/acme/app.git/git-upload-pack")
    expect(up.calls[0]!.headers["content-encoding"]).toBe("gzip")
  })

  it("does not pass Set-Cookie from upstream back to the caller", async () => {
    const up = fakeUpstream(advertisement)
    const res = await proxy(new Request("https://ci.example/git/acme/app/info/refs?service=git-upload-pack"), grant("read"), up, [])
    expect(res.headers.get("set-cookie")).toBeNull()
    expect(res.headers.get("content-type")).toBe("application/x-git-upload-pack-advertisement")
  })
})
