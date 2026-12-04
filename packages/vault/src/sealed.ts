import * as Effect from "effect/Effect"
import { canonical, fromBase64, fromBase64Url, randomBytes, toBase64, toBase64Url } from "./codec.ts"
import { VaultDecryptFailed, VaultInvalid, type VaultError } from "./errors.ts"

/**
 * Sealed-to-public-key import path. `ci secrets set` seals locally (the CLI
 * never sees the KEK); the server opens with the wrapped private key.
 *
 * Construction: P-256 ECDH (an ephemeral CLI key with the vault's public key)
 * + HKDF-SHA-256 + AES-256-GCM. The HKDF info binds repository, environment
 * and name, and the AES-GCM associated data binds the same triple again, so a
 * sealed blob cannot be redirected to another name or environment. The vault
 * private key at rest is itself wrapped by the KEK (domain
 * `cf-ci/vault/seal-key/v1`).
 */

export interface SealBinding {
  readonly repository: string
  readonly environment: string
  readonly name: string
}

/** The vault's seal identity: the public key (base64 raw uncompressed point) plus the KEK-wrapped private JWK. */
export interface WrappedSealKey {
  readonly v: 1
  readonly kid: string
  readonly nonce: string
  readonly wrapped: string
  readonly publicKey: string
}

/** A CLI-produced sealed blob for one secret name. */
export interface SealedImport {
  readonly v: 1
  /** Ephemeral P-256 public key (base64 raw uncompressed point). */
  readonly eph: string
  readonly nonce: string
  readonly data: string
}

const NONCE_BYTES = 12

/** The ECDH calls as WebCrypto defines them: Node's and Cloudflare's own types disagree about these shapes. */
interface Ecdh {
  generateKey(algorithm: { readonly name: "ECDH"; readonly namedCurve: "P-256" }, extractable: boolean, uses: Array<"deriveBits">): Promise<{ readonly publicKey: CryptoKey; readonly privateKey: CryptoKey }>
  deriveBits(algorithm: { readonly name: "ECDH"; readonly public: CryptoKey }, key: CryptoKey, length: number): Promise<ArrayBuffer>
  exportKey(format: "raw", key: CryptoKey): Promise<ArrayBuffer>
  exportKey(format: "jwk", key: CryptoKey): Promise<JsonWebKey>
}
const ecdh = crypto.subtle as unknown as Ecdh

const sealInfo = (binding: SealBinding): Uint8Array =>
  canonical(["cf-ci/vault/seal/v1", binding.repository, binding.environment, binding.name])

const importEcdhPublic = (raw: Uint8Array): Effect.Effect<CryptoKey, VaultDecryptFailed> =>
  Effect.tryPromise({
    try: () => crypto.subtle.importKey("raw", new Uint8Array(raw), { name: "ECDH", namedCurve: "P-256" }, false, []),
    catch: () => new VaultDecryptFailed({}),
  })

const hkdfAesKey = (input: {
  readonly sharedBits: ArrayBuffer
  readonly salt: Uint8Array
  readonly info: Uint8Array
}): Effect.Effect<CryptoKey, VaultDecryptFailed> =>
  Effect.gen(function*() {
    const hkdfKey = yield* Effect.tryPromise({
      try: () => crypto.subtle.importKey("raw", input.sharedBits, { name: "HKDF" }, false, ["deriveBits"]),
      catch: () => new VaultDecryptFailed({}),
    })
    const bits = yield* Effect.tryPromise({
      try: () =>
        crypto.subtle.deriveBits(
          { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(input.salt), info: new Uint8Array(input.info) },
          hkdfKey,
          256,
        ),
      catch: () => new VaultDecryptFailed({}),
    })
    return yield* Effect.tryPromise({
      try: () => crypto.subtle.importKey("raw", bits, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]),
      catch: () => new VaultDecryptFailed({}),
    })
  })

const sha256 = (bytes: Uint8Array): Effect.Effect<Uint8Array, VaultDecryptFailed> =>
  Effect.tryPromise({
    try: () => crypto.subtle.digest("SHA-256", new Uint8Array(bytes)).then((d) => new Uint8Array(d)),
    catch: () => new VaultDecryptFailed({}),
  })

/** Generates the vault's seal keypair. The private JWK is returned once, for immediate wrapping; it is never stored raw. */
export const generateSealKeypair = (): Effect.Effect<{ readonly publicKey: string; readonly privateJwk: string }, VaultDecryptFailed> =>
  Effect.gen(function*() {
    const pair = yield* Effect.tryPromise({
      try: () => ecdh.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]),
      catch: () => new VaultDecryptFailed({}),
    })
    const raw = yield* Effect.tryPromise({
      try: () => ecdh.exportKey("raw", pair.publicKey),
      catch: () => new VaultDecryptFailed({}),
    })
    const jwk = yield* Effect.tryPromise({
      try: () => ecdh.exportKey("jwk", pair.privateKey),
      catch: () => new VaultDecryptFailed({}),
    })
    return { publicKey: toBase64(new Uint8Array(raw)), privateJwk: JSON.stringify(jwk) }
  })

/** The raw uncompressed point for a P-256 JWK (`x`, `y` base64url). Used to publish the matching public key. */
export const sealPublicKeyOf = (privateJwk: string): Effect.Effect<string, VaultInvalid> =>
  Effect.gen(function*() {
    const parsed: unknown = yield* Effect.try({
      try: () => JSON.parse(privateJwk) as unknown,
      catch: () => new VaultInvalid({ reason: "bad-seal-key" }),
    })
    if (typeof parsed !== "object" || parsed === null) return yield* new VaultInvalid({ reason: "bad-seal-key" })
    const { x, y } = parsed as { readonly x?: unknown; readonly y?: unknown }
    if (typeof x !== "string" || typeof y !== "string") return yield* new VaultInvalid({ reason: "bad-seal-key" })
    const xb = yield* fromBase64Url(x)
    const yb = yield* fromBase64Url(y)
    if (xb.length !== 32 || yb.length !== 32) return yield* new VaultInvalid({ reason: "bad-seal-key" })
    const point = new Uint8Array(65)
    point[0] = 0x04
    point.set(xb, 1)
    point.set(yb, 33)
    return toBase64(point)
  })

/** Wraps a seal private JWK under the KEK for storage. */
export const wrapSealKey = (input: {
  readonly kek: CryptoKey
  readonly kid: string
  readonly privateJwk: string
  readonly publicKey: string
}): Effect.Effect<WrappedSealKey, VaultDecryptFailed | VaultInvalid> =>
  Effect.gen(function*() {
    const raw = yield* fromBase64(input.publicKey)
    if (raw.length !== 65 || raw[0] !== 0x04) return yield* new VaultInvalid({ reason: "bad-seal-key" })
    const nonce = yield* randomBytes(NONCE_BYTES)
    const ad = canonical(["cf-ci/vault/seal-key/v1"])
    const ciphertext = yield* Effect.tryPromise({
      try: () =>
        crypto.subtle.encrypt(
          { name: "AES-GCM", iv: new Uint8Array(nonce), additionalData: new Uint8Array(ad) },
          input.kek,
          new Uint8Array(new TextEncoder().encode(input.privateJwk)),
        ),
      catch: () => new VaultDecryptFailed({}),
    })
    return { v: 1, kid: input.kid, nonce: toBase64(nonce), wrapped: toBase64(new Uint8Array(ciphertext)), publicKey: input.publicKey }
  })

const unwrapSealPrivate = (kek: CryptoKey, wrapped: WrappedSealKey): Effect.Effect<CryptoKey, VaultError> =>
  Effect.gen(function*() {
    if (wrapped.v !== 1) return yield* new VaultInvalid({ reason: "unknown-envelope" })
    const nonce = yield* fromBase64(wrapped.nonce)
    const ciphertext = yield* fromBase64(wrapped.wrapped)
    if (nonce.length !== NONCE_BYTES) return yield* new VaultInvalid({ reason: "bad-nonce" })
    const ad = canonical(["cf-ci/vault/seal-key/v1"])
    const plaintext = yield* Effect.tryPromise({
      try: () =>
        crypto.subtle.decrypt(
          { name: "AES-GCM", iv: new Uint8Array(nonce), additionalData: new Uint8Array(ad) },
          kek,
          new Uint8Array(ciphertext),
        ),
      catch: () => new VaultDecryptFailed({}),
    })
    const jwk: unknown = yield* Effect.try({
      try: () => JSON.parse(new TextDecoder().decode(plaintext)) as unknown,
      catch: () => new VaultDecryptFailed({}),
    })
    return yield* Effect.tryPromise({
      try: () => crypto.subtle.importKey("jwk", jwk as JsonWebKey, { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]),
      catch: () => new VaultDecryptFailed({}),
    })
  })

/**
 * CLI side: seals `plaintext` to the vault's public key for one
 * (repository, environment, name). The ephemeral key is fresh per call, so two
 * seals of the same value differ.
 */
export const sealForImport = (input: {
  readonly vaultPublicKey: string
  readonly binding: SealBinding
  readonly plaintext: Uint8Array
}): Effect.Effect<SealedImport, VaultError> =>
  Effect.gen(function*() {
    const vaultRaw = yield* fromBase64(input.vaultPublicKey)
    if (vaultRaw.length !== 65 || vaultRaw[0] !== 0x04) return yield* new VaultInvalid({ reason: "bad-seal-key" })
    const vaultPub = yield* importEcdhPublic(vaultRaw)
    const eph = yield* Effect.tryPromise({
      try: () => ecdh.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]),
      catch: () => new VaultDecryptFailed({}),
    })
    const ephRaw = new Uint8Array(
      yield* Effect.tryPromise({
        try: () => ecdh.exportKey("raw", eph.publicKey),
        catch: () => new VaultDecryptFailed({}),
      }),
    )
    const sharedBits = yield* Effect.tryPromise({
      try: () => ecdh.deriveBits({ name: "ECDH", public: vaultPub }, eph.privateKey, 256),
      catch: () => new VaultDecryptFailed({}),
    })
    const info = sealInfo(input.binding)
    const salt = yield* sha256(ephRaw)
    const aesKey = yield* hkdfAesKey({ sharedBits, salt, info })
    const nonce = yield* randomBytes(NONCE_BYTES)
    const ciphertext = yield* Effect.tryPromise({
      try: () =>
        crypto.subtle.encrypt(
          { name: "AES-GCM", iv: new Uint8Array(nonce), additionalData: new Uint8Array(info) },
          aesKey,
          new Uint8Array(input.plaintext),
        ),
      catch: () => new VaultDecryptFailed({}),
    })
    return { v: 1, eph: toBase64(ephRaw), nonce: toBase64(nonce), data: toBase64(new Uint8Array(ciphertext)) }
  })

/**
 * Server side: opens a CLI-produced sealed blob. The binding must match the
 * one the CLI sealed to; anything else fails as `VaultDecryptFailed`,
 * indistinguishably from tampering.
 */
export const openSealed = (input: {
  readonly kek: CryptoKey
  readonly sealKey: WrappedSealKey
  readonly sealed: SealedImport
  readonly binding: SealBinding
}): Effect.Effect<Uint8Array, VaultError> =>
  Effect.gen(function*() {
    if (input.sealed.v !== 1) return yield* new VaultInvalid({ reason: "unknown-envelope" })
    const ephRaw = yield* fromBase64(input.sealed.eph)
    const nonce = yield* fromBase64(input.sealed.nonce)
    const ciphertext = yield* fromBase64(input.sealed.data)
    if (ephRaw.length !== 65 || ephRaw[0] !== 0x04) return yield* new VaultInvalid({ reason: "bad-seal-key" })
    if (nonce.length !== NONCE_BYTES) return yield* new VaultInvalid({ reason: "bad-nonce" })
    const privateKey = yield* unwrapSealPrivate(input.kek, input.sealKey)
    const ephPub = yield* importEcdhPublic(ephRaw)
    const sharedBits = yield* Effect.tryPromise({
      try: () => ecdh.deriveBits({ name: "ECDH", public: ephPub }, privateKey, 256),
      catch: () => new VaultDecryptFailed({}),
    })
    const info = sealInfo(input.binding)
    const salt = yield* sha256(ephRaw)
    const aesKey = yield* hkdfAesKey({ sharedBits, salt, info })
    const plaintext = yield* Effect.tryPromise({
      try: () =>
        crypto.subtle.decrypt(
          { name: "AES-GCM", iv: new Uint8Array(nonce), additionalData: new Uint8Array(info) },
          aesKey,
          new Uint8Array(ciphertext),
        ),
      catch: () => new VaultDecryptFailed({}),
    })
    return new Uint8Array(plaintext)
  })

export { toBase64Url }
