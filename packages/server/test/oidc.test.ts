/** Failure-mode tests for @cf-ci/server OIDC JWT minting, sealing, discovery, and verification.
 *
 *  Each test guards a silent or security-critical failure:
 *  - plaintext private key (`d`) leaking into DO SQLite or JWKS responses;
 *  - tampered ciphertext, wrong SIGNING_KEY, or key-swap across kids unsealing silently;
 *  - malformed audience, over-long TTL, expired/future tokens, or wrong issuer/audience verifying;
 *  - wrong `sub` formatting or trailing-slash issuer mismatch breaking cloud trust policies.
 */

import { describe, expect, it } from "vitest"
import {
  generateOidcKeyPair,
  jwksDocument,
  OidcError,
  openidConfiguration,
  sealOidcKey,
  signOidcJwt,
  unsealOidcKey,
  verifyOidcJwt,
  type OidcClaimsInput,
  type OidcPublicJwk,
} from "../src/oidc.ts"

const ISSUER = "https://ci.example.com"
const SIGNING_KEY = "test-signing-key-32-bytes-minimum-secret"

const baseClaims = (over: Partial<OidcClaimsInput> = {}): OidcClaimsInput => ({
  iss: ISSUER,
  aud: "https://sts.amazonaws.com",
  repository: "acme/widgets",
  ref: "refs/heads/main",
  sha: "deadbeef1234",
  pipeline: "deploy",
  job: "publish",
  run_id: "run_01",
  attempt: 1,
  provenance: "push",
  actor: "alice",
  ...over,
})

describe("oidc", () => {
  it("generates extractable P-256 keypairs and seals private keys without plaintext leakage", async () => {
    const pair = await generateOidcKeyPair("kid-1", 1_700_000_000_000)
    expect(pair.kid).toBe("kid-1")
    expect(pair.publicJwk.alg).toBe("ES256")
    expect(pair.publicJwk.use).toBe("sig")
    expect(pair.publicJwk.createdAt).toBe(1_700_000_000_000)
    expect(typeof pair.privateJwk.d).toBe("string")

    const sealed = await sealOidcKey(pair.privateJwk, SIGNING_KEY, pair.kid)
    const serialized = JSON.stringify(sealed)
    expect(serialized).not.toContain(pair.privateJwk.d!)

    const unsealed = await unsealOidcKey(serialized, SIGNING_KEY, pair.kid)
    expect(unsealed.d).toBe(pair.privateJwk.d)

    await expect(unsealOidcKey(serialized, "wrong-signing-key", pair.kid)).rejects.toMatchObject({
      code: "unseal_failed",
    })
    await expect(unsealOidcKey(serialized, SIGNING_KEY, "other-kid")).rejects.toMatchObject({
      code: "unseal_failed",
    })
    const tampered = { ...sealed, ciphertext: sealed.ciphertext.slice(0, -2) + "AA" }
    await expect(unsealOidcKey(tampered, SIGNING_KEY, pair.kid)).rejects.toBeInstanceOf(OidcError)
  })

  it("normalizes issuer in openidConfiguration and strips private fields in jwksDocument", async () => {
    const config = openidConfiguration("https://ci.example.com///")
    expect(config.issuer).toBe("https://ci.example.com")
    expect(config.jwks_uri).toBe("https://ci.example.com/.well-known/jwks.json")
    expect(config.id_token_signing_alg_values_supported).toEqual(["ES256"])
    expect(config.claims_supported).toContain("provenance")
    expect(config.claims_supported).toContain("environment")

    const pair = await generateOidcKeyPair("kid-strip")
    const contaminated = { ...pair.publicJwk, d: pair.privateJwk.d } as unknown as OidcPublicJwk
    const doc = jwksDocument([contaminated])
    expect(doc.keys).toHaveLength(1)
    expect("d" in doc.keys[0]!).toBe(false)
    expect(doc.keys[0]!.kid).toBe("kid-strip")
  })

  it("signs and verifies ES256 JWTs with expected sub format and claims", async () => {
    const pair = await generateOidcKeyPair("kid-sign")
    const now = 1_700_000_000
    const token = await signOidcJwt(
      baseClaims({ iss: `${ISSUER}/`, environment: "production" }),
      pair.privateJwk,
      pair.kid,
      now,
    )

    const claims = await verifyOidcJwt(token, [pair.publicJwk], "https://sts.amazonaws.com", ISSUER, now + 10)
    expect(claims.iss).toBe(ISSUER)
    expect(claims.sub).toBe("repo:acme/widgets:ref:refs/heads/main:job:publish:env:production")
    expect(claims.repository_owner).toBe("acme")
    expect(claims.iat).toBe(now)
    expect(claims.nbf).toBe(now)
    expect(claims.exp).toBe(now + 300)
    expect(claims.environment).toBe("production")

    const noEnvToken = await signOidcJwt(
      baseClaims({ ref: undefined }),
      pair.privateJwk,
      pair.kid,
      now,
    )
    const noEnvClaims = await verifyOidcJwt(
      noEnvToken,
      [pair.publicJwk],
      "https://sts.amazonaws.com",
      ISSUER,
      now,
    )
    expect(noEnvClaims.sub).toBe("repo:acme/widgets:ref:unknown:job:publish")
    expect("environment" in noEnvClaims).toBe(false)
  })

  it("rejects invalid audiences and invalid TTLs at mint time", async () => {
    const pair = await generateOidcKeyPair("kid-val")
    await expect(signOidcJwt(baseClaims({ aud: "" }), pair.privateJwk, pair.kid)).rejects.toMatchObject({
      code: "invalid_audience",
    })
    await expect(
      signOidcJwt(baseClaims({ aud: "a".repeat(513) }), pair.privateJwk, pair.kid),
    ).rejects.toMatchObject({ code: "invalid_audience" })
    await expect(
      signOidcJwt(baseClaims({ aud: "bad\naud" }), pair.privateJwk, pair.kid),
    ).rejects.toMatchObject({ code: "invalid_audience" })

    await expect(signOidcJwt(baseClaims({ ttlSec: 0 }), pair.privateJwk, pair.kid)).rejects.toMatchObject({
      code: "invalid_ttl",
    })
    await expect(signOidcJwt(baseClaims({ ttlSec: 3601 }), pair.privateJwk, pair.kid)).rejects.toMatchObject({
      code: "invalid_ttl",
    })
  })

  it("rejects tampered signatures, unknown kids, expired tokens, future nbf, and wrong aud/iss", async () => {
    const pair = await generateOidcKeyPair("kid-v1")
    const other = await generateOidcKeyPair("kid-v2")
    const now = 1_700_000_000
    const token = await signOidcJwt(baseClaims({ ttlSec: 60 }), pair.privateJwk, pair.kid, now)

    const [h, p, s] = token.split(".")
    const tampered = `${h}.${p}.${s!.slice(0, -2)}AA`
    await expect(
      verifyOidcJwt(tampered, [pair.publicJwk], "https://sts.amazonaws.com", ISSUER, now + 1),
    ).rejects.toMatchObject({ code: "invalid_signature" })

    await expect(
      verifyOidcJwt(token, [other.publicJwk], "https://sts.amazonaws.com", ISSUER, now + 1),
    ).rejects.toMatchObject({ code: "unknown_kid" })

    await expect(
      verifyOidcJwt(token, [pair.publicJwk], "https://sts.amazonaws.com", ISSUER, now + 60),
    ).rejects.toMatchObject({ code: "expired" })

    await expect(
      verifyOidcJwt(token, [pair.publicJwk], "https://sts.amazonaws.com", ISSUER, now - 1),
    ).rejects.toMatchObject({ code: "not_before" })

    await expect(
      verifyOidcJwt(token, [pair.publicJwk], "https://wrong.aud", ISSUER, now + 1),
    ).rejects.toMatchObject({ code: "invalid_audience" })

    await expect(
      verifyOidcJwt(token, [pair.publicJwk], "https://sts.amazonaws.com", "https://wrong.iss", now + 1),
    ).rejects.toMatchObject({ code: "invalid_issuer" })
  })
})
