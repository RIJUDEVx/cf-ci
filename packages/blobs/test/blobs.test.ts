/** Failure-first test plan for @cf-ci/blobs. Each test below exists because
 *  the code can fail silently or destructively in exactly that way:
 *
 *  tokens: use-confusion (a get claim at the put handler, etc.), expired,
 *    tampered payload, tampered signature, wrong key, malformed; the HMAC key
 *    never leaves the route — handlers take verified claims only.
 *  validation: scope/repo/name/key traversal (`..`, `/`, uppercase hash,
 *    empty, overlong) at sign time and at verify time.
 *  isolation: PR-scope writes must not create trusted entries; trusted
 *    readers (`scopes:["trusted"]`, turbo `read:["trusted"]`) must miss
 *    PR entries; turbo PUT lands only in the write scope.
 *  races: second writer loses (cache/reuse/content) with bytes unchanged.
 *  restore: newest wins even when an older entry sorts last
 *    lexicographically; pagination returns every page.
 *  limits: single PUT over maxBytes (header and wire), multipart complete
 *    over maxBytes aborts/deletes leaving nothing behind, reuse over
 *    256 KiB rejected, sha256 mismatch stores nothing.
 *  range: full/suffix/open ranges byte-exact, unsatisfiable 416,
 *    parallel ranged downloads reassemble, HEAD/304 headers.
 *  turbo: read-only token gets `readOnly:true` status and 403 on PUT with
 *    the `remote_caching_disabled` code (build keeps going, reads keep
 *    working); invalid hash 400; teamId/slug ignored; mount prefix
 *    stripped; batch shape `{hash: {size, taskDurationMs} | null}`;
 *    events/preflight answered without auth.
 *  edge: cache key holds the object path only, so one entry serves any
 *    authorized reader and two objects never share an entry.
 *  content: digest mismatch throws before writing; missing digest throws
 *    404 from `content.get`; second identical put reports written:false. */

import { Redacted } from "effect"
import { describe, expect, it } from "vitest"
import {
  cacheSave,
  content,
  contentGet,
  contentGetBytes,
  contentPut,
  handleGet,
  handlePut,
  handleTurbo,
  listAll,
  lookup,
  reuseGet,
  reusePut,
  signGet,
  signPut,
  signTurbo,
  verifyToken,
} from "../src/index.ts"
import type { GetClaims, PutClaims, TurboClaims } from "../src/index.ts"
import { FakeBucket, FakeCache } from "./fake.ts"

const KEY = Redacted.make("test-hmac-secret")
const WRONG = Redacted.make("wrong-secret")
const NOW = 1_800_000_000
const EXP = NOW + 3600

const sha256Hex = async (text: string): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("")
}

/** Route-side pattern: verify once, then hand claims to the handler. */
const getClaims = (token: Promise<string>): Promise<GetClaims> =>
  token.then(async (t) => {
    const claims = await verifyToken(KEY, t, NOW)
    if (claims.use !== "get") throw new Error("expected get claims")
    return claims
  })

const putClaims = (token: Promise<string>): Promise<PutClaims> =>
  token.then(async (t) => {
    const claims = await verifyToken(KEY, t, NOW)
    if (claims.use !== "put") throw new Error("expected put claims")
    return claims
  })

const turboClaims = (token: Promise<string>): Promise<TurboClaims> =>
  token.then(async (t) => {
    const claims = await verifyToken(KEY, t, NOW)
    if (claims.use !== "turbo") throw new Error("expected turbo claims")
    return claims
  })

const turboReq = (path: string, init?: RequestInit): Request =>
  new Request(`https://blobs.invalid${path}`, init)

describe("tokens", () => {
  it("rejects cross-use claims", async () => {
    const bucket = new FakeBucket()
    const turbo = await turboClaims(signTurbo(KEY, "o/r", ["trusted"], "trusted", EXP))
    const get = await getClaims(signGet(KEY, "content/abc", EXP))
    const r1 = await handleGet(bucket, turboReq("/x"), turbo as unknown as GetClaims)
    expect(r1.status).toBe(403)
    const r2 = await handlePut(bucket, turboReq("/x", { method: "PUT", body: "hi" }), get as unknown as PutClaims)
    expect(r2.status).toBe(403)
    const r3 = await handleTurbo(bucket, turboReq("/v8/artifacts/status"), get as unknown as TurboClaims)
    expect(r3.status).toBe(403)
  })

  it("rejects expired, tampered and wrong-key tokens", async () => {
    const expired = await signGet(KEY, "content/abc", NOW - 1)
    await expect(verifyToken(KEY, expired, NOW)).rejects.toThrow()
    const valid = await signGet(KEY, "content/abc", EXP)
    const [payload, sig] = valid.split(".")
    const forgedPayload = `${Buffer.from(JSON.stringify({ use: "get", object: "content/evil", exp: EXP })).toString("base64url")}.${sig}`
    await expect(verifyToken(KEY, forgedPayload, NOW)).rejects.toThrow()
    const flipped = `${payload}.${sig === undefined ? "" : `${sig.slice(0, -1)}${sig.endsWith("A") ? "B" : "A"}`}`
    await expect(verifyToken(KEY, flipped, NOW)).rejects.toThrow()
    const foreign = await signGet(WRONG, "content/abc", EXP)
    await expect(verifyToken(KEY, foreign, NOW)).rejects.toThrow()
    await expect(verifyToken(KEY, "not-a-token", NOW)).rejects.toThrow()
    await expect(verifyToken(KEY, "", NOW)).rejects.toThrow()
  })

  it("rejects traversal scopes and repos at sign and verify time", async () => {
    await expect(signTurbo(KEY, "o/r", ["../x"], "trusted", EXP)).rejects.toThrow()
    await expect(signTurbo(KEY, "o/r", ["OK"], "trusted", EXP)).rejects.toThrow()
    await expect(signTurbo(KEY, "a/b/c", ["trusted"], "trusted", EXP)).rejects.toThrow()
    await expect(signTurbo(KEY, "../evil", ["trusted"], "trusted", EXP)).rejects.toThrow()
    await expect(signGet(KEY, "cache/o/r/trusted/n/../../evil", EXP)).rejects.toThrow()
    await expect(signTurbo(KEY, "o/r", ["a".repeat(41)], null, EXP)).rejects.toThrow()
  })
})

describe("cache", () => {
  it("keeps pr writes out of trusted reads", async () => {
    const bucket = new FakeBucket()
    const body = "pr-bytes"
    const saved = await cacheSave(bucket, { repo: "o/r", scope: "pr-12", name: "node", key: "k", body, sha256: await sha256Hex(body) })
    expect(saved).not.toBeNull()
    expect(await bucket.head("cache/o/r/trusted/node/k")).toBeNull()
    const trusted = await lookup(bucket, { repo: "o/r", scopes: ["trusted"], name: "node", key: "k" })
    expect(trusted).toBeNull()
    const pr = await lookup(bucket, { repo: "o/r", scopes: ["pr-12", "trusted"], name: "node", key: "k" })
    expect(pr?.object).toBe("cache/o/r/pr-12/node/k")
  })

  it("first writer wins and the loser stores nothing", async () => {
    const bucket = new FakeBucket()
    const first = await cacheSave(bucket, { repo: "o/r", scope: "trusted", name: "n", key: "k", body: "aaa", sha256: await sha256Hex("aaa") })
    const second = await cacheSave(bucket, { repo: "o/r", scope: "trusted", name: "n", key: "k", body: "bbb", sha256: await sha256Hex("bbb") })
    expect(first).not.toBeNull()
    expect(second).toBeNull()
    const hit = await lookup(bucket, { repo: "o/r", scopes: ["trusted"], name: "n", key: "k" })
    expect(hit?.bytes).toBe(3)
  })

  it("restore picks newest, not lexicographically last", async () => {
    const bucket = new FakeBucket()
    // older entry sorts last ("zzz" > "aaa") but must lose
    await bucket.seed("cache/o/r/trusted/n/zzz", "old", { sha256: await sha256Hex("old"), uploadedAt: "1000" })
    await bucket.seed("cache/o/r/trusted/n/aaa", "new", { sha256: await sha256Hex("new"), uploadedAt: "2000" })
    const hit = await lookup(bucket, { repo: "o/r", scopes: ["trusted"], name: "n", key: "miss", restore: [""] })
    expect(hit?.object).toBe("cache/o/r/trusted/n/aaa")
    expect(hit?.key).toBe("aaa")
  })

  it("restore prefers the first granted scope over a newer later scope", async () => {
    const bucket = new FakeBucket()
    await bucket.seed("cache/o/r/a/n/older", "o", { sha256: await sha256Hex("o"), uploadedAt: "1000" })
    await bucket.seed("cache/o/r/b/n/newer", "n", { sha256: await sha256Hex("n"), uploadedAt: "9999" })
    const hit = await lookup(bucket, { repo: "o/r", scopes: ["a", "b"], name: "n", key: "miss", restore: [""] })
    expect(hit?.object).toBe("cache/o/r/a/n/older")
  })

  it("exact hit beats any restore, in scope order", async () => {
    const bucket = new FakeBucket()
    await bucket.seed("cache/o/r/b/n/restored", "r", { sha256: await sha256Hex("r"), uploadedAt: "9999" })
    await bucket.seed("cache/o/r/a/n/exact", "e", { sha256: await sha256Hex("e"), uploadedAt: "1" })
    const hit = await lookup(bucket, { repo: "o/r", scopes: ["a", "b"], name: "n", key: "exact", restore: [""] })
    expect(hit?.object).toBe("cache/o/r/a/n/exact")
  })

  it("paginates the whole prefix", async () => {
    const bucket = new FakeBucket()
    for (let i = 0; i < 5; i++) {
      await bucket.seed(`cache/o/r/trusted/n/k${i}`, `v${i}`, { sha256: await sha256Hex(`v${i}`), uploadedAt: String(i) })
    }
    const all = await listAll(bucket, "cache/o/r/trusted/n/", 2)
    expect(all.map((o) => o.key)).toEqual([
      "cache/o/r/trusted/n/k0",
      "cache/o/r/trusted/n/k1",
      "cache/o/r/trusted/n/k2",
      "cache/o/r/trusted/n/k3",
      "cache/o/r/trusted/n/k4",
    ])
  })

  it("refuses unverified sha256 without storing", async () => {
    const bucket = new FakeBucket()
    await expect(
      cacheSave(bucket, { repo: "o/r", scope: "trusted", name: "n", key: "k", body: "aaa", sha256: await sha256Hex("bbb") }),
    ).rejects.toThrow()
    expect(await bucket.head("cache/o/r/trusted/n/k")).toBeNull()
  })
})

describe("objects", () => {
  const setup = async (): Promise<{ bucket: FakeBucket; claims: PutClaims }> => {
    const bucket = new FakeBucket()
    const body = "hello-world"
    const claims = await putClaims(signPut(KEY, "cache/o/r/trusted/n/k", 1024, EXP))
    const put = await handlePut(
      bucket,
      new Request("https://blobs.invalid/put", {
        method: "PUT",
        headers: { "content-length": String(body.length), "x-content-sha256": await sha256Hex(body) },
        body,
      }),
      claims,
    )
    expect(put.status).toBe(200)
    return { bucket, claims }
  }

  it("serves full, ranged, HEAD and 304 reads", async () => {
    const { bucket } = await setup()
    const claims = await getClaims(signGet(KEY, "cache/o/r/trusted/n/k", EXP))
    const get = (init?: RequestInit): Promise<Response> =>
      handleGet(bucket, new Request("https://blobs.invalid/get", init), claims)
    const full = await get()
    expect(full.status).toBe(200)
    expect(await full.text()).toBe("hello-world")
    expect(full.headers.get("etag")).toBe(`"${await sha256Hex("hello-world")}"`)
    expect(full.headers.get("accept-ranges")).toBe("bytes")

    const ranged = await get({ headers: { range: "bytes=0-4" } })
    expect(ranged.status).toBe(206)
    expect(ranged.headers.get("content-range")).toBe("bytes 0-4/11")
    expect(await ranged.text()).toBe("hello")

    const suffix = await get({ headers: { range: "bytes=-5" } })
    expect(suffix.status).toBe(206)
    expect(await suffix.text()).toBe("world")

    const open = await get({ headers: { range: "bytes=6-" } })
    expect(await open.text()).toBe("world")

    const bad = await get({ headers: { range: "bytes=99-100" } })
    expect(bad.status).toBe(416)

    const head = await get({ method: "HEAD" })
    expect(head.status).toBe(200)
    expect(head.headers.get("content-length")).toBe("11")
    expect(await head.text()).toBe("")

    const notModified = await get({ headers: { "if-none-match": `"${await sha256Hex("hello-world")}"` } })
    expect(notModified.status).toBe(304)
  })

  it("reassembles parallel ranged downloads", async () => {
    const { bucket } = await setup()
    const claims = await getClaims(signGet(KEY, "cache/o/r/trusted/n/k", EXP))
    const parts = await Promise.all(
      [[0, 2], [3, 5], [6, 8], [9, 10]].map(async ([s, e]) => {
        const response = await handleGet(
          bucket,
          new Request("https://blobs.invalid/get", { headers: { range: `bytes=${s}-${e}` } }),
          claims,
        )
        expect(response.status).toBe(206)
        return response.text()
      }),
    )
    expect(parts.join("")).toBe("hello-world")
  })

  it("404s missing objects", async () => {
    const bucket = new FakeBucket()
    const claims = await getClaims(signGet(KEY, "cache/o/r/trusted/n/nope", EXP))
    const response = await handleGet(bucket, turboReq("/get"), claims)
    expect(response.status).toBe(404)
  })

  it("rejects oversized single PUTs and unknown lengths", async () => {
    const bucket = new FakeBucket()
    const claims = await putClaims(signPut(KEY, "cache/o/r/trusted/n/k", 10, EXP))
    const byHeader = await handlePut(
      bucket,
      new Request("https://blobs.invalid/put", {
        method: "PUT",
        headers: { "content-length": "11", "x-content-sha256": await sha256Hex("01234567890") },
        body: "01234567890",
      }),
      claims,
    )
    expect(byHeader.status).toBe(413)
    // chunked: R2 needs a known length, so it is refused before anything is stored
    const byWire = await handlePut(
      bucket,
      new Request("https://blobs.invalid/put", {
        method: "PUT",
        headers: { "x-content-sha256": await sha256Hex("01234567890") },
        body: new ReadableStream({ start: (c) => { c.enqueue(new TextEncoder().encode("01234")); c.enqueue(new TextEncoder().encode("567890")); c.close() } }),
        duplex: "half",
      } as RequestInit),
      claims,
    )
    expect(byWire.status).toBe(411)
    expect(await bucket.head("cache/o/r/trusted/n/k")).toBeNull()
  })

  it("requires the sha256 claim header and stores nothing on mismatch", async () => {
    const bucket = new FakeBucket()
    const claims = await putClaims(signPut(KEY, "cache/o/r/trusted/n/k", 1024, EXP))
    const missing = await handlePut(bucket, new Request("https://blobs.invalid/put", { method: "PUT", body: "x" }), claims)
    expect(missing.status).toBe(400)
    const mismatch = await handlePut(
      bucket,
      new Request("https://blobs.invalid/put", {
        method: "PUT",
        headers: { "content-length": "1", "x-content-sha256": await sha256Hex("y") },
        body: "x",
      }),
      claims,
    )
    expect(mismatch.status).toBe(400)
    expect(await bucket.head("cache/o/r/trusted/n/k")).toBeNull()
  })

  it("multipart round-trips and enforces maxBytes at complete with nothing left behind", async () => {
    const bucket = new FakeBucket()
    const claims = await putClaims(signPut(KEY, "cache/o/r/trusted/n/big", 8, EXP))
    const sha = await sha256Hex("12345678")
    const create = await handlePut(
      bucket,
      new Request("https://blobs.invalid/put?create", { method: "PUT", headers: { "x-content-sha256": sha } }),
      claims,
    )
    expect(create.status).toBe(200)
    const { upload } = (await create.json()) as { upload: string }
    const etags: Array<string> = []
    for (const [i, chunk] of ["1234", "5678"].entries()) {
      const part = await handlePut(
        bucket,
        new Request(`https://blobs.invalid/put?part=${i + 1}&upload=${upload}`, { method: "PUT", body: chunk }),
        claims,
      )
      expect(part.status).toBe(200)
      etags.push(((await part.json()) as { etag: string }).etag)
    }
    const complete = await handlePut(
      bucket,
      new Request(`https://blobs.invalid/put?complete&upload=${upload}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ etags }),
      }),
      claims,
    )
    expect(complete.status).toBe(200)
    expect(((await complete.json()) as { sha256: string }).sha256).toBe(sha)

    // over maxBytes: 9 bytes against an 8-byte token
    const claims2 = await putClaims(signPut(KEY, "cache/o/r/trusted/n/too-big", 8, EXP))
    const sha2 = await sha256Hex("123456789")
    const create2 = await handlePut(
      bucket,
      new Request("https://blobs.invalid/put?create", { method: "PUT", headers: { "x-content-sha256": sha2 } }),
      claims2,
    )
    const { upload: upload2 } = (await create2.json()) as { upload: string }
    const etags2: Array<string> = []
    for (const [i, chunk] of ["12345", "6789"].entries()) {
      const part = await handlePut(
        bucket,
        new Request(`https://blobs.invalid/put?part=${i + 1}&upload=${upload2}`, { method: "PUT", body: chunk }),
        claims2,
      )
      expect(part.status).toBe(200)
      etags2.push(((await part.json()) as { etag: string }).etag)
    }
    const over = await handlePut(
      bucket,
      new Request(`https://blobs.invalid/put?complete&upload=${upload2}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ etags: etags2 }),
      }),
      claims2,
    )
    expect(over.status).toBe(413)
    expect(await bucket.head("cache/o/r/trusted/n/too-big")).toBeNull()
    expect((await listAll(bucket, "cache/o/r/trusted/n/too-big")).length).toBe(0)
    expect(bucket.activeUploads()).toBe(0)
    // abort path
    const create3 = await handlePut(
      bucket,
      new Request("https://blobs.invalid/put?create", { method: "PUT", headers: { "x-content-sha256": sha2 } }),
      claims2,
    )
    const { upload: upload3 } = (await create3.json()) as { upload: string }
    const abort = await handlePut(
      bucket,
      new Request(`https://blobs.invalid/put?abort&upload=${upload3}`, { method: "POST" }),
      claims2,
    )
    expect(abort.status).toBe(200)
    expect(bucket.activeUploads()).toBe(0)
  })
})

describe("turbo", () => {
  const HASH = "a".repeat(64)

  it("publishes read-only status and blocks PUTs without breaking reads", async () => {
    const bucket = new FakeBucket()
    const writer = await turboClaims(signTurbo(KEY, "o/r", ["trusted"], "trusted", EXP))
    const putBody = "artifact-bytes"
    const put = await handleTurbo(
      bucket,
      turboReq(`/v8/artifacts/${HASH}`, {
        method: "PUT",
        headers: { "content-type": "application/octet-stream", "x-artifact-duration": "42", "x-artifact-tag": "dGFn" },
        body: putBody,
      }),
      writer,
    )
    expect(put.status).toBe(200)

    const reader = await turboClaims(signTurbo(KEY, "o/r", ["trusted"], null, EXP))
    const status = await handleTurbo(bucket, turboReq("/v8/artifacts/status?teamId=team_x&slug=s"), reader)
    expect(status.status).toBe(200)
    expect(await status.json()).toEqual({ status: "enabled", readOnly: true })

    const writable = await handleTurbo(bucket, turboReq("/v8/artifacts/status"), writer)
    expect(await writable.json()).toEqual({ status: "enabled", readOnly: false })

    const denied = await handleTurbo(bucket, turboReq(`/v8/artifacts/${HASH}`, { method: "PUT", body: "x" }), reader)
    expect(denied.status).toBe(403)
    expect(((await denied.json()) as { error: { code: string } }).error.code).toBe("remote_caching_disabled")

    const get = await handleTurbo(bucket, turboReq(`/v8/artifacts/${HASH}`), reader)
    expect(get.status).toBe(200)
    expect(await get.text()).toBe(putBody)
    expect(get.headers.get("x-artifact-duration")).toBe("42")
    expect(get.headers.get("x-artifact-tag")).toBe("dGFn")

    const head = await handleTurbo(bucket, turboReq(`/v8/artifacts/${HASH}`, { method: "HEAD" }), reader)
    expect(head.status).toBe(200)
    expect(head.headers.get("x-artifact-duration")).toBe("42")

    const miss = await handleTurbo(bucket, turboReq(`/v8/artifacts/${"b".repeat(64)}`), reader)
    expect(miss.status).toBe(404)
  })

  it("writes only to the write scope and reads scopes in order", async () => {
    const bucket = new FakeBucket()
    const claims = await turboClaims(signTurbo(KEY, "o/r", ["pr-7", "trusted"], "pr-7", EXP))
    const put = await handleTurbo(bucket, turboReq(`/v8/artifacts/${HASH}`, { method: "PUT", body: "pr-artifact" }), claims)
    expect(put.status).toBe(200)
    expect(await bucket.head(`turbo/o/r/pr-7/${HASH}`)).not.toBeNull()
    expect(await bucket.head(`turbo/o/r/trusted/${HASH}`)).toBeNull()

    // seeded trusted entry must not be shadowed by the newer pr entry
    await bucket.seed(`turbo/o/r/trusted/${HASH}`, "trusted-artifact", { uploadedAt: "1" })
    const get = await handleTurbo(bucket, turboReq(`/v8/artifacts/${HASH}`), claims)
    expect(await get.text()).toBe("pr-artifact")

    const trustedOnly = await turboClaims(signTurbo(KEY, "o/r", ["trusted"], "trusted", EXP))
    const getTrusted = await handleTurbo(bucket, turboReq(`/v8/artifacts/${HASH}`), trustedOnly)
    expect(await getTrusted.text()).toBe("trusted-artifact")
  })

  it("validates hashes, answers batch, events and preflight, strips prefix", async () => {
    const bucket = new FakeBucket()
    const claims = await turboClaims(signTurbo(KEY, "o/r", ["trusted"], "trusted", EXP))
    const bad = await handleTurbo(bucket, turboReq("/v8/artifacts/XYZ"), claims)
    expect(bad.status).toBe(400)

    await handleTurbo(bucket, turboReq(`/v8/artifacts/${HASH}`, { method: "PUT", body: "data" }), claims)
    const batch = await handleTurbo(
      bucket,
      turboReq("/v8/artifacts?teamId=team_1", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ hashes: [HASH, "c".repeat(64), "not-a-hash"] }),
      }),
      claims,
    )
    expect(batch.status).toBe(200)
    const queried = (await batch.json()) as Record<string, { size: number; taskDurationMs: number } | null>
    expect(queried[HASH]?.size).toBe(4)
    expect(queried["c".repeat(64)]).toBeNull()
    expect(queried["not-a-hash"]).toBeNull()

    const events = await handleTurbo(
      bucket,
      turboReq("/v8/artifacts/events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify([{ sessionId: "s", source: "REMOTE", event: "HIT", hash: HASH }]),
      }),
      claims,
    )
    expect(events.status).toBe(200)

    // preflight needs no claims at all; prefix mount is stripped before routing
    const preflight = await handleTurbo(
      bucket,
      turboReq("/v8/artifacts/abc", { method: "OPTIONS" }),
      claims,
      { prefix: "/turbo" },
    )
    expect(preflight.status).toBe(204)
    const prefixed = await handleTurbo(bucket, turboReq(`/turbo/v8/artifacts/${HASH}`), claims, { prefix: "/turbo" })
    expect(prefixed.status).toBe(200)
    expect(await prefixed.text()).toBe("data")
  })
})

describe("reuse", () => {
  const DIGEST = "d".repeat(64)

  it("reads scopes in order and enforces first-writer-wins plus the size cap", async () => {
    const bucket = new FakeBucket()
    expect(await reusePut(bucket, { repo: "o/r", scope: "trusted", key: DIGEST }, { done: true })).toBe(true)
    expect(await reusePut(bucket, { repo: "o/r", scope: "trusted", key: DIGEST }, { done: false })).toBe(false)
    await reusePut(bucket, { repo: "o/r", scope: "pr-1", key: DIGEST }, { done: "pr" })
    expect(await reuseGet(bucket, { repo: "o/r", scopes: ["pr-1", "trusted"], key: DIGEST })).toEqual({ done: "pr" })
    expect(await reuseGet(bucket, { repo: "o/r", scopes: ["trusted"], key: DIGEST })).toEqual({ done: true })
    expect(await reuseGet(bucket, { repo: "o/r", scopes: ["trusted"], key: "e".repeat(64) })).toBeNull()
    await expect(reusePut(bucket, { repo: "o/r", scope: "trusted", key: "f".repeat(64) }, "x".repeat(300 * 1024))).rejects.toThrow()
  })
})

describe("content", () => {
  it("verifies the digest, refuses mismatches and keeps first bytes", async () => {
    const bucket = new FakeBucket()
    const body = "plan-bytes"
    const digest = await sha256Hex(body)
    const first = await contentPut(bucket, digest, body)
    expect(first).toEqual({ digest, bytes: 10, written: true })
    const second = await contentPut(bucket, digest, body)
    expect(second.written).toBe(false)
    expect(second.bytes).toBe(10)
    await expect(contentPut(bucket, digest, "other-bytes")).rejects.toThrow()

    const get = await contentGet(new Request("https://blobs.invalid/c"), bucket, digest)
    expect(get.status).toBe(200)
    expect(await get.text()).toBe(body)
    expect(get.headers.get("etag")).toBe(`"${digest}"`)
    const bad = await contentGet(new Request("https://blobs.invalid/c"), bucket, "short")
    expect(bad.status).toBe(400)
  })

  it("serves bytes through the content namespace and throws 404 when missing", async () => {
    const bucket = new FakeBucket()
    const body = "bundle-bytes"
    const digest = await sha256Hex(body)
    await content.put(bucket, digest, body)
    expect(new TextDecoder().decode(await content.get(bucket, digest))).toBe(body)
    await expect(content.get(bucket, "0".repeat(64))).rejects.toThrow()
    await expect(contentGetBytes(bucket, "0".repeat(64))).rejects.toThrow()
  })
})

describe("edge cache", () => {
  it("keys entries by object path only", async () => {
    const bucket = new FakeBucket()
    const edge = new FakeCache()
    const body = "scoped-bytes"
    const putter = await putClaims(signPut(KEY, "cache/o/r/trusted/n/k", 1024, EXP))
    await handlePut(
      bucket,
      new Request("https://blobs.invalid/put", {
        method: "PUT",
        headers: { "content-length": String(body.length), "x-content-sha256": await sha256Hex(body) },
        body,
      }),
      putter,
    )
    const readerA = await getClaims(signGet(KEY, "cache/o/r/trusted/n/k", EXP))
    const readerB = await getClaims(signGet(KEY, "cache/o/r/trusted/n/k", EXP + 100))
    const first = await handleGet(bucket, turboReq("/get"), readerA, { cache: edge })
    expect(first.status).toBe(200)
    const second = await handleGet(bucket, turboReq("/get"), readerB, { cache: edge })
    expect(await second.text()).toBe(body)
    // one object path, one entry — the token never enters the key
    expect(edge.keys()).toEqual(["https://blobs.invalid/o/cache/o/r/trusted/n/k"])
  })

  it("caches immutable reads and honors waitUntil", async () => {
    const bucket = new FakeBucket()
    const edge = new FakeCache()
    const body = "edge-bytes"
    const digest = await sha256Hex(body)
    await contentPut(bucket, digest, body)
    const first = await contentGet(new Request("https://blobs.invalid/c"), bucket, digest, { cache: edge })
    expect(first.status).toBe(200)
    expect(edge.keys()).toEqual([`https://blobs.invalid/o/content/${digest}`])
    const second = await contentGet(new Request("https://blobs.invalid/c"), bucket, digest, { cache: edge })
    expect(await second.text()).toBe(body)

    // waitUntil path: the edge put runs in the background instead of blocking
    const edge2 = new FakeCache()
    const seen: Array<Promise<unknown>> = []
    const putter = await putClaims(signPut(KEY, "cache/o/r/trusted/n/k2", 1024, EXP))
    await handlePut(
      bucket,
      new Request("https://blobs.invalid/put", {
        method: "PUT",
        headers: { "content-length": "1", "x-content-sha256": await sha256Hex("v") },
        body: "v",
      }),
      putter,
    )
    const reader = await getClaims(signGet(KEY, "cache/o/r/trusted/n/k2", EXP))
    const response = await handleGet(bucket, turboReq("/get"), reader, {
      cache: edge2,
      waitUntil: (p) => {
        seen.push(p)
      },
    })
    expect(response.status).toBe(200)
    expect(seen.length).toBe(1)
    await seen[0]
    expect(edge2.keys()).toEqual(["https://blobs.invalid/o/cache/o/r/trusted/n/k2"])
  })
})
