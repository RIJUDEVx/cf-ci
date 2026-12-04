import * as Effect from "effect/Effect"
import { VaultInvalid, VaultNotFound, VaultStoreFailed, type VaultError } from "./errors.ts"
import { openValue, rewrapDataKey, sealValue, unwrapDataKey, wrapDataKey, type SealedValue, type WrappedDataKey } from "./keys.ts"
import { assertValidName, assertValidValue } from "./names.ts"

/**
 * `VaultStore`: the pure secret layer over a small storage interface, so the
 * server can back it with Durable Object SQLite without this package knowing.
 * The storage holds three key kinds:
 * - `dek/<repo>/<env>`: the wrapped data key (JSON `WrappedDataKey`)
 * - `secret/<repo>/<env>/<name>/v<version>`: one sealed version (JSON `StoredSecret`)
 * - `audit/<timestamp>-<random>`: one audit row per `set`, `open` and `delete`
 *   (JSON `AuditRow`). Audit rows are append-only: no function here deletes an
 *   `audit/` key, and the DO table must refuse deletes under that prefix too.
 *
 * Repositories and environments are part of every key and every associated
 * data, so rows cannot be moved between scopes. `list` surfaces metadata only
 * (names, versions, timestamps, authors); values leave the store only through
 * `open`, which always appends its audit row first.
 */

export interface VaultStorage {
  readonly get: (key: string) => Promise<string | undefined>
  readonly put: (key: string, value: string) => Promise<void>
  readonly delete: (key: string) => Promise<void>
  readonly list: (prefix: string) => Promise<ReadonlyArray<{ readonly key: string; readonly value: string }>>
}

/** Which attempt opened which secrets, and who is accountable for the run. */
export interface OpenReason {
  readonly run: string
  readonly attempt: string
  readonly job: string
  readonly actor: string
}

export interface AuditRow {
  readonly v: 1
  readonly action: "open" | "set" | "delete"
  readonly repository: string
  readonly environment: string
  readonly names: ReadonlyArray<string>
  readonly versions: Readonly<Record<string, number>>
  readonly reason: OpenReason | undefined
  readonly by: string | undefined
  readonly at: number
}

interface StoredSecret extends SealedValue {
  readonly v: 1
  readonly version: number
  readonly createdAt: number
  readonly createdBy: string
}

export interface SecretMeta {
  readonly name: string
  /** Every version ever stored, ascending. The latest opens by default. */
  readonly versions: ReadonlyArray<number>
  readonly updatedAt: number
  readonly by: string
}

const keyOf = (parts: ReadonlyArray<string>): string => parts.map(encodeURIComponent).join("/")
const dekKey = (repository: string, environment: string): string => keyOf(["dek", repository, environment])
const secretPrefix = (repository: string, environment: string): string => keyOf(["secret", repository, environment]) + "/"
const secretKey = (repository: string, environment: string, name: string, version: number): string =>
  keyOf(["secret", repository, environment, name, `v${version}`])

const AUDIT_PREFIX = "audit/"

const liftStore = <A>(run: Promise<A>,verb: string): Effect.Effect<A, VaultStoreFailed> =>
  Effect.tryPromise({
    try: () => run,
    catch: (e) => new VaultStoreFailed({ reason: `storage-${verb}: ${e instanceof Error ? e.message : "failed"}` }),
  })

const parseRow = <A>(text: string, what: "dek" | "secret"): Effect.Effect<A, VaultInvalid> =>
  Effect.try({
    try: () => JSON.parse(text) as A,
    catch: () => new VaultInvalid({ reason: `bad-${what}-row` }),
  })

const versionOfKey = (key: string): number | undefined => {
  const tail = key.split("/").pop()
  if (tail === undefined || !/^v\d+$/.test(tail)) return undefined
  const n = Number.parseInt(tail.slice(1), 10)
  return Number.isSafeInteger(n) ? n : undefined
}

const loadDek = (
  storage: VaultStorage,
  kek: CryptoKey,
  repository: string,
  environment: string,
): Effect.Effect<Uint8Array, VaultError> =>
  Effect.gen(function*() {
    const raw = yield* liftStore(storage.get(dekKey(repository, environment)), "get")
    if (raw === undefined) return yield* new VaultNotFound({ kind: "environment" })
    const wrapped = yield* parseRow<WrappedDataKey>(raw, "dek")
    return yield* unwrapDataKey({ kek, repository, environment, wrapped })
  })

const loadOrCreateDek = (
  storage: VaultStorage,
  kek: CryptoKey,
  kid: string,
  repository: string,
  environment: string,
): Effect.Effect<Uint8Array, VaultError> =>
  Effect.gen(function*() {
    const raw = yield* liftStore(storage.get(dekKey(repository, environment)), "get")
    if (raw !== undefined) {
      const wrapped = yield* parseRow<WrappedDataKey>(raw, "dek")
      return yield* unwrapDataKey({ kek, repository, environment, wrapped })
    }
    const created = yield* wrapDataKey({ kek, kid, repository, environment })
    yield* liftStore(storage.put(dekKey(repository, environment), JSON.stringify(created.wrapped)), "put")
    return created.dek
  })

const appendAudit = (
  storage: VaultStorage,
  row: AuditRow,
): Effect.Effect<AuditRow, VaultStoreFailed> =>
  Effect.gen(function*() {
    const random = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("")
    const key = `${AUDIT_PREFIX}${String(row.at).padStart(15, "0")}-${random}`
    yield* liftStore(storage.put(key, JSON.stringify(row)), "put")
    return row
  })

/**
 * Stores a new version of a secret. Versions start at 1 and increase by one;
 * sealing uses a fresh nonce, so re-storing the same value still changes the row.
 */
export const setSecret = (
  storage: VaultStorage,
  keys: { readonly kek: CryptoKey; readonly kid: string },
  input: {
    readonly repository: string
    readonly environment: string
    readonly name: string
    readonly value: Uint8Array
    readonly by: string
    readonly now: number
  },
): Effect.Effect<{ readonly version: number }, VaultError> =>
  Effect.gen(function*() {
    yield* assertValidName(input.name)
    yield* assertValidValue(input.value)
    const dek = yield* loadOrCreateDek(storage, keys.kek, keys.kid, input.repository, input.environment)
    const rows = yield* liftStore(storage.list(secretPrefix(input.repository, input.environment)), "list")
    let version = 0
    for (const row of rows) {
      const name = decodeURIComponent(row.key.split("/")[3] ?? "")
      if (name !== input.name) continue
      const v = versionOfKey(row.key)
      if (v !== undefined && v > version) version = v
    }
    const next = version + 1
    const sealed = yield* sealValue({
      dek,
      repository: input.repository,
      environment: input.environment,
      name: input.name,
      version: next,
      plaintext: input.value,
    })
    const stored: StoredSecret = { v: 1, ...sealed, version: next, createdAt: input.now, createdBy: input.by }
    yield* liftStore(storage.put(secretKey(input.repository, input.environment, input.name, next), JSON.stringify(stored)), "put")
    yield* appendAudit(storage, {
      v: 1,
      action: "set",
      repository: input.repository,
      environment: input.environment,
      names: [input.name],
      versions: { [input.name]: next },
      reason: undefined,
      by: input.by,
      at: input.now,
    })
    return { version: next }
  })

/**
 * Opens the latest version of each named secret for one attempt. All-or-nothing:
 * a missing name fails the whole open and appends no audit row. On success the
 * returned audit row is the row that was appended; the caller persists it with
 * the run record.
 */
export const openSecrets = (
  storage: VaultStorage,
  keys: { readonly kek: CryptoKey },
  input: {
    readonly repository: string
    readonly environment: string
    readonly names: ReadonlyArray<string>
    readonly reason: OpenReason
    readonly now: number
  },
): Effect.Effect<{ readonly values: Readonly<Record<string, Uint8Array>>; readonly audit: AuditRow }, VaultError> =>
  Effect.gen(function*() {
    const unique = [...new Set(input.names)]
    for (const name of unique) yield* assertValidName(name)
    if (unique.length === 0) return yield* new VaultInvalid({ reason: "no-names" })
    const dek = yield* loadDek(storage, keys.kek, input.repository, input.environment)
    const rows = yield* liftStore(storage.list(secretPrefix(input.repository, input.environment)), "list")
    const latest = new Map<string, { readonly version: number; readonly row: StoredSecret }>()
    for (const row of rows) {
      const parts = row.key.split("/")
      const name = decodeURIComponent(parts[3] ?? "")
      const version = versionOfKey(row.key)
      if (version === undefined) continue
      const parsed = (yield* parseRow<StoredSecret>(row.value, "secret")) as StoredSecret
      if (parsed.v !== 1 || parsed.version !== version) return yield* new VaultInvalid({ reason: "bad-secret-row" })
      const known = latest.get(name)
      if (known === undefined || version > known.version) latest.set(name, { version, row: parsed })
    }
    const values: Record<string, Uint8Array> = {}
    const versions: Record<string, number> = {}
    for (const name of unique) {
      const found = latest.get(name)
      if (found === undefined) return yield* new VaultNotFound({ kind: "secret" })
      values[name] = yield* openValue({
        dek,
        repository: input.repository,
        environment: input.environment,
        name,
        version: found.version,
        sealed: { nonce: found.row.nonce, data: found.row.data },
      })
      versions[name] = found.version
    }
    const audit = yield* appendAudit(storage, {
      v: 1,
      action: "open",
      repository: input.repository,
      environment: input.environment,
      names: unique,
      versions,
      reason: input.reason,
      by: undefined,
      at: input.now,
    })
    return { values, audit }
  })

/** Metadata for every secret in scope: names, versions, timestamps, authors. Never values. */
export const listSecrets = (
  storage: VaultStorage,
  input: { readonly repository: string; readonly environment: string },
): Effect.Effect<{ readonly secrets: ReadonlyArray<SecretMeta> }, VaultError> =>
  Effect.gen(function*() {
    const rows = yield* liftStore(storage.list(secretPrefix(input.repository, input.environment)), "list")
    const byName = new Map<string, { readonly versions: Array<number>; updatedAt: number; by: string }>()
    for (const row of rows) {
      const parts = row.key.split("/")
      const name = decodeURIComponent(parts[3] ?? "")
      const version = versionOfKey(row.key)
      if (version === undefined) continue
      const parsed = (yield* parseRow<StoredSecret>(row.value, "secret")) as StoredSecret
      if (parsed.v !== 1 || parsed.version !== version) return yield* new VaultInvalid({ reason: "bad-secret-row" })
      const known = byName.get(name) ?? { versions: [], updatedAt: 0, by: "" }
      known.versions.push(version)
      if (parsed.createdAt >= known.updatedAt) {
        known.updatedAt = parsed.createdAt
        known.by = parsed.createdBy
      }
      byName.set(name, known)
    }
    const secrets = [...byName.entries()]
      .map(([name, meta]) => ({ name, versions: meta.versions.sort((a, b) => a - b), updatedAt: meta.updatedAt, by: meta.by }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    return { secrets }
  })

/** Deletes every version of a secret. The audit row records the deletion; audit rows themselves are never deleted. */
export const deleteSecret = (
  storage: VaultStorage,
  input: {
    readonly repository: string
    readonly environment: string
    readonly name: string
    readonly by: string
    readonly now: number
  },
): Effect.Effect<void, VaultError> =>
  Effect.gen(function*() {
    yield* assertValidName(input.name)
    const prefix = secretKey(input.repository, input.environment, input.name, 0).replace(/\/v0$/, "/")
    const rows = yield* liftStore(storage.list(prefix), "list")
    const ours = rows.filter((row) => versionOfKey(row.key) !== undefined)
    if (ours.length === 0) return yield* new VaultNotFound({ kind: "secret" })
    for (const row of ours) yield* liftStore(storage.delete(row.key), "delete")
    yield* appendAudit(storage, {
      v: 1,
      action: "delete",
      repository: input.repository,
      environment: input.environment,
      names: [input.name],
      versions: {},
      reason: undefined,
      by: input.by,
      at: input.now,
    })
  })

/** Re-wraps a scope's data key under a new KEK. Values are untouched: they are sealed under the DEK, not the KEK. */
export const rewrapEnvironment = (
  storage: VaultStorage,
  input: {
    readonly oldKek: CryptoKey
    readonly newKek: CryptoKey
    readonly newKid: string
    readonly repository: string
    readonly environment: string
  },
): Effect.Effect<void, VaultError> =>
  Effect.gen(function*() {
    const raw = yield* liftStore(storage.get(dekKey(input.repository, input.environment)), "get")
    if (raw === undefined) return yield* new VaultNotFound({ kind: "environment" })
    const wrapped = yield* parseRow<WrappedDataKey>(raw, "dek")
    const rewrapped = yield* rewrapDataKey({
      oldKek: input.oldKek,
      newKek: input.newKek,
      newKid: input.newKid,
      repository: input.repository,
      environment: input.environment,
      wrapped,
    })
    yield* liftStore(storage.put(dekKey(input.repository, input.environment), JSON.stringify(rewrapped)), "put")
  })

export const decodeSecretRow = (text: string): Effect.Effect<StoredSecret, VaultInvalid> => parseRow<StoredSecret>(text, "secret")
