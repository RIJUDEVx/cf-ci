import { createHmac } from "node:crypto"
import { describe, expect, it } from "vitest"
import { HOOK_BODY_MAX, hookInputs, hookSecret, parseHookPath, signHookBody, verifyHook } from "../src/hooks.ts"

// Silent failures this guards, in order of harm:
// - a signature for one hook replayed against another hook or repository firing it;
// - a forged body passing because the timestamp was not bound to the signature;
// - a stale signature replayed hours later starting a second run;
// - a timing oracle on the signature comparison;
// - an oversized body buffered without bound.

const hmac = (secret: string, data: string | Uint8Array): string => createHmac("sha256", secret).update(data).digest("hex")
const text = (s: string): Uint8Array => new TextEncoder().encode(s)

describe("hook secrets", () => {
  it("matches an independent HMAC implementation", async () => {
    // node:crypto is not our code: agreement means our WebCrypto path is right.
    const secret = await hookSecret("signing", "acme/shop", "erp")
    expect(secret).toBe(hmac("signing", "hook\nacme/shop\nerp"))
  })

  it("binds the repository and the hook, so cross-firing fails", async () => {
    const a = await hookSecret("signing", "acme/shop", "erp")
    expect(await hookSecret("signing", "acme/other", "erp")).not.toBe(a)
    expect(await hookSecret("signing", "acme/shop", "crm")).not.toBe(a)
    expect(await hookSecret("other", "acme/shop", "erp")).not.toBe(a)
  })
})

describe("signatures", () => {
  it("matches an independent HMAC over timestamp.body", async () => {
    const sig = await signHookBody("secret", "1700000000", text(`{"tenant":"a"}`))
    expect(sig).toBe(hmac("secret", "1700000000." + `{"tenant":"a"}`))
  })

  it("accepts a fresh signature and rejects a tampered body or secret", async () => {
    const now = 1_700_000_000_000
    const secret = await hookSecret("signing", "acme/shop", "erp")
    const body = text(`{"tenant":"a"}`)
    const sig = await signHookBody(secret, "1700000000", body)
    expect(await verifyHook(secret, body, "1700000000", sig, now)).toEqual({ ok: true })
    expect(await verifyHook(secret, text(`{"tenant":"b"}`), "1700000000", sig, now)).toEqual({
      ok: false, reason: "signature does not match",
    })
    expect(await verifyHook("wrong", body, "1700000000", sig, now)).toEqual({
      ok: false, reason: "signature does not match",
    })
  })

  it("rejects stale and future timestamps, and malformed headers", async () => {
    const now = 1_700_000_000_000
    const secret = "secret"
    const body = text("{}")
    const fresh = await signHookBody(secret, "1700000000", body)
    expect(await verifyHook(secret, body, "1699999699", fresh, now)).toEqual({
      ok: false, reason: "timestamp is outside the 5-minute window",
    })
    expect(await verifyHook(secret, body, "1700000301", fresh, now)).toEqual({
      ok: false, reason: "timestamp is outside the 5-minute window",
    })
    expect((await verifyHook(secret, body, null, fresh, now)).ok).toBe(false)
    expect((await verifyHook(secret, body, "1700000000", "xyz", now)).ok).toBe(false)
    // Right length but uppercase: the comparison is exact, not "close enough".
    expect((await verifyHook(secret, body, "1700000000", fresh.toUpperCase(), now)).ok).toBe(false)
  })
})

describe("route shape", () => {
  it("parses only /hooks/<owner>/<name>/<hook> with safe segments", () => {
    expect(parseHookPath("/hooks/acme/shop/erp")).toEqual({ repository: "acme/shop", hook: "erp" })
    for (const bad of ["/hooks/acme/shop", "/hooks/acme/shop/erp/x", "/api/runs", "/hooks/acme/../x/erp", "/hooks/ac me/shop/erp", "/hooks//shop/erp"]) {
      expect(parseHookPath(bad), bad).toBeUndefined()
    }
  })

  it("refuses bodies that are not JSON objects", () => {
    expect(hookInputs([1]).ok).toBe(false)
    expect(hookInputs(null).ok).toBe(false)
    expect(hookInputs("x").ok).toBe(false)
    expect(hookInputs({ tenant: "a" })).toEqual({ ok: true, inputs: { tenant: "a" } })
  })

  it("caps bodies at 64 KiB", () => {
    expect(HOOK_BODY_MAX).toBe(65536)
  })
})
