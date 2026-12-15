import { describe, expect, it, vi } from "vitest"

vi.mock("cloudflare:workers", () => ({
  WorkerEntrypoint: class {},
  DurableObject: class {},
}))

import { asBucket } from "@cf-ci/blobs"
import { ociRoute, clearTokenCache } from "../src/oci.ts"
import { APT_HOSTS, DOWNLOAD_HOSTS, IMAGE_PULL_HOSTS } from "../src/policy.ts"
import type { Env } from "../src/config.ts"
import { egressDecision, handler, sandboxRoutes, signPreviewToken, verifyPreviewToken } from "../src/worker.ts"

const dummyEnv = (overrides: Partial<Env> = {}): Env =>
  ({
    PUBLIC_URL: "https://ci.example.com/",
    SIGNING_KEY: "test-signing-key-32-bytes-minimum!",
    OPERATOR_TOKEN: "operator-token-at-least-twenty-chars",
    ...overrides,
  }) as unknown as Env

describe("egressDecision", () => {
  it("allows http and https GET/HEAD for APT_HOSTS when listed", () => {
    for (const host of APT_HOSTS) {
      for (const scheme of ["http", "https"] as const) {
        for (const method of ["GET", "HEAD"] as const) {
          const res = egressDecision(new URL(`${scheme}://${host}/debian/dists/trixie/InRelease`), method, {
            hosts: APT_HOSTS,
          })
          expect(res).toEqual({ allow: true })
        }
      }
    }
  })

  it("refuses mutating methods on APT_HOSTS over both http and https", () => {
    for (const host of APT_HOSTS) {
      for (const scheme of ["http", "https"] as const) {
        for (const method of ["POST", "PUT", "DELETE", "PATCH"] as const) {
          const res = egressDecision(new URL(`${scheme}://${host}/upload`), method, {
            hosts: APT_HOSTS,
          })
          expect(res).toEqual({
            allow: false,
            reason: `cf-ci: ${host} allows only GET and HEAD: package registries are read-only through this gateway`,
          })
        }
      }
    }
  })

  it("allows only GET/HEAD for DOWNLOAD_HOSTS when listed", () => {
    for (const host of DOWNLOAD_HOSTS) {
      for (const method of ["GET", "HEAD"] as const) {
        expect(egressDecision(new URL(`https://${host}/builds/archive.zip`), method, { hosts: DOWNLOAD_HOSTS })).toEqual({ allow: true })
      }
      for (const method of ["POST", "PUT", "DELETE", "PATCH"] as const) {
        expect(egressDecision(new URL(`https://${host}/upload`), method, { hosts: DOWNLOAD_HOSTS })).toEqual({
          allow: false,
          reason: `cf-ci: ${host} allows only GET and HEAD: package registries are read-only through this gateway`,
        })
      }
    }
  })

  it("refuses APT_HOSTS when not in props.hosts or when using a non-default port", () => {
    expect(egressDecision(new URL("http://deb.debian.org/debian"), "GET", { hosts: ["registry.npmjs.org"] })).toEqual({
      allow: false,
      reason: "cf-ci: deb.debian.org is not allowed for this job",
    })
    expect(egressDecision(new URL("http://deb.debian.org:8080/debian"), "GET", { hosts: APT_HOSTS })).toEqual({
      allow: false,
      reason: "cf-ci: deb.debian.org is not allowed for this job",
    })
  })

  it("refuses plain http for non-APT external hosts", () => {
    expect(egressDecision(new URL("http://registry.npmjs.org/effect"), "GET", { hosts: ["registry.npmjs.org"] })).toEqual({
      allow: false,
      reason: "cf-ci: registry.npmjs.org is not allowed for this job",
    })
    expect(egressDecision(new URL("https://registry.npmjs.org/effect"), "GET", { hosts: ["registry.npmjs.org"] })).toEqual({
      allow: true,
    })
  })

  it("enforces read-only GET/HEAD on IMAGE_PULL_HOSTS unless imageWrites is true", () => {
    const hosts = [...IMAGE_PULL_HOSTS]
    expect(egressDecision(new URL("https://registry-1.docker.io/v2/"), "GET", { hosts })).toEqual({ allow: true })
    expect(egressDecision(new URL("https://eastus.data.mcr.microsoft.com/v2/"), "HEAD", { hosts })).toEqual({ allow: true })
    expect(egressDecision(new URL("https://registry-1.docker.io/v2/"), "POST", { hosts })).toEqual({
      allow: false,
      reason: "cf-ci: registry-1.docker.io allows only GET and HEAD: image registries are read-only through this gateway",
    })
    expect(egressDecision(new URL("https://registry-1.docker.io/v2/"), "POST", { hosts, imageWrites: true })).toEqual({
      allow: true,
    })
  })
})

describe("preview tokens", () => {
  it("verifies valid tokens and rejects tampered, cross-attempt, or expired tokens", async () => {
    const key = "preview-signing-key"
    const now = 1_700_000_000
    const token = await signPreviewToken(key, "run1.job1.1", now + 300)

    expect(await verifyPreviewToken(key, "run1.job1.1", token, now)).toBe(true)
    expect(await verifyPreviewToken(key, "run1.job2.1", token, now)).toBe(false)
    expect(await verifyPreviewToken(key, "run1.job1.1", token, now + 300)).toBe(false)
    expect(await verifyPreviewToken(key, "run1.job1.1", `${token}x`, now)).toBe(false)
    expect(await verifyPreviewToken("", "run1.job1.1", token, now)).toBe(false)
  })
})

describe("OIDC discovery and /oidc validation", () => {
  it("serves /.well-known/openid-configuration publicly with cache-control", async () => {
    const res = await handler.fetch(
      new Request("https://ci.example.com/.well-known/openid-configuration"),
      dummyEnv(),
      {} as ExecutionContext,
    )
    expect(res.status).toBe(200)
    expect(res.headers.get("cache-control")).toBe("public, max-age=300")
    const body = (await res.json()) as { issuer: string; jwks_uri: string }
    expect(body.issuer).toBe("https://ci.example.com")
    expect(body.jwks_uri).toBe("https://ci.example.com/.well-known/jwks.json")
  })

  it("validates method, bearer token, size, and payload on POST /oidc", async () => {
    const env = dummyEnv()
    const ctx = { waitUntil: () => {} }

    const getRes = await sandboxRoutes(new Request("http://cf-ci.internal/oidc", { method: "GET" }), env, ctx)
    expect(getRes?.status).toBe(405)

    const noAuth = await sandboxRoutes(new Request("http://cf-ci.internal/oidc", { method: "POST", body: "{}" }), env, ctx)
    expect(noAuth?.status).toBe(401)

    const validBearer = `Bearer ${btoa("run1.job1.1").replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")}.secret`
    const missingAud = await sandboxRoutes(
      new Request("http://cf-ci.internal/oidc", {
        method: "POST",
        headers: { authorization: validBearer },
        body: JSON.stringify({ ttlSec: 60 }),
      }),
      env,
      ctx,
    )
    expect(missingAud?.status).toBe(400)

    const badTtl = await sandboxRoutes(
      new Request("http://cf-ci.internal/oidc", {
        method: "POST",
        headers: { authorization: validBearer },
        body: JSON.stringify({ aud: "sts.amazonaws.com", ttlSec: "60" }),
      }),
      env,
      ctx,
    )
    expect(badTtl?.status).toBe(400)

    const tooBig = await sandboxRoutes(
      new Request("http://cf-ci.internal/oidc", {
        method: "POST",
        headers: { authorization: validBearer },
        body: JSON.stringify({ aud: "a".repeat(9000) }),
      }),
      env,
      ctx,
    )
    expect(tooBig?.status).toBe(413)
  })
})

describe("ociRoute private registryAuth", () => {
  it("sends configured Basic auth to the token realm and exchanges it for a Bearer token", async () => {
    clearTokenCache()
    const seenHeaders: Array<{ url: string; auth: string | null }> = []
    const manifestBytes = new TextEncoder().encode(JSON.stringify({ schemaVersion: 2 }))
    const bucket = asBucket({
      head: async () => null,
      get: async () => null,
      put: async () => null as unknown as R2Object,
      delete: async () => {},
      list: async () => ({ objects: [], truncated: false, delimitedPrefixes: [] }),
    } as unknown as R2Bucket)

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      const auth = new Headers(init?.headers).get("authorization")
      seenHeaders.push({ url, auth })
      if (url.startsWith("https://ghcr.io/v2/org/app/manifests/v1")) {
        if (auth === "Bearer minted-private-token") {
          return new Response(manifestBytes, {
            status: 200,
            headers: { "content-type": "application/vnd.oci.image.manifest.v1+json" },
          })
        }
        return new Response("unauthorized", {
          status: 401,
          headers: { "www-authenticate": 'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:org/app:pull"' },
        })
      }
      if (url.startsWith("https://ghcr.io/token")) {
        if (auth !== "Basic dXNlcjpwYXNz") return new Response("forbidden", { status: 403 })
        return Response.json({ token: "minted-private-token", expires_in: 300 })
      }
      return new Response("not found", { status: 404 })
    }

    const res = await ociRoute(new Request("http://cf-ci.internal/oci/ghcr.io/org/app/manifests/v1"), {
      bucket,
      allowed: ["ghcr.io/org/app"],
      tags: ["ghcr.io/org/app:v1"],
      registryAuth: { "ghcr.io": "Basic dXNlcjpwYXNz" },
      fetch: mockFetch,
    })

    expect(res?.status).toBe(200)
    expect(seenHeaders.some((h) => h.url.startsWith("https://ghcr.io/token") && h.auth === "Basic dXNlcjpwYXNz")).toBe(true)
    expect(seenHeaders.some((h) => h.url.startsWith("https://ghcr.io/v2/org/app/manifests/v1") && h.auth === "Bearer minted-private-token")).toBe(true)
  })
})
