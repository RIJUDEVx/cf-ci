import { describe, expect, it } from "vitest"
import * as Schema from "effect/Schema"
import { ClaimReply, SyncReply, SyncRequest } from "../src/index.ts"

// Protocol backwards-compatibility: old control planes and runners that omit
// newly added optional keys must still decode cleanly alongside new payloads.

const minimalJob = {
  id: "check/build",
  effect: {
    _tag: "Restartable",
    infrastructureRetries: 2,
    failureRetries: 0,
    retryTags: [],
    backoffMillis: 30_000,
  },
  needs: [],
  when: { _tag: "Literal", value: true },
  host: "sandbox",
  nestedContainers: false,
  pool: "default",
  image: { _tag: "Host" },
  machine: { cpu: 2, memoryMiB: 4096, diskMiB: 10240 },
  checkout: { _tag: "None" },
  services: [],
  caches: [],
  secrets: [],
  env: {},
  network: { _tag: "None" },
  github: {},
  privileged: false,
  continueOnError: false,
  timeoutMillis: 600_000,
  remoteCache: [],
  steps: [{ _tag: "Shell", id: "check/build/run", script: "echo hi", args: [], when: { _tag: "Literal", value: true } }],
  source: { file: "ci/check.ts", line: 1 },
}

describe("protocol backwards-compatibility", () => {
  it("decodes old ClaimReply without oidc or layered cache hit fields", () => {
    const oldClaim = {
      leaseToken: "lease-1",
      leaseMillis: 30_000,
      plan: "plan-digest",
      bundle: "bundle-digest",
      job: minimalJob,
      values: {},
      env: {},
      redact: [],
      caches: [
        {
          name: "deps",
          key: "deps-abc",
          paths: ["node_modules"],
          hit: { key: "deps-abc", url: "https://r2.example/get", sha256: "abc" },
          save: true,
        },
      ],
    }
    const decoded = Schema.decodeUnknownSync(ClaimReply)(oldClaim)
    expect(decoded.oidc).toBeUndefined()
    expect(decoded.caches[0]?.hit?.bytes).toBeUndefined()
    expect(decoded.caches[0]?.hit?.chainDepth).toBeUndefined()
    expect(decoded.caches[0]?.hit?.layers).toBeUndefined()
  })

  it("decodes new ClaimReply with oidc and layered cache hit fields", () => {
    const newClaim = {
      leaseToken: "lease-1",
      leaseMillis: 30_000,
      plan: "plan-digest",
      bundle: "bundle-digest",
      job: minimalJob,
      values: {},
      env: {},
      redact: [],
      caches: [
        {
          name: "deps",
          key: "deps-abc",
          paths: ["node_modules"],
          hit: {
            key: "deps-abc",
            url: "https://r2.example/get",
            sha256: "abc",
            bytes: 1024,
            chainDepth: 2,
            layers: [{ url: "https://r2.example/l1", sha256: "l1", bytes: 512, deleted: ["old.txt"] }],
          },
          save: true,
        },
      ],
      oidc: { url: "https://ci.example/oidc" },
    }
    const decoded = Schema.decodeUnknownSync(ClaimReply)(newClaim)
    expect(decoded.oidc).toEqual({ url: "https://ci.example/oidc" })
    expect(decoded.caches[0]?.hit?.chainDepth).toBe(2)
    expect(decoded.caches[0]?.hit?.layers?.[0]?.deleted).toEqual(["old.txt"])
  })

  it("decodes old and new SyncRequest and SyncReply payloads", () => {
    const oldSyncReq = {
      seq: 0,
      events: [{ _tag: "CacheSaved", name: "deps", key: "k", sha256: "s", bytes: 100 }],
      presign: [{ kind: "cache", name: "deps", sha256: "s", bytes: 100 }],
    }
    const decodedOldReq = Schema.decodeUnknownSync(SyncRequest)(oldSyncReq)
    expect(decodedOldReq.presign[0]?.baseSha256).toBeUndefined()

    const newSyncReq = {
      seq: 1,
      events: [
        { _tag: "CacheSaved", name: "deps", key: "k", sha256: "s", bytes: 100, baseSha256: "b", chainDepth: 1, deleted: ["a"] },
        { _tag: "CacheUnchanged", name: "deps", key: "k" },
        { _tag: "JobStats", cpuMs: 120.5, userMs: 80.2, systemMs: 40.3, peakMemoryBytes: 1024, wallMs: 500 },
        { _tag: "JobHeld", previewPort: 3000, until: 1_700_000_000_000 },
      ],
      presign: [{ kind: "cache", name: "deps", sha256: "s", bytes: 100, baseSha256: "b", chainDepth: 1, deleted: ["a"] }],
    }
    const decodedNewReq = Schema.decodeUnknownSync(SyncRequest)(newSyncReq)
    expect(decodedNewReq.events).toHaveLength(4)

    const oldReply = Schema.decodeUnknownSync(SyncReply)({
      acked: 1,
      leaseMillis: 30_000,
      uploads: {},
      cancel: false,
    })
    expect(oldReply.release).toBeUndefined()

    const newReply = Schema.decodeUnknownSync(SyncReply)({
      acked: 1,
      leaseMillis: 30_000,
      uploads: {},
      cancel: false,
      release: true,
    })
    expect(newReply.release).toBe(true)
  })
})
