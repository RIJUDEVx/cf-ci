import * as Effect from "effect/Effect"
import { canonical, fromBase64, randomBytes, toBase64 } from "./codec.ts"
import { VaultDecryptFailed, VaultInvalid } from "./errors.ts"

/**
 * Key hierarchy. One KEK (32 random bytes, handed in as base64 from an env
 * binding, e.g. Secrets Store) wraps one random 32-byte data key per
 * (repository, environment). Values are sealed under the data key with AES-256-GCM,
 * a fresh 12-byte nonce per seal, and associated data binding repository,
 * environment, name and version. The wrapped data key is itself bound to
 * repository and environment, so a wrapped key cannot be moved either.
 *
 * Envelope domains (first canonical element) keep the three uses apart:
 * - `cf-ci/vault/dek/v1`: a wrapped data key
 * - `cf-ci/vault/value/v1`: a sealed secret value
 * - `cf-ci/vault/seal-key/v1`: the wrapped ECDH private key for sealed imports
 * - `cf-ci/vault/seal/v1`: a sealed-to-public-key import (see `./sealed.ts`)
 */

export const KEK_BYTES = 32
export const DEK_BYTES = 32
export const NONCE_BYTES = 12

export interface KeyPair {
  readonly kek: CryptoKey
  readonly kid: string
}

const importAesKey = (bytes: Uint8Array): Effect.Effect<CryptoKey, VaultDecryptFailed> =>
  Effect.tryPromise({
    try: () => crypto.subtle.importKey("raw", new Uint8Array(bytes), { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]),
    catch: () => new VaultDecryptFailed({}),
  })

/** Parses a base64 KEK binding into an AES-GCM key. Wrong length or encoding is `VaultInvalid`, never silent. */
export const parseKek = (base64: string): Effect.Effect<CryptoKey, VaultInvalid> =>
  Effect.gen(function*() {
    const bytes = yield* fromBase64(base64)
    if (bytes.length !== KEK_BYTES) return yield* new VaultInvalid({ reason: "bad-kek-length" })
    return yield* Effect.tryPromise({
      try: () => crypto.subtle.importKey("raw", new Uint8Array(bytes), { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]),
      catch: () => new VaultInvalid({ reason: "bad-kek" }),
    })
  })

/** 32 fresh random bytes for a new KEK. The caller base64s them into the env binding. */
export const generateKekBytes = (): Effect.Effect<Uint8Array, never> => randomBytes(KEK_BYTES)

export const kekToBase64 = (bytes: Uint8Array): string => toBase64(bytes)

/** A wrapped data key, as stored. `kid` names the KEK that wrapped it, so the server can select the key. */
export interface WrappedDataKey {
  readonly v: 1
  readonly kid: string
  readonly nonce: string
  readonly wrapped: string
}

/** Wraps a fresh random data key under `kek`, bound to this repository and environment. */
export const wrapDataKey = (input: {
  readonly kek: CryptoKey
  readonly kid: string
  readonly repository: string
  readonly environment: string
}): Effect.Effect<{ readonly dek: Uint8Array; readonly wrapped: WrappedDataKey }, VaultInvalid | VaultDecryptFailed> =>
  Effect.gen(function*() {
    const dek = yield* randomBytes(DEK_BYTES)
    const nonce = yield* randomBytes(NONCE_BYTES)
    const ad = canonical(["cf-ci/vault/dek/v1", input.repository, input.environment])
    const ciphertext = yield* Effect.tryPromise({
      try: () => crypto.subtle.encrypt({ name: "AES-GCM", iv: new Uint8Array(nonce), additionalData: new Uint8Array(ad) }, input.kek, new Uint8Array(dek)),
      catch: () => new VaultDecryptFailed({}),
    })
    return {
      dek,
      wrapped: { v: 1, kid: input.kid, nonce: toBase64(nonce), wrapped: toBase64(new Uint8Array(ciphertext)) },
    }
  })

/** Unwraps a data key. Wrong KEK, wrong binding, or tampering all fail as `VaultDecryptFailed`, indistinguishably. */
export const unwrapDataKey = (input: {
  readonly kek: CryptoKey
  readonly repository: string
  readonly environment: string
  readonly wrapped: WrappedDataKey
}): Effect.Effect<Uint8Array, VaultInvalid | VaultDecryptFailed> =>
  Effect.gen(function*() {
    if (input.wrapped.v !== 1) return yield* new VaultInvalid({ reason: "unknown-envelope" })
    const nonce = yield* fromBase64(input.wrapped.nonce)
    const ciphertext = yield* fromBase64(input.wrapped.wrapped)
    if (nonce.length !== NONCE_BYTES) return yield* new VaultInvalid({ reason: "bad-nonce" })
    const ad = canonical(["cf-ci/vault/dek/v1", input.repository, input.environment])
    const plaintext = yield* Effect.tryPromise({
      try: () =>
        crypto.subtle.decrypt(
          { name: "AES-GCM", iv: new Uint8Array(nonce), additionalData: new Uint8Array(ad) },
          input.kek,
          new Uint8Array(ciphertext),
        ),
      catch: () => new VaultDecryptFailed({}),
    })
    const dek = new Uint8Array(plaintext)
    if (dek.length !== DEK_BYTES) return yield* new VaultDecryptFailed({})
    return dek
  })

/**
 * KEK rotation: unwraps with the old KEK and re-wraps with the new one under
 * `newKid`. Values are untouched (they are sealed under the DEK, not the KEK).
 */
export const rewrapDataKey = (input: {
  readonly oldKek: CryptoKey
  readonly newKek: CryptoKey
  readonly newKid: string
  readonly repository: string
  readonly environment: string
  readonly wrapped: WrappedDataKey
}): Effect.Effect<WrappedDataKey, VaultInvalid | VaultDecryptFailed> =>
  Effect.gen(function*() {
    const dek = yield* unwrapDataKey({
      kek: input.oldKek,
      repository: input.repository,
      environment: input.environment,
      wrapped: input.wrapped,
    })
    const nonce = yield* randomBytes(NONCE_BYTES)
    const ad = canonical(["cf-ci/vault/dek/v1", input.repository, input.environment])
    const ciphertext = yield* Effect.tryPromise({
      try: () => crypto.subtle.encrypt({ name: "AES-GCM", iv: new Uint8Array(nonce), additionalData: new Uint8Array(ad) }, input.newKek, new Uint8Array(dek)),
      catch: () => new VaultDecryptFailed({}),
    })
    return { v: 1, kid: input.newKid, nonce: toBase64(nonce), wrapped: toBase64(new Uint8Array(ciphertext)) }
  })

/** A sealed secret value, as stored next to its version row. */
export interface SealedValue {
  readonly nonce: string
  readonly data: string
}

/** Seals a value under the data key with a fresh nonce, bound to repo, environment, name and version. */
export const sealValue = (input: {
  readonly dek: Uint8Array
  readonly repository: string
  readonly environment: string
  readonly name: string
  readonly version: number
  readonly plaintext: Uint8Array
}): Effect.Effect<SealedValue, VaultDecryptFailed> =>
  Effect.gen(function*() {
    const key = yield* importAesKey(input.dek)
    const nonce = yield* randomBytes(NONCE_BYTES)
    const ad = canonical(["cf-ci/vault/value/v1", input.repository, input.environment, input.name, String(input.version)])
    const ciphertext = yield* Effect.tryPromise({
      try: () => crypto.subtle.encrypt({ name: "AES-GCM", iv: new Uint8Array(nonce), additionalData: new Uint8Array(ad) }, key, new Uint8Array(input.plaintext)),
      catch: () => new VaultDecryptFailed({}),
    })
    return { nonce: toBase64(nonce), data: toBase64(new Uint8Array(ciphertext)) }
  })

/** Opens a sealed value. Any mismatch (key, binding, tampering) is `VaultDecryptFailed`, indistinguishably. */
export const openValue = (input: {
  readonly dek: Uint8Array
  readonly repository: string
  readonly environment: string
  readonly name: string
  readonly version: number
  readonly sealed: SealedValue
}): Effect.Effect<Uint8Array, VaultInvalid | VaultDecryptFailed> =>
  Effect.gen(function*() {
    const nonce = yield* fromBase64(input.sealed.nonce)
    const ciphertext = yield* fromBase64(input.sealed.data)
    if (nonce.length !== NONCE_BYTES) return yield* new VaultInvalid({ reason: "bad-nonce" })
    const key = yield* importAesKey(input.dek)
    const ad = canonical(["cf-ci/vault/value/v1", input.repository, input.environment, input.name, String(input.version)])
    const plaintext = yield* Effect.tryPromise({
      try: () =>
        crypto.subtle.decrypt(
          { name: "AES-GCM", iv: new Uint8Array(nonce), additionalData: new Uint8Array(ad) },
          key,
          new Uint8Array(ciphertext),
        ),
      catch: () => new VaultDecryptFailed({}),
    })
    return new Uint8Array(plaintext)
  })
