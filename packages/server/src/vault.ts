import { deleteSecret, generateSealKeypair, listSecrets, openSealed, openSecrets, parseKek, setSecret, utf8Decode, wrapSealKey, type OpenReason, type SealedImport, type SecretMeta, type VaultError, type VaultStorage, type WrappedSealKey } from "@cf-ci/vault"
import { DurableObject } from "cloudflare:workers"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import type { Env } from "./config.ts"
import { sha256 } from "./util.ts"

export type VaultAnswer<A> = { readonly ok: true; readonly value: A } | { readonly ok: false; readonly reason: string }

const reasonOf = (e: VaultError): string =>
  e._tag === "VaultInvalid" ? e.reason : e._tag === "VaultNotFound" ? `no such ${e.kind}` : e._tag === "VaultDecryptFailed" ? "could not be decrypted" : "storage failed"

/**
 * The secrets of one repository. Values are sealed at rest and leave only through `open`, which writes its audit row
 * first. Nothing here decides who may open: the Run checks the grant and the attempt before it calls.
 */
export class Vault extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    const sql = ctx.storage.sql
    sql.exec("create table if not exists vault(key text primary key, value text not null)")
    sql.exec("create trigger if not exists audit_kept before delete on vault when old.key like 'audit/%' begin select raise(abort, 'audit rows are kept'); end")
    sql.exec("create trigger if not exists audit_fixed before update on vault when old.key like 'audit/%' begin select raise(abort, 'audit rows are fixed'); end")
  }

  private readonly rows: VaultStorage = {
    get: async (key) => this.ctx.storage.sql.exec<{ value: string }>("select value from vault where key = ?", key).toArray()[0]?.value,
    put: async (key, value) => { this.ctx.storage.sql.exec("insert into vault values(?,?) on conflict(key) do update set value = excluded.value", key, value) },
    delete: async (key) => { this.ctx.storage.sql.exec("delete from vault where key = ?", key) },
    // Bounds, not LIKE: a name may hold `%` or `_`. No key has a character above U+FFFF.
    list: async (prefix) => this.ctx.storage.sql.exec<{ key: string; value: string }>("select key, value from vault where key >= ? and key < ? order by key", prefix, `${prefix}￿`).toArray(),
  }

  /** One at a time. Sealing waits on WebCrypto, and two first writes would otherwise each make a data key. */
  private tail: Promise<unknown> = Promise.resolve()
  private one<A>(effect: Effect.Effect<A, VaultError>): Promise<VaultAnswer<A>> {
    const next = this.tail.then(async (): Promise<VaultAnswer<A>> => {
      const exit = await Effect.runPromiseExit(effect)
      if (Exit.isSuccess(exit)) return { ok: true, value: exit.value }
      const failed = exit.cause.reasons.find((r) => r._tag === "Fail")
      return { ok: false, reason: failed?._tag === "Fail" ? reasonOf(failed.error) : "internal error" }
    })
    this.tail = next.catch(() => undefined)
    return next
  }
  private keys() {
    const kek = this.env.VAULT_KEK
    return Effect.gen(function* () {
      return { kek: yield* parseKek(kek), kid: (yield* Effect.promise(() => sha256(`kid\n${kek}`))).slice(0, 16) }
    })
  }
  private sealKey(): Effect.Effect<WrappedSealKey, VaultError> {
    const self = this
    return Effect.gen(function* () {
      const held = yield* Effect.promise(() => self.rows.get("seal"))
      if (held !== undefined) return JSON.parse(held) as WrappedSealKey
      const { kek, kid } = yield* self.keys()
      const pair = yield* generateSealKeypair()
      const wrapped = yield* wrapSealKey({ kek, kid, ...pair })
      yield* Effect.promise(() => self.rows.put("seal", JSON.stringify(wrapped)))
      return wrapped
    })
  }

  publicKey(): Promise<VaultAnswer<string>> { return this.one(Effect.map(this.sealKey(), (k) => k.publicKey)) }

  set(repository: string, environment: string, name: string, sealed: SealedImport, by: string): Promise<VaultAnswer<{ readonly version: number }>> {
    const self = this
    return this.one(Effect.gen(function* () {
      const keys = yield* self.keys()
      const value = yield* openSealed({ kek: keys.kek, sealKey: yield* self.sealKey(), sealed, binding: { repository, environment, name } })
      yield* utf8Decode(value) // a secret becomes a header or a variable, so it has to be text
      return yield* setSecret(self.rows, keys, { repository, environment, name, value, by, now: Date.now() })
    }))
  }
  remove(repository: string, environment: string, name: string, by: string): Promise<VaultAnswer<void>> {
    return this.one(deleteSecret(this.rows, { repository, environment, name, by, now: Date.now() }))
  }
  list(repository: string, environment: string): Promise<VaultAnswer<ReadonlyArray<SecretMeta>>> {
    return this.one(Effect.map(listSecrets(this.rows, { repository, environment }), (l) => l.secrets))
  }
  open(repository: string, environment: string, names: ReadonlyArray<string>, reason: OpenReason): Promise<VaultAnswer<Readonly<Record<string, string>>>> {
    const self = this
    return this.one(Effect.gen(function* () {
      const opened = yield* openSecrets(self.rows, yield* self.keys(), { repository, environment, names, reason, now: Date.now() })
      const out: Record<string, string> = {}
      for (const [name, bytes] of Object.entries(opened.values)) out[name] = yield* utf8Decode(bytes)
      return out
    }))
  }
  audit(limit: number): ReadonlyArray<string> {
    return this.ctx.storage.sql.exec<{ value: string }>("select value from vault where key >= 'audit/' and key < 'audit0' order by key desc limit ?", Math.max(1, Math.min(500, limit))).toArray().map((r) => r.value)
  }
}
