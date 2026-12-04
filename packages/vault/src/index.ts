/**
 * `@cf-ci/vault`: sealed secrets for `Job.once` deploys.
 *
 * - One KEK (32 random bytes, base64 in an env binding) wraps one random data
 *   key per (repository, environment); values are sealed AES-256-GCM with a
 *   fresh nonce and associated data binding repository, environment, name and
 *   version (`./keys.ts`).
 * - `ci secrets set` seals locally to the vault's P-256 public key without
 *   ever seeing the KEK; the server opens with the KEK-wrapped private key
 *   (`./sealed.ts`).
 * - `VaultStore` (`./store.ts`) is plain functions over a four-method storage
 *   interface, so the server can back it with Durable Object SQLite: `set`
 *   (new version), `open` (values plus an audit row), `list` (metadata only),
 *   `delete`, KEK rotation. Audit rows are append-only.
 * - Names and sizes are validated at the boundary (`./names.ts`); every error
 *   is a tagged constant shape that never carries a value (`./errors.ts`).
 *
 * WebCrypto only: no Cloudflare runtime, no new dependencies.
 */
export * from "./errors.ts"
export * from "./codec.ts"
export * from "./keys.ts"
export * from "./sealed.ts"
export * from "./names.ts"
export * from "./store.ts"
