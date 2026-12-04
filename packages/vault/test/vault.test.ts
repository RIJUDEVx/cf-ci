import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import {
  VaultDecryptFailed,
  VaultInvalid,
  VaultNotFound,
  assertValidName,
  deleteSecret,
  fromBase64,
  generateKekBytes,
  generateSealKeypair,
  kekToBase64,
  listSecrets,
  openSecrets,
  openSealed,
  parseKek,
  rewrapEnvironment,
  sealForImport,
  sealPublicKeyOf,
  setSecret,
  toBase64,
  utf8Encode,
  wrapSealKey,
  type OpenReason,
  type VaultError,
  type VaultStorage,
} from "../src/index.ts"

const memoryStorage = (): VaultStorage & { readonly rows: Map<string, string> } => {
  const rows = new Map<string, string>()
  return {
    rows,
    get: (key) => Promise.resolve(rows.get(key)),
    put: (key, value) => {
      rows.set(key, value)
      return Promise.resolve()
    },
    delete: (key) => {
      rows.delete(key)
      return Promise.resolve()
    },
    list: (prefix) =>
      Promise.resolve([...rows.entries()].filter(([k]) => k.startsWith(prefix)).map(([key, value]) => ({ key, value }))),
  }
}

const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect)

const setup = async () => {
  const storage = memoryStorage()
  const kekBytes = await run(generateKekBytes())
  const kek = await run(parseKek(kekToBase64(kekBytes)))
  return { storage, kek, kekBytes }
}

const REASON: OpenReason = { run: "run1", attempt: "run1.ship..1", job: "ship", actor: "octocat" }
const SCOPE = { repository: "acme/shop", environment: "production" }
const MARKER = "supersecret-marker-9f8b7a6c5d4e3f2a1b0c"

describe("names and sizes", () => {
  it("accepts a normal name", async () => {
    await run(assertValidName("CLOUDFLARE_API_TOKEN"))
  })

  it.each(["lowercase", "9LIVES", "", "A".repeat(129), "HAS-DASH", "HAS SPACE", "GITHUB_TOKEN", "CF_CI_KEY", "PATH", "HOME", "NODE_OPTIONS", "LD_PRELOAD", "DYLD_FALLBACK_PATH"])(
    "rejects %j without echoing it usefully",
    async (name) => {
      const error = await run(assertValidName(name).pipe(Effect.flip))
      expect(error).toBeInstanceOf(VaultInvalid)
      // The error carries a fixed reason, never the offending name or a value.
      expect(JSON.stringify(error)).not.toContain(MARKER)
      expect((error as VaultInvalid).reason).toMatch(/^(bad-name|reserved-name)$/)
    },
  )
})

describe("set and open", () => {
  it("round-trips a value and versions it", async () => {
    const { storage, kek } = await setup()
    const first = await run(setSecret(storage, { kek, kid: "k1" }, { ...SCOPE, name: "TOKEN", value: utf8Encode(MARKER), by: "op", now: 100 }))
    expect(first.version).toBe(1)
    const second = await run(setSecret(storage, { kek, kid: "k1" }, { ...SCOPE, name: "TOKEN", value: utf8Encode("v2"), by: "op", now: 200 }))
    expect(second.version).toBe(2)
    const opened = await run(openSecrets(storage, { kek }, { ...SCOPE, names: ["TOKEN"], reason: REASON, now: 300 }))
    expect(new TextDecoder().decode(opened.values["TOKEN"])).toBe("v2")
    expect(opened.audit).toMatchObject({ action: "open", names: ["TOKEN"], versions: { TOKEN: 2 }, reason: REASON })
  })

  it("re-sealing the same value changes the stored row (fresh nonce)", async () => {
    const { storage, kek } = await setup()
    await run(setSecret(storage, { kek, kid: "k1" }, { ...SCOPE, name: "TOKEN", value: utf8Encode(MARKER), by: "op", now: 1 }))
    await run(setSecret(storage, { kek, kid: "k1" }, { ...SCOPE, name: "TOKEN", value: utf8Encode(MARKER), by: "op", now: 2 }))
    const rows = [...storage.rows.values()]
    const datas = rows.filter((r) => r.includes("\"createdBy\"")).map((r) => (JSON.parse(r) as { data: string }).data)
    expect(datas).toHaveLength(2)
    expect(datas[0]).not.toBe(datas[1])
  })

  it("refuses values over 64 KiB", async () => {
    const { storage, kek } = await setup()
    const big = new Uint8Array(64 * 1024 + 1)
    const error = await run(setSecret(storage, { kek, kid: "k1" }, { ...SCOPE, name: "TOKEN", value: big, by: "op", now: 1 }).pipe(Effect.flip))
    expect(error).toBeInstanceOf(VaultInvalid)
    expect(JSON.stringify(error)).not.toContain("A".repeat(100))
  })

  it("opening an unknown name fails the whole open and appends no audit", async () => {
    const { storage, kek } = await setup()
    await run(setSecret(storage, { kek, kid: "k1" }, { ...SCOPE, name: "TOKEN", value: utf8Encode(MARKER), by: "op", now: 1 }))
    const auditsBefore = [...storage.rows.keys()].filter((k) => k.startsWith("audit/")).length
    const error = await run(
      openSecrets(storage, { kek }, { ...SCOPE, names: ["TOKEN", "MISSING"], reason: REASON, now: 2 }).pipe(Effect.flip),
    )
    expect(error).toBeInstanceOf(VaultNotFound)
    expect([...storage.rows.keys()].filter((k) => k.startsWith("audit/"))).toHaveLength(auditsBefore)
  })

  it("opening from a scope with no data key reports the environment, not the secret", async () => {
    const { storage, kek } = await setup()
    const error = await run(
      openSecrets(storage, { kek }, { ...SCOPE, names: ["TOKEN"], reason: REASON, now: 1 }).pipe(Effect.flip),
    )
    expect(error).toBeInstanceOf(VaultNotFound)
    expect((error as VaultNotFound).kind).toBe("environment")
  })
})

describe("binding and tampering", () => {
  it("a value opened under the wrong KEK fails without naming the value", async () => {
    const { storage, kek } = await setup()
    await run(setSecret(storage, { kek, kid: "k1" }, { ...SCOPE, name: "TOKEN", value: utf8Encode(MARKER), by: "op", now: 1 }))
    const otherKek = await run(parseKek(kekToBase64(await run(generateKekBytes()))))
    const error = await run(openSecrets(storage, { kek: otherKek }, { ...SCOPE, names: ["TOKEN"], reason: REASON, now: 2 }).pipe(Effect.flip))
    expect(error).toBeInstanceOf(VaultDecryptFailed)
    expect(JSON.stringify(error)).not.toContain(MARKER)
  })

  it("a scope with no data key reports the environment, never a value", async () => {
    const { storage, kek } = await setup()
    const error = await run(
      openSecrets(storage, { kek }, { ...SCOPE, repository: "acme/other", names: ["TOKEN"], reason: REASON, now: 2 }).pipe(Effect.flip),
    )
    expect(error).toBeInstanceOf(VaultNotFound)
    expect((error as VaultNotFound).kind).toBe("environment")
    expect(JSON.stringify(error)).not.toContain(MARKER)
  })

  it("a tampered ciphertext row fails to open", async () => {
    const { storage, kek } = await setup()
    await run(setSecret(storage, { kek, kid: "k1" }, { ...SCOPE, name: "TOKEN", value: utf8Encode(MARKER), by: "op", now: 1 }))
    const key = [...storage.rows.keys()].find((k) => k.includes("/TOKEN/"))!
    const row = JSON.parse(storage.rows.get(key)!) as { data: string; nonce: string }
    const data = await run(fromBase64(row.data))
    data[0] = (data[0]! + 1) % 256
    storage.rows.set(key, JSON.stringify({ ...row, data: toBase64(data) }))
    const error = await run(openSecrets(storage, { kek }, { ...SCOPE, names: ["TOKEN"], reason: REASON, now: 2 }).pipe(Effect.flip))
    expect(error).toBeInstanceOf(VaultDecryptFailed)
    expect(JSON.stringify(error)).not.toContain(MARKER)
  })

  it("a wrapped data key moved to another environment does not open", async () => {
    const { storage, kek } = await setup()
    await run(setSecret(storage, { kek, kid: "k1" }, { ...SCOPE, name: "TOKEN", value: utf8Encode(MARKER), by: "op", now: 1 }))
    const dekKey = [...storage.rows.keys()].find((k) => k.startsWith("dek/"))!
    const dekRow = storage.rows.get(dekKey)!
    storage.rows.set(dekKey.replace("production", "staging"), dekRow)
    // The moved DEK row is bound to "production": unwrapping it under
    // "staging" fails, so the moved key never opens anything.
    const error = await run(
      openSecrets(storage, { kek }, { ...SCOPE, environment: "staging", names: ["TOKEN"], reason: REASON, now: 2 }).pipe(Effect.flip),
    )
    expect(error).toBeInstanceOf(VaultDecryptFailed)
    expect(JSON.stringify(error)).not.toContain(MARKER)
  })
})

describe("rotation", () => {
  it("rewrap moves to the new KEK; the old KEK stops working, values intact", async () => {
    const { storage, kek } = await setup()
    await run(setSecret(storage, { kek, kid: "k1" }, { ...SCOPE, name: "TOKEN", value: utf8Encode(MARKER), by: "op", now: 1 }))
    const newKek = await run(parseKek(kekToBase64(await run(generateKekBytes()))))
    await run(rewrapEnvironment(storage, { oldKek: kek, newKek, newKid: "k2", ...SCOPE }))
    const opened = await run(openSecrets(storage, { kek: newKek }, { ...SCOPE, names: ["TOKEN"], reason: REASON, now: 2 }))
    expect(new TextDecoder().decode(opened.values["TOKEN"])).toBe(MARKER)
    const stale = await run(openSecrets(storage, { kek }, { ...SCOPE, names: ["TOKEN"], reason: REASON, now: 3 }).pipe(Effect.flip))
    expect(stale).toBeInstanceOf(VaultDecryptFailed)
    expect(JSON.stringify(stale)).not.toContain(MARKER)
  })

  it("rewrap with the wrong old KEK fails and keeps the current wrapping", async () => {
    const { storage, kek } = await setup()
    await run(setSecret(storage, { kek, kid: "k1" }, { ...SCOPE, name: "TOKEN", value: utf8Encode(MARKER), by: "op", now: 1 }))
    const wrong = await run(parseKek(kekToBase64(await run(generateKekBytes()))))
    const newKek = await run(parseKek(kekToBase64(await run(generateKekBytes()))))
    const error = await run(rewrapEnvironment(storage, { oldKek: wrong, newKek, newKid: "k2", ...SCOPE }).pipe(Effect.flip))
    expect(error).toBeInstanceOf(VaultDecryptFailed)
    const still = await run(openSecrets(storage, { kek }, { ...SCOPE, names: ["TOKEN"], reason: REASON, now: 2 }))
    expect(new TextDecoder().decode(still.values["TOKEN"])).toBe(MARKER)
  })
})

describe("list and delete", () => {
  it("lists metadata only: names, versions, timestamps, authors, never values", async () => {
    const { storage, kek } = await setup()
    await run(setSecret(storage, { kek, kid: "k1" }, { ...SCOPE, name: "B_TOKEN", value: utf8Encode(MARKER), by: "alice", now: 10 }))
    await run(setSecret(storage, { kek, kid: "k1" }, { ...SCOPE, name: "A_TOKEN", value: utf8Encode("other"), by: "bob", now: 20 }))
    await run(setSecret(storage, { kek, kid: "k1" }, { ...SCOPE, name: "A_TOKEN", value: utf8Encode("other2"), by: "carol", now: 30 }))
    const listed = await run(listSecrets(storage, SCOPE))
    expect(listed.secrets).toEqual([
      { name: "A_TOKEN", versions: [1, 2], updatedAt: 30, by: "carol" },
      { name: "B_TOKEN", versions: [1], updatedAt: 10, by: "alice" },
    ])
    expect(JSON.stringify(listed)).not.toContain(MARKER)
  })

  it("deletes every version, audits, and never touches audit rows", async () => {
    const { storage, kek } = await setup()
    await run(setSecret(storage, { kek, kid: "k1" }, { ...SCOPE, name: "TOKEN", value: utf8Encode(MARKER), by: "op", now: 1 }))
    await run(setSecret(storage, { kek, kid: "k1" }, { ...SCOPE, name: "TOKEN", value: utf8Encode("v2"), by: "op", now: 2 }))
    const auditsBefore = [...storage.rows.keys()].filter((k) => k.startsWith("audit/")).length
    expect(auditsBefore).toBeGreaterThan(0)
    await run(deleteSecret(storage, { ...SCOPE, name: "TOKEN", by: "op", now: 3 }))
    expect((await run(listSecrets(storage, SCOPE))).secrets).toEqual([])
    const auditsAfter = [...storage.rows.keys()].filter((k) => k.startsWith("audit/"))
    expect(auditsAfter.length).toBe(auditsBefore + 1)
    const missing = await run(deleteSecret(storage, { ...SCOPE, name: "TOKEN", by: "op", now: 4 }).pipe(Effect.flip))
    expect(missing).toBeInstanceOf(VaultNotFound)
  })
})

describe("sealed imports", () => {
  const sealSetup = async () => {
    const { kek } = await setup()
    const pair = await run(generateSealKeypair())
    const publicKey = await run(sealPublicKeyOf(pair.privateJwk))
    const sealKey = await run(wrapSealKey({ kek, kid: "k1", privateJwk: pair.privateJwk, publicKey }))
    return { kek, sealKey, publicKey }
  }

  it("round-trips a CLI seal to the vault public key", async () => {
    const { kek, sealKey, publicKey } = await sealSetup()
    const sealed = await run(sealForImport({ vaultPublicKey: publicKey, binding: { ...SCOPE, name: "TOKEN" }, plaintext: utf8Encode(MARKER) }))
    const opened = await run(openSealed({ kek, sealKey, sealed, binding: { ...SCOPE, name: "TOKEN" } }))
    expect(new TextDecoder().decode(opened)).toBe(MARKER)
  })

  it("two seals of the same value differ, and both open", async () => {
    const { kek, sealKey, publicKey } = await sealSetup()
    const binding = { ...SCOPE, name: "TOKEN" }
    const a = await run(sealForImport({ vaultPublicKey: publicKey, binding, plaintext: utf8Encode(MARKER) }))
    const b = await run(sealForImport({ vaultPublicKey: publicKey, binding, plaintext: utf8Encode(MARKER) }))
    expect(a.data).not.toBe(b.data)
    for (const sealed of [a, b]) {
      expect(new TextDecoder().decode(await run(openSealed({ kek, sealKey, sealed, binding })))).toBe(MARKER)
    }
  })

  it("wrong binding, wrong KEK, or tampering all fail without the value", async () => {
    const { kek, sealKey, publicKey } = await sealSetup()
    const sealed = await run(sealForImport({ vaultPublicKey: publicKey, binding: { ...SCOPE, name: "TOKEN" }, plaintext: utf8Encode(MARKER) }))
    const otherKek = await run(parseKek(kekToBase64(await run(generateKekBytes()))))
    const cases: Array<Effect.Effect<unknown, VaultError>> = [
      openSealed({ kek, sealKey, sealed, binding: { ...SCOPE, name: "OTHER" } }),
      openSealed({ kek, sealKey, sealed, binding: { ...SCOPE, environment: "staging", name: "TOKEN" } }),
      openSealed({ kek: otherKek, sealKey, sealed, binding: { ...SCOPE, name: "TOKEN" } }),
      openSealed({ kek, sealKey, sealed: { ...sealed, data: toBase64(new Uint8Array([1, 2, 3])) }, binding: { ...SCOPE, name: "TOKEN" } }),
    ]
    for (const attempt of cases) {
      const error = await run(attempt.pipe(Effect.flip))
      expect(error).toBeInstanceOf(VaultDecryptFailed)
      expect(JSON.stringify(error)).not.toContain(MARKER)
    }
  })
})

describe("error shapes", () => {
  it("every failure is a fixed tagged shape with no value in it", async () => {
    const { storage, kek } = await setup()
    const failures: Array<Effect.Effect<unknown, VaultError>> = [
      setSecret(storage, { kek, kid: "k1" }, { ...SCOPE, name: "bad name", value: utf8Encode(MARKER), by: "op", now: 1 }),
      setSecret(storage, { kek, kid: "k1" }, { ...SCOPE, name: "GITHUB_EVIL", value: utf8Encode(MARKER), by: "op", now: 1 }),
      openSecrets(storage, { kek }, { ...SCOPE, names: [], reason: REASON, now: 1 }),
      parseKek("not-base64!!!"),
    ]
    for (const failure of failures) {
      const error = await run(failure.pipe(Effect.flip))
      expect(error).toHaveProperty("_tag")
      expect(JSON.stringify(error)).not.toContain(MARKER)
    }
  })
})
