/** Failure-first test plan for cache manifests (aliases and delta layers):
 *
 *  compatibility: normal non-manifest cache objects perform zero extra R2 gets
 *    during lookup and omit `layers`.
 *  aliases: a 1-layer manifest resolves to its target layer, preserving the
 *    alias key and returning the target's sha256 and bytes.
 *  deltas: a multi-layer manifest returns layers in order, sums `bytes`, and
 *    reports the latest layer's `sha256` while keeping `cache-delta/` blobs out
 *    of `cache/` restore listings.
 *  eviction/corruption: a missing, evicted, or sha256-mismatched layer turns
 *    the manifest into a safe miss and falls back to the next exact scope or
 *    restore candidate.
 *  isolation: a manifest referencing another repo, a disallowed scope, a
 *    non-cache prefix, or a `..`/query traversal is rejected as a miss.
 *  malformed/oversized: corrupt JSON, wrong version, >MAX_CACHE_LAYERS, or
 *    >512 KiB manifests are rejected as a safe miss.
 *  races: first-writer-wins on `cacheWriteManifest` returns null on race loss.
 *  eviction helper: `manifestLayerObjects` returns referenced objects for a
 *    manifest and `[]` for non-manifests, missing keys, or corrupt payloads. */

import { describe, expect, it } from "vitest"
import {
  CACHE_MANIFEST_TYPE,
  MAX_CACHE_LAYERS,
  cacheDeltaObjectKey,
  cacheObjectKey,
  cacheSave,
  cacheWriteManifest,
  lookup,
  manifestLayerObjects,
  readCacheManifest,
} from "../src/index.ts"
import { FakeBucket } from "./fake.ts"

const sha256Hex = async (text: string): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("")
}

describe("cache manifests", () => {
  it("leaves normal cache objects unaffected with zero extra reads", async () => {
    const bucket = new FakeBucket()
    const body = "plain-tarball"
    const sha = await sha256Hex(body)
    await cacheSave(bucket, { repo: "o/r", scope: "trusted", name: "node", key: "k1", body, sha256: sha })

    const getsBefore = bucket.gets
    const hit = await lookup(bucket, { repo: "o/r", scopes: ["trusted"], name: "node", key: "k1" })
    expect(bucket.gets).toBe(getsBefore)
    expect(hit).toEqual({
      key: "k1",
      object: "cache/o/r/trusted/node/k1",
      sha256: sha,
      bytes: body.length,
    })
    expect(hit?.layers).toBeUndefined()
  })

  it("resolves an alias manifest to its target layer", async () => {
    const bucket = new FakeBucket()
    const baseBody = "base-archive-bytes"
    const baseSha = await sha256Hex(baseBody)
    const baseSaved = await cacheSave(bucket, {
      repo: "o/r",
      scope: "trusted",
      name: "deps",
      key: "base-key",
      body: baseBody,
      sha256: baseSha,
    })
    expect(baseSaved).not.toBeNull()

    const written = await cacheWriteManifest(bucket, {
      repo: "o/r",
      scope: "pr-12",
      name: "deps",
      key: "alias-key",
      layers: [{ object: baseSaved!.object, sha256: baseSha, bytes: baseSaved!.bytes }],
    })
    expect(written).not.toBeNull()
    const head = await bucket.head(written!.object)
    expect(head?.httpMetadata?.contentType).toBe(CACHE_MANIFEST_TYPE)
    expect(head?.customMetadata?.["kind"]).toBe("manifest")

    const hit = await lookup(bucket, { repo: "o/r", scopes: ["pr-12", "trusted"], name: "deps", key: "alias-key" })
    expect(hit).toEqual({
      key: "alias-key",
      object: "cache/o/r/pr-12/deps/alias-key",
      sha256: baseSha,
      bytes: baseBody.length,
      layers: [{ object: baseSaved!.object, sha256: baseSha, bytes: baseSaved!.bytes }],
    })
  })

  it("resolves multi-layer delta manifests in order and keeps deltas out of cache/ listings", async () => {
    const bucket = new FakeBucket()
    const baseBody = "base-content"
    const baseSha = await sha256Hex(baseBody)
    const baseSaved = await cacheSave(bucket, {
      repo: "o/r",
      scope: "trusted",
      name: "build",
      key: "v1",
      body: baseBody,
      sha256: baseSha,
    })

    const deltaBody = "delta-content-2"
    const deltaSha = await sha256Hex(deltaBody)
    const deltaKey = cacheDeltaObjectKey("o/r", "pr-5", "build", "d1")
    expect(deltaKey).toBe("cache-delta/o/r/pr-5/build/d1")
    await bucket.put(deltaKey, deltaBody, {
      sha256: deltaSha,
      customMetadata: { sha256: deltaSha, uploadedAt: "9999999999999" },
    })

    const layers = [
      { object: baseSaved!.object, sha256: baseSha, bytes: baseSaved!.bytes },
      { object: deltaKey, sha256: deltaSha, bytes: deltaBody.length, deleted: ["old/file.txt"] },
    ]
    await cacheWriteManifest(bucket, {
      repo: "o/r",
      scope: "pr-5",
      name: "build",
      key: "v2",
      layers,
    })

    const exactHit = await lookup(bucket, { repo: "o/r", scopes: ["pr-5", "trusted"], name: "build", key: "v2" })
    expect(exactHit).toEqual({
      key: "v2",
      object: "cache/o/r/pr-5/build/v2",
      sha256: deltaSha,
      bytes: baseBody.length + deltaBody.length,
      layers,
    })

    // Restore prefix "" under pr-5 + trusted finds v2, and cache-delta/ is not under cache/.
    const restoreHit = await lookup(bucket, {
      repo: "o/r",
      scopes: ["pr-5", "trusted"],
      name: "build",
      key: "miss",
      restore: [""],
    })
    expect(restoreHit?.object).toBe("cache/o/r/pr-5/build/v2")
    expect(restoreHit?.key).toBe("v2")
  })

  it("treats missing or sha256-mismatched layer as a miss and falls back cleanly", async () => {
    const bucket = new FakeBucket()
    const fallbackBody = "older-valid-entry"
    const fallbackSha = await sha256Hex(fallbackBody)
    await bucket.seed("cache/o/r/trusted/n/prefix-old", fallbackBody, {
      sha256: fallbackSha,
      uploadedAt: "1000",
    })

    const baseBody = "ephemeral-base"
    const baseSha = await sha256Hex(baseBody)
    const baseKey = cacheObjectKey("o/r", "trusted", "n", "base")
    await bucket.seed(baseKey, baseBody, { sha256: baseSha, uploadedAt: "500" })

    const manifestKey = cacheObjectKey("o/r", "trusted", "n", "prefix-new")
    await bucket.seed(
      manifestKey,
      JSON.stringify({ version: 1, layers: [{ object: baseKey, sha256: baseSha, bytes: baseBody.length }] }),
      { sha256: await sha256Hex("m"), kind: "manifest", uploadedAt: "2000" },
    )

    // Evict base layer: newest restore candidate (prefix-new) must be skipped, falling back to prefix-old.
    await bucket.delete(baseKey)
    const afterEvict = await lookup(bucket, {
      repo: "o/r",
      scopes: ["trusted"],
      name: "n",
      key: "prefix-new",
      restore: ["prefix-"],
    })
    expect(afterEvict?.object).toBe("cache/o/r/trusted/n/prefix-old")
    expect(afterEvict?.key).toBe("prefix-old")

    // Re-seed base layer with a different sha256 in metadata: still rejected as a miss.
    await bucket.seed(baseKey, "tampered", { sha256: await sha256Hex("tampered"), uploadedAt: "3000" })
    expect(await readCacheManifest(bucket, manifestKey, "o/r", ["trusted"])).toBeNull()
  })

  it("rejects cross-repo, disallowed-scope, and traversal references in manifests", async () => {
    const bucket = new FakeBucket()
    const body = "secret-data"
    const sha = await sha256Hex(body)
    await bucket.seed("cache/other/repo/trusted/n/k", body, { sha256: sha })
    await bucket.seed("cache/o/r/secret/n/k", body, { sha256: sha })
    await bucket.seed("content/" + sha, body, { sha256: sha })

    const badManifests = [
      [{ object: "cache/other/repo/trusted/n/k", sha256: sha, bytes: body.length }],
      [{ object: "cache/o/r/secret/n/k", sha256: sha, bytes: body.length }],
      [{ object: "cache/o/r/trusted/n/../secret/n/k", sha256: sha, bytes: body.length }],
      [{ object: "cache/o/r/trusted/n/k?token=1", sha256: sha, bytes: body.length }],
      [{ object: `content/${sha}`, sha256: sha, bytes: body.length }],
    ]

    for (let i = 0; i < badManifests.length; i++) {
      const mKey = cacheObjectKey("o/r", "members", "n", `bad-${i}`)
      await bucket.seed(mKey, JSON.stringify({ version: 1, layers: badManifests[i] }), {
        sha256: await sha256Hex(`m-${i}`),
        kind: "manifest",
        uploadedAt: "5000",
      })
      expect(await readCacheManifest(bucket, mKey, "o/r", ["members", "trusted"])).toBeNull()
      expect(await lookup(bucket, { repo: "o/r", scopes: ["members", "trusted"], name: "n", key: `bad-${i}` })).toBeNull()
    }

    // cacheWriteManifest also refuses cross-repo or invalid layer inputs
    await expect(
      cacheWriteManifest(bucket, {
        repo: "o/r",
        scope: "members",
        name: "n",
        key: "x",
        layers: [{ object: "cache/other/repo/trusted/n/k", sha256: sha, bytes: 1 }],
      }),
    ).rejects.toThrow()
    await expect(
      cacheWriteManifest(bucket, {
        repo: "o/r",
        scope: "members",
        name: "n",
        key: "empty",
        layers: [],
      }),
    ).rejects.toThrow()
    await expect(
      cacheWriteManifest(bucket, {
        repo: "o/r",
        scope: "members",
        name: "n",
        key: "too-many",
        layers: Array.from({ length: MAX_CACHE_LAYERS + 1 }, () => ({
          object: "cache/o/r/trusted/n/k",
          sha256: sha,
          bytes: 1,
        })),
      }),
    ).rejects.toThrow()
  })

  it("rejects corrupt and oversized manifest JSON safely as miss", async () => {
    const bucket = new FakeBucket()
    const layerBody = "ok"
    const layerSha = await sha256Hex(layerBody)
    const layerKey = cacheObjectKey("o/r", "trusted", "n", "ok")
    await bucket.seed(layerKey, layerBody, { sha256: layerSha })

    const payloads = [
      "{not-json",
      JSON.stringify({ version: 2, layers: [{ object: layerKey, sha256: layerSha, bytes: 2 }] }),
      JSON.stringify({ version: 1, layers: [] }),
      JSON.stringify({
        version: 1,
        layers: Array.from({ length: MAX_CACHE_LAYERS + 1 }, () => ({
          object: layerKey,
          sha256: layerSha,
          bytes: 2,
        })),
      }),
      JSON.stringify({
        version: 1,
        layers: [{ object: layerKey, sha256: layerSha, bytes: 2, deleted: ["x".repeat(4097)] }],
      }),
      // > 512 KiB
      JSON.stringify({
        version: 1,
        layers: [{ object: layerKey, sha256: layerSha, bytes: 2 }],
        pad: "a".repeat(520 * 1024),
      }),
    ]

    for (let i = 0; i < payloads.length; i++) {
      const key = cacheObjectKey("o/r", "trusted", "n", `corrupt-${i}`)
      await bucket.seed(key, payloads[i]!, {
        sha256: await sha256Hex(payloads[i]!),
        kind: "manifest",
        uploadedAt: "5000",
      })
      expect(await readCacheManifest(bucket, key, "o/r", ["trusted"])).toBeNull()
    }
  })

  it("returns null on first-writer-wins race loss", async () => {
    const bucket = new FakeBucket()
    const shaA = await sha256Hex("a")
    const shaB = await sha256Hex("b")
    const first = await cacheWriteManifest(bucket, {
      repo: "o/r",
      scope: "trusted",
      name: "n",
      key: "race",
      layers: [{ object: "cache/o/r/trusted/n/a", sha256: shaA, bytes: 1 }],
    })
    const second = await cacheWriteManifest(bucket, {
      repo: "o/r",
      scope: "trusted",
      name: "n",
      key: "race",
      layers: [{ object: "cache/o/r/trusted/n/b", sha256: shaB, bytes: 1 }],
    })
    expect(first).not.toBeNull()
    expect(second).toBeNull()
  })

  it("extracts layer objects with manifestLayerObjects and returns [] for non-manifests", async () => {
    const bucket = new FakeBucket()
    const sha = await sha256Hex("data")
    await cacheSave(bucket, { repo: "o/r", scope: "trusted", name: "n", key: "plain", body: "data", sha256: sha })
    expect(await manifestLayerObjects(bucket, "cache/o/r/trusted/n/plain")).toEqual([])
    expect(await manifestLayerObjects(bucket, "cache/o/r/trusted/n/missing")).toEqual([])

    const delta = cacheDeltaObjectKey("o/r", "trusted", "n", "d1")
    await cacheWriteManifest(bucket, {
      repo: "o/r",
      scope: "trusted",
      name: "n",
      key: "m",
      layers: [
        { object: "cache/o/r/trusted/n/plain", sha256: sha, bytes: 4 },
        { object: delta, sha256: sha, bytes: 4 },
      ],
    })
    expect(await manifestLayerObjects(bucket, "cache/o/r/trusted/n/m")).toEqual([
      "cache/o/r/trusted/n/plain",
      delta,
    ])
  })
})
