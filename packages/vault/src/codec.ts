import * as Effect from "effect/Effect"
import { VaultInvalid } from "./errors.ts"

const encoder = new TextEncoder()
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false })

/**
 * Canonical associated-data encoding. A JSON array of fixed domain strings and
 * caller values: unambiguous (lengths are encoded by JSON), key-order fixed by
 * construction, UTF-8 throughout. Every seal in this package binds its full
 * binding through this function, so a ciphertext cannot be moved to another
 * repository, environment, name or version.
 */
export const canonical = (parts: ReadonlyArray<string>): Uint8Array => encoder.encode(JSON.stringify(parts))

export const utf8Encode = (text: string): Uint8Array => encoder.encode(text)

export const utf8Decode = (bytes: Uint8Array): Effect.Effect<string, VaultInvalid> =>
  Effect.try({
    try: () => decoder.decode(new Uint8Array(bytes)),
    catch: () => new VaultInvalid({ reason: "not-utf8" }),
  })

/** Fresh random bytes. Randomness lives here (key material, nonces), never in `plan` or `run`. */
export const randomBytes = (length: number): Effect.Effect<Uint8Array, never> =>
  Effect.sync(() => crypto.getRandomValues(new Uint8Array(length)))

const CHUNK = 0x8000

/** Base64 without Node's Buffer, so this runs in Workers as well as Node. */
export const toBase64 = (bytes: Uint8Array): string => {
  let binary = ""
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
  }
  return btoa(binary)
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/

/** Base64url (JWK alphabet), without padding. */
export const toBase64Url = (bytes: Uint8Array): string =>
  toBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")

export const fromBase64Url = (text: string): Effect.Effect<Uint8Array, VaultInvalid> => {
  if (text === "" || !/^[A-Za-z0-9-_]*$/.test(text)) return Effect.fail(new VaultInvalid({ reason: "bad-base64" }))
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4)
  return fromBase64(padded)
}

export const fromBase64 = (text: string): Effect.Effect<Uint8Array, VaultInvalid> => {
  if (text === "" || !BASE64.test(text) || text.length % 4 !== 0) {
    return Effect.fail(new VaultInvalid({ reason: "bad-base64" }))
  }
  return Effect.try({
    try: () => {
      const binary = atob(text)
      const out = new Uint8Array(binary.length)
      for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
      return out
    },
    catch: () => new VaultInvalid({ reason: "bad-base64" }),
  })
}
