import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"

export class AppKeyInvalid extends Schema.TaggedError<AppKeyInvalid>()("AppKeyInvalid", { reason: Schema.String }) {}

const encoder = new TextEncoder()

const concat = (parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let offset = 0
  for (const p of parts) {
    out.set(p, offset)
    offset += p.length
  }
  return out
}

const derLength = (n: number): Uint8Array => {
  if (n < 0x80) return Uint8Array.of(n)
  const bytes: Array<number> = []
  for (let x = n; x > 0; x = Math.floor(x / 256)) bytes.unshift(x % 256)
  return Uint8Array.of(0x80 | bytes.length, ...bytes)
}

const der = (tag: number, ...parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  const body = concat(parts)
  return concat([Uint8Array.of(tag), derLength(body.length), body])
}

// rsaEncryption 1.2.840.113549.1.1.1 with its NULL parameters
const RSA_ALGORITHM = der(0x30, Uint8Array.of(0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01), Uint8Array.of(0x05, 0x00))

/**
 * Wraps a PKCS#1 `RSAPrivateKey` (what GitHub issues: "BEGIN RSA PRIVATE KEY") in a PKCS#8 `PrivateKeyInfo`,
 * which is the only private-key format Web Crypto imports.
 */
export const pkcs8FromPkcs1 = (pkcs1: Uint8Array): Uint8Array =>
  der(0x30, der(0x02, Uint8Array.of(0)), RSA_ALGORITHM, der(0x04, pkcs1))

const base64ToBytes = (b64: string): Uint8Array => {
  const binary = atob(b64)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

const PEM = /-----BEGIN ([A-Z ]+)-----([\s\S]+?)-----END \1-----/

/** Accepts PKCS#1 ("RSA PRIVATE KEY") and PKCS#8 ("PRIVATE KEY") PEM. Anything else is rejected. */
export const pemToPkcs8 = (pem: string): Effect.Effect<Uint8Array, AppKeyInvalid> => {
  const match = PEM.exec(pem)
  if (match === null) return Effect.fail(new AppKeyInvalid({ reason: "not a PEM private key" }))
  const label = match[1]!
  const body = match[2]!.replace(/\s+/g, "")
  if (label !== "RSA PRIVATE KEY" && label !== "PRIVATE KEY") {
    return Effect.fail(new AppKeyInvalid({ reason: `unsupported PEM label ${label}` }))
  }
  let der8: Uint8Array
  try {
    der8 = base64ToBytes(body)
  } catch {
    return Effect.fail(new AppKeyInvalid({ reason: "PEM body is not base64" }))
  }
  return Effect.succeed(label === "RSA PRIVATE KEY" ? pkcs8FromPkcs1(der8) : der8)
}

const importSigningKey = (pem: Redacted.Redacted<string>): Effect.Effect<CryptoKey, AppKeyInvalid> =>
  Effect.gen(function*() {
    const pkcs8 = yield* pemToPkcs8(Redacted.value(pem))
    return yield* Effect.tryPromise({
      try: () => crypto.subtle.importKey("pkcs8", new Uint8Array(pkcs8), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]),
      catch: () => new AppKeyInvalid({ reason: "key is not an RSA private key" }),
    })
  })

const base64url = (bytes: Uint8Array): string => {
  let binary = ""
  for (const b of bytes) binary += String.fromCharCode(b)
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

const JWT_LIFETIME_SECONDS = 9 * 60
const CLOCK_SKEW_SECONDS = 60

/**
 * RS256 app JWT, valid for 9 minutes (GitHub's maximum is 10) with a 60 s back-dated `iat` for clock skew.
 * `nowSeconds` is passed in so the token is a function of its inputs.
 */
export const signAppJwt = (input: {
  readonly appId: string
  readonly privateKey: Redacted.Redacted<string>
  readonly nowSeconds: number
}): Effect.Effect<string, AppKeyInvalid> =>
  Effect.gen(function*() {
    const key = yield* importSigningKey(input.privateKey)
    const header = base64url(encoder.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })))
    const payload = base64url(encoder.encode(JSON.stringify({
      iat: input.nowSeconds - CLOCK_SKEW_SECONDS,
      exp: input.nowSeconds + JWT_LIFETIME_SECONDS,
      iss: input.appId,
    })))
    const signingInput = `${header}.${payload}`
    const signature = yield* Effect.tryPromise({
      try: () => crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, encoder.encode(signingInput)),
      catch: () => new AppKeyInvalid({ reason: "signing failed" }),
    })
    return `${signingInput}.${base64url(new Uint8Array(signature))}`
  })
