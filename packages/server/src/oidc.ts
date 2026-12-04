import { b64url, hex } from "./util.ts"

const encoder = new TextEncoder()
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false })

const DEFAULT_TTL_SEC = 300
const MAX_TTL_SEC = 3600
const MAX_AUDIENCE_LENGTH = 512
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/
const SEAL_VERSION = 1
const NONCE_BYTES = 12

export type OidcErrorCode =
  | "invalid_audience"
  | "invalid_ttl"
  | "invalid_token"
  | "invalid_signature"
  | "unknown_kid"
  | "expired"
  | "not_before"
  | "invalid_issuer"
  | "invalid_key"
  | "unseal_failed"

export class OidcError extends Error {
  readonly code: OidcErrorCode

  constructor(code: OidcErrorCode, message: string) {
    super(message)
    this.name = "OidcError"
    this.code = code
  }
}

export interface OidcPublicJwk extends JsonWebKey {
  readonly kid: string
  readonly alg: "ES256"
  readonly use: "sig"
  readonly createdAt: number
}

export interface OidcKeyPair {
  readonly kid: string
  readonly createdAt: number
  readonly publicJwk: OidcPublicJwk
  readonly privateJwk: JsonWebKey
}

export interface SealedOidcKey {
  readonly v: 1
  readonly kid: string
  readonly nonce: string
  readonly ciphertext: string
}

export interface OpenIdConfiguration {
  readonly issuer: string
  readonly jwks_uri: string
  readonly id_token_signing_alg_values_supported: readonly ["ES256"]
  readonly subject_types_supported: readonly ["public"]
  readonly response_types_supported: readonly ["id_token"]
  readonly claims_supported: ReadonlyArray<string>
}

export interface OidcClaimsInput {
  readonly iss: string
  readonly aud: string
  readonly ttlSec?: number
  readonly jti?: string
  readonly repository: string
  readonly repository_owner?: string
  readonly ref?: string
  readonly sha: string
  readonly pipeline: string
  readonly job: string
  readonly run_id: string
  readonly attempt: number
  readonly provenance: string
  readonly actor: string
  readonly environment?: string
}

export interface OidcJwtClaims {
  readonly iss: string
  readonly sub: string
  readonly aud: string
  readonly iat: number
  readonly nbf: number
  readonly exp: number
  readonly jti: string
  readonly repository: string
  readonly repository_owner: string
  readonly ref: string
  readonly sha: string
  readonly pipeline: string
  readonly job: string
  readonly run_id: string
  readonly attempt: number
  readonly provenance: string
  readonly actor: string
  readonly environment?: string
}

const b64urlBytes = (bytes: Uint8Array): string => {
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")
}

const unb64urlBytes = (text: string): Uint8Array<ArrayBuffer> | undefined => {
  if (text.length === 0 || !/^[A-Za-z0-9_-]+$/.test(text)) return undefined
  const pad = (4 - (text.length % 4)) % 4
  const normalized = text.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat(pad)
  try {
    const binary = atob(normalized)
    const out = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
    return out
  } catch {
    return undefined
  }
}

const decodeJsonPart = (part: string): unknown => {
  const bytes = unb64urlBytes(part)
  if (bytes === undefined) throw new OidcError("invalid_token", "Malformed base64url segment")
  try {
    return JSON.parse(decoder.decode(bytes)) as unknown
  } catch {
    throw new OidcError("invalid_token", "Malformed JSON segment")
  }
}

const normalizeIssuer = (issuer: string): string => issuer.replace(/\/+$/, "")

const validateAudience = (aud: string): void => {
  if (aud.length === 0 || aud.length > MAX_AUDIENCE_LENGTH || CONTROL_CHARS.test(aud)) {
    throw new OidcError("invalid_audience", "OIDC audience must be 1..512 non-control characters")
  }
}

const deriveSealKey = async (signingKey: string): Promise<CryptoKey> => {
  if (signingKey.length === 0) throw new OidcError("invalid_key", "SIGNING_KEY must not be empty")
  const baseKey = await crypto.subtle.importKey("raw", encoder.encode(signingKey), "HKDF", false, ["deriveKey"])
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: encoder.encode("cf-ci/oidc/seal/v1"),
      info: encoder.encode("aes-256-gcm"),
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  )
}

/** Generates an extractable ECDSA P-256 (ES256) keypair for OIDC token signing. */
export const generateOidcKeyPair = async (kid?: string, nowMs?: number): Promise<OidcKeyPair> => {
  const resolvedKid = kid ?? hex(crypto.getRandomValues(new Uint8Array(8)))
  const createdAt = nowMs ?? Date.now()
  const pair = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair
  const publicRaw = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey
  const privateJwk = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey
  const publicJwk: OidcPublicJwk = {
    ...publicRaw,
    kid: resolvedKid,
    alg: "ES256",
    use: "sig",
    createdAt,
  }
  return { kid: resolvedKid, createdAt, publicJwk, privateJwk }
}

/** Encrypts a private JWK under a key derived from `SIGNING_KEY` for storage in DO SQLite. */
export const sealOidcKey = async (
  privateJwk: JsonWebKey,
  signingKey: string,
  kid: string,
): Promise<SealedOidcKey> => {
  const aesKey = await deriveSealKey(signingKey)
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES))
  const ad = encoder.encode(`cf-ci/oidc/seal/v1:${kid}`)
  const plaintext = encoder.encode(JSON.stringify(privateJwk))
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce, additionalData: ad },
    aesKey,
    plaintext,
  )
  return {
    v: SEAL_VERSION,
    kid,
    nonce: b64urlBytes(nonce),
    ciphertext: b64urlBytes(new Uint8Array(ciphertext)),
  }
}

/** Decrypts a sealed private JWK using `SIGNING_KEY`. Throws `OidcError("unseal_failed")` on tampering or wrong key. */
export const unsealOidcKey = async (
  sealed: SealedOidcKey | string,
  signingKey: string,
  expectedKid?: string,
): Promise<JsonWebKey> => {
  let parsed: unknown = sealed
  if (typeof sealed === "string") {
    try {
      parsed = JSON.parse(sealed) as unknown
    } catch {
      throw new OidcError("unseal_failed", "Malformed sealed key JSON")
    }
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new OidcError("unseal_failed", "Malformed sealed key envelope")
  }
  const envelope = parsed as Partial<SealedOidcKey>
  if (
    envelope.v !== SEAL_VERSION ||
    typeof envelope.kid !== "string" ||
    typeof envelope.nonce !== "string" ||
    typeof envelope.ciphertext !== "string"
  ) {
    throw new OidcError("unseal_failed", "Unsupported sealed key envelope")
  }
  if (expectedKid !== undefined && envelope.kid !== expectedKid) {
    throw new OidcError("unseal_failed", "Sealed key kid mismatch")
  }
  const nonce = unb64urlBytes(envelope.nonce)
  const ciphertext = unb64urlBytes(envelope.ciphertext)
  if (nonce === undefined || nonce.length !== NONCE_BYTES || ciphertext === undefined) {
    throw new OidcError("unseal_failed", "Invalid sealed key encoding")
  }
  const aesKey = await deriveSealKey(signingKey)
  const ad = encoder.encode(`cf-ci/oidc/seal/v1:${envelope.kid}`)
  try {
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: nonce, additionalData: ad },
      aesKey,
      ciphertext,
    )
    const jwk = JSON.parse(decoder.decode(new Uint8Array(plaintext))) as unknown
    if (typeof jwk !== "object" || jwk === null || (jwk as JsonWebKey).kty !== "EC") {
      throw new OidcError("unseal_failed", "Decrypted payload is not an EC JWK")
    }
    return jwk as JsonWebKey
  } catch (err) {
    if (err instanceof OidcError) throw err
    throw new OidcError("unseal_failed", "Failed to decrypt sealed OIDC key")
  }
}

/** Returns standard OIDC discovery metadata with `issuer` normalized without trailing slashes. */
export const openidConfiguration = (issuer: string): OpenIdConfiguration => {
  const normalized = normalizeIssuer(issuer)
  return {
    issuer: normalized,
    jwks_uri: `${normalized}/.well-known/jwks.json`,
    id_token_signing_alg_values_supported: ["ES256"],
    subject_types_supported: ["public"],
    response_types_supported: ["id_token"],
    claims_supported: [
      "sub",
      "aud",
      "iss",
      "exp",
      "iat",
      "nbf",
      "jti",
      "repository",
      "repository_owner",
      "ref",
      "sha",
      "pipeline",
      "job",
      "run_id",
      "attempt",
      "provenance",
      "environment",
      "actor",
    ],
  }
}

/** Builds a public JWKS document, stripping all private key fields (`d`, etc.). */
export const jwksDocument = (keys: ReadonlyArray<OidcPublicJwk>): { readonly keys: ReadonlyArray<JsonWebKey> } => ({
  keys: keys.map((key) => {
    const {
      d: _d,
      p: _p,
      q: _q,
      dp: _dp,
      dq: _dq,
      qi: _qi,
      oth: _oth,
      createdAt: _createdAt,
      ...pub
    } = key as OidcPublicJwk & {
      d?: unknown
      p?: unknown
      q?: unknown
      dp?: unknown
      dq?: unknown
      qi?: unknown
      oth?: unknown
    }
    return {
      ...pub,
      alg: "ES256",
      use: "sig",
    }
  }),
})

/** Signs an ES256 OIDC JWT with WebCrypto ECDSA P-256 (IEEE P1363 raw r || s signature). */
export const signOidcJwt = async (
  claims: OidcClaimsInput,
  privateJwk: JsonWebKey,
  kid: string,
  nowSec?: number,
): Promise<string> => {
  validateAudience(claims.aud)
  const ttl = claims.ttlSec ?? DEFAULT_TTL_SEC
  if (!Number.isFinite(ttl) || ttl <= 0 || ttl > MAX_TTL_SEC) {
    throw new OidcError("invalid_ttl", `OIDC TTL must be > 0 and <= ${MAX_TTL_SEC} seconds`)
  }
  if (typeof privateJwk.d !== "string" || privateJwk.kty !== "EC") {
    throw new OidcError("invalid_key", "Private JWK must be an EC key with private component 'd'")
  }

  const iat = Math.floor(nowSec ?? Date.now() / 1000)
  const nbf = iat
  const exp = iat + Math.floor(ttl)
  const ref = claims.ref ?? "unknown"
  const sub = `repo:${claims.repository}:ref:${ref}:job:${claims.job}${
    claims.environment ? `:env:${claims.environment}` : ""
  }`
  const repositoryOwner = claims.repository_owner ?? claims.repository.split("/")[0] ?? ""
  const jti = claims.jti ?? hex(crypto.getRandomValues(new Uint8Array(16)))

  const header = { alg: "ES256", typ: "JWT", kid }
  const payload: OidcJwtClaims = {
    iss: normalizeIssuer(claims.iss),
    sub,
    aud: claims.aud,
    iat,
    nbf,
    exp,
    jti,
    repository: claims.repository,
    repository_owner: repositoryOwner,
    ref,
    sha: claims.sha,
    pipeline: claims.pipeline,
    job: claims.job,
    run_id: claims.run_id,
    attempt: claims.attempt,
    provenance: claims.provenance,
    actor: claims.actor,
    ...(claims.environment ? { environment: claims.environment } : {}),
  }

  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`
  let key: CryptoKey
  try {
    key = await crypto.subtle.importKey(
      "jwk",
      privateJwk,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign"],
    )
  } catch {
    throw new OidcError("invalid_key", "Failed to import ECDSA P-256 private JWK")
  }

  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    encoder.encode(signingInput),
  )
  return `${signingInput}.${b64urlBytes(new Uint8Array(signature))}`
}

/** Verifies an ES256 OIDC JWT against a JWKS set, checking signature, `iss`, `aud`, `nbf`, and `exp`. */
export const verifyOidcJwt = async (
  token: string,
  jwks: ReadonlyArray<OidcPublicJwk>,
  expectedAudience: string,
  expectedIssuer: string,
  nowSec?: number,
): Promise<OidcJwtClaims> => {
  const parts = token.split(".")
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new OidcError("invalid_token", "JWT must have 3 non-empty segments")
  }
  const [headerPart, payloadPart, sigPart] = parts

  const rawHeader = decodeJsonPart(headerPart)
  if (typeof rawHeader !== "object" || rawHeader === null) {
    throw new OidcError("invalid_token", "JWT header must be an object")
  }
  const header = rawHeader as { readonly alg?: unknown; readonly kid?: unknown }
  if (header.alg !== "ES256") {
    throw new OidcError("invalid_token", "Unsupported JWT algorithm")
  }
  if (typeof header.kid !== "string" || header.kid.length === 0) {
    throw new OidcError("unknown_kid", "JWT header missing kid")
  }

  const publicJwk = jwks.find((k) => k.kid === header.kid)
  if (publicJwk === undefined) {
    throw new OidcError("unknown_kid", `Unknown signing key: ${header.kid}`)
  }

  const sigBytes = unb64urlBytes(sigPart)
  if (sigBytes === undefined) {
    throw new OidcError("invalid_signature", "Malformed JWT signature encoding")
  }

  let verifyKey: CryptoKey
  try {
    verifyKey = await crypto.subtle.importKey(
      "jwk",
      publicJwk,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    )
  } catch {
    throw new OidcError("invalid_key", "Failed to import public JWK for verification")
  }

  const valid = await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    verifyKey,
    sigBytes,
    encoder.encode(`${headerPart}.${payloadPart}`),
  )
  if (!valid) {
    throw new OidcError("invalid_signature", "JWT signature verification failed")
  }

  const rawPayload = decodeJsonPart(payloadPart)
  if (typeof rawPayload !== "object" || rawPayload === null) {
    throw new OidcError("invalid_token", "JWT payload must be an object")
  }
  const claims = rawPayload as Partial<OidcJwtClaims>

  const normalizedExpectedIssuer = normalizeIssuer(expectedIssuer)
  if (typeof claims.iss !== "string" || normalizeIssuer(claims.iss) !== normalizedExpectedIssuer) {
    throw new OidcError("invalid_issuer", "JWT issuer mismatch")
  }

  const audMatch = Array.isArray(claims.aud)
    ? claims.aud.includes(expectedAudience)
    : claims.aud === expectedAudience
  if (!audMatch) {
    throw new OidcError("invalid_audience", "JWT audience mismatch")
  }

  const now = Math.floor(nowSec ?? Date.now() / 1000)
  if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp) || now >= claims.exp) {
    throw new OidcError("expired", "JWT has expired")
  }
  if (typeof claims.nbf === "number" && Number.isFinite(claims.nbf) && now < claims.nbf) {
    throw new OidcError("not_before", "JWT is not valid yet")
  }

  return claims as OidcJwtClaims
}
