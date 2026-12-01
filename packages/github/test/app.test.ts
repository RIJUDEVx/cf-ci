import { createPublicKey, generateKeyPairSync, verify } from "node:crypto"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import { describe, expect, it } from "vitest"
import { pemToPkcs8, signAppJwt } from "../src/app.ts"

// Keys are made by Node here, so the code under test is checked against an independent implementation.
const pkcs1 = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
})
const pkcs8 = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
})

const NOW = 1_800_000_000

const verifyJwt = (jwt: string, publicPem: string): { readonly header: unknown; readonly payload: unknown; readonly valid: boolean } => {
  const [h, p, s] = jwt.split(".")
  const signed = Buffer.from(`${h}.${p}`)
  const signature = Buffer.from(s!, "base64url")
  return {
    header: JSON.parse(Buffer.from(h!, "base64url").toString()),
    payload: JSON.parse(Buffer.from(p!, "base64url").toString()),
    valid: verify("sha256", signed, createPublicKey(publicPem), signature),
  }
}

describe("signAppJwt", () => {
  // GitHub issues PKCS#1 keys. Web Crypto cannot import them, so the wrapper must produce a key that verifies.
  it("signs with a PKCS#1 key (GitHub's format) and the signature verifies with the public key", async () => {
    const jwt = await Effect.runPromise(signAppJwt({
      appId: "12345",
      privateKey: Redacted.make(pkcs1.privateKey),
      nowSeconds: NOW,
    }))
    const { header, payload, valid } = verifyJwt(jwt, pkcs1.publicKey)
    expect(valid).toBe(true)
    expect(header).toEqual({ alg: "RS256", typ: "JWT" })
    expect(payload).toEqual({ iat: NOW - 60, exp: NOW + 540, iss: "12345" })
  })

  it("accepts a PKCS#8 key too", async () => {
    const jwt = await Effect.runPromise(signAppJwt({
      appId: "12345",
      privateKey: Redacted.make(pkcs8.privateKey),
      nowSeconds: NOW,
    }))
    expect(verifyJwt(jwt, pkcs8.publicKey).valid).toBe(true)
  })

  it("a signature made with one key does not verify under another", async () => {
    const jwt = await Effect.runPromise(signAppJwt({ appId: "1", privateKey: Redacted.make(pkcs1.privateKey), nowSeconds: NOW }))
    expect(verifyJwt(jwt, pkcs8.publicKey).valid).toBe(false)
  })

  it("refuses a PEM that is not a private key, with a typed error", async () => {
    const exit = await Effect.runPromise(pemToPkcs8("-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----").pipe(Effect.flip))
    expect(exit._tag).toBe("AppKeyInvalid")
  })
})
