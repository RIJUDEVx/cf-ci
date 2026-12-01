import { Redacted } from "effect"
import { BlobError } from "./validate.ts"
import { assertObjectKey, assertRepo, assertScope } from "./validate.ts"

/** HMAC secret. Always `Redacted`: it never appears in logs, errors or
 *  responses, and the only operation is `Redacted.value` at sign/verify. */
export type Key = Redacted.Redacted<string | Uint8Array>

export interface TurboClaims {
  readonly use: "turbo"
  readonly repo: string
  readonly read: readonly string[]
  readonly write: string | null
  readonly exp: number
}

export interface GetClaims {
  readonly use: "get"
  readonly object: string
  readonly exp: number
}

export interface PutClaims {
  readonly use: "put"
  readonly object: string
  readonly maxBytes: number
  readonly exp: number
}

export type Claims = TurboClaims | GetClaims | PutClaims

export class TokenError extends BlobError {
  constructor(message: string) {
    super(401, message)
    this.name = "TokenError"
  }
}

const encoder = new TextEncoder()

/** Fresh ArrayBuffer-backed copy: Web Crypto's BufferSource rejects the
 *  default `Uint8Array<ArrayBufferLike>` element type. */
const copyBytes = (input: Uint8Array): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(input.byteLength)
  out.set(input)
  return out
}

/** UTF-8 bytes with a concrete ArrayBuffer backing, whatever the lib's
 *  `TextEncoder.encode` declares. */
const utf8 = (text: string): Uint8Array<ArrayBuffer> => copyBytes(encoder.encode(text))

const base64UrlEncode = (bytes: Uint8Array): string => {
  let binary = ""
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")
}

const base64UrlDecode = (value: string): Uint8Array<ArrayBuffer> => {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) throw new TokenError("malformed token encoding")
  const padded = value.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (value.length % 4)) % 4)
  let binary: string
  try {
    binary = atob(padded)
  } catch {
    throw new TokenError("malformed token encoding")
  }
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

const keyBytes = (key: Key): Uint8Array<ArrayBuffer> => {
  const secret = Redacted.value(key)
  return typeof secret === "string" ? utf8(secret) : copyBytes(secret)
}

const importKey = (key: Key): Promise<CryptoKey> =>
  crypto.subtle.importKey("raw", keyBytes(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"])

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null

const assertExp = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new TokenError("invalid exp claim")
  }
  return value
}

/** Strict shape check on the verified payload. The `use` discriminator is
 *  checked first: a token minted for one purpose never validates as another,
 *  even if the remaining fields coincide. Every embedded scope, repo, name,
 *  hash and object is re-validated so a signed-but-sloppy issuer cannot mint
 *  a traversal. */
const checkClaims = (value: unknown): Claims => {
  if (!isRecord(value)) throw new TokenError("invalid token payload")
  if (value["use"] === "turbo") {
    if (typeof value["repo"] !== "string") throw new TokenError("invalid repo claim")
    assertRepo(value["repo"])
    if (!Array.isArray(value["read"]) || value["read"].length > 16) {
      throw new TokenError("invalid read claim")
    }
    for (const scope of value["read"]) {
      if (typeof scope !== "string") throw new TokenError("invalid read claim")
      assertScope(scope, "read scope")
    }
    if (value["write"] !== null) {
      if (typeof value["write"] !== "string") throw new TokenError("invalid write claim")
      assertScope(value["write"], "write scope")
    }
    return {
      use: "turbo",
      repo: value["repo"],
      read: [...value["read"] as Array<string>],
      write: value["write"],
      exp: assertExp(value["exp"]),
    }
  }
  if (value["use"] === "get") {
    if (typeof value["object"] !== "string") throw new TokenError("invalid object claim")
    assertObjectKey(value["object"])
    return { use: "get", object: value["object"], exp: assertExp(value["exp"]) }
  }
  if (value["use"] === "put") {
    if (typeof value["object"] !== "string") throw new TokenError("invalid object claim")
    assertObjectKey(value["object"])
    if (typeof value["maxBytes"] !== "number" || !Number.isInteger(value["maxBytes"]) || value["maxBytes"] < 1) {
      throw new TokenError("invalid maxBytes claim")
    }
    return { use: "put", object: value["object"], maxBytes: value["maxBytes"], exp: assertExp(value["exp"]) }
  }
  throw new TokenError("unknown token use")
}

/** `payload_b64.sig_b64`. Compact, stateless, Web Crypto only. */
export const signToken = async (key: Key, claims: Claims): Promise<string> => {
  const payload = base64UrlEncode(utf8(JSON.stringify(claims)))
  const cryptoKey = await importKey(key)
  const signature = await crypto.subtle.sign("HMAC", cryptoKey, utf8(payload))
  return `${payload}.${base64UrlEncode(new Uint8Array(signature))}`
}

/** Verify signature in native (constant-time) Web Crypto, then shape, then
 *  expiry. `now` and `exp` are unix seconds. Throws `TokenError` (401). */
export const verifyToken = async (key: Key, token: string, now: number): Promise<Claims> => {
  const dot = token.indexOf(".")
  if (dot < 1 || dot === token.length - 1 || token.indexOf(".", dot + 1) !== -1) {
    throw new TokenError("malformed token")
  }
  const payload = token.slice(0, dot)
  const signature = base64UrlDecode(token.slice(dot + 1))
  const cryptoKey = await importKey(key)
  const valid = await crypto.subtle.verify("HMAC", cryptoKey, signature, utf8(payload))
  if (!valid) throw new TokenError("bad token signature")
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder().decode(base64UrlDecode(payload)))
  } catch {
    throw new TokenError("invalid token payload")
  }
  const claims = checkClaims(parsed)
  if (now >= claims.exp) throw new TokenError("token expired")
  return claims
}

/** Convenience builders that validate before signing. */
export const signTurbo = async (
  key: Key,
  repo: string,
  read: ReadonlyArray<string>,
  write: string | null,
  exp: number,
): Promise<string> => {
  assertRepo(repo)
  for (const scope of read) assertScope(scope, "read scope")
  if (write !== null) assertScope(write, "write scope")
  return signToken(key, { use: "turbo", repo, read: [...read], write, exp })
}

export const signGet = async (key: Key, object: string, exp: number): Promise<string> => {
  assertObjectKey(object)
  return signToken(key, { use: "get", object, exp })
}

export const signPut = async (key: Key, object: string, maxBytes: number, exp: number): Promise<string> => {
  assertObjectKey(object)
  return signToken(key, { use: "put", object, maxBytes, exp })
}
