/** Failure-first tests for artifact storage in @cf-ci/blobs.
 *
 *  Each test exists because the code can fail silently or destructively in
 *  exactly that way:
 *  - names: `/`, controls, empty and overlong names never become object keys;
 *    two names that differ only in encoding never share an object.
 *  - head: a missing object, a checksum mismatch, a size mismatch or a missing
 *    stored checksum never counts as an upload (a partial upload is not done).
 *    Multipart completes are not R2-verified, so this confirms existence plus
 *    the claimed checksum, not the bytes.
 */

import { describe, expect, it } from "vitest"
import {
  artifactHead,
  artifactObjectKey,
  assertArtifactName,
} from "../src/index.ts"
import { BlobError } from "../src/index.ts"
import { FakeBucket } from "./fake.ts"

describe("artifact names", () => {
  it("accepts ordinary names", () => {
    for (const name of ["report", "junit.xml", "a-b_c.d~e", "dist", "x".repeat(128), "café-日本語"]) {
      expect(() => assertArtifactName(name), name).not.toThrow()
    }
  })

  it("refuses empty, overlong, slashed and control names", () => {
    for (const name of ["", "x".repeat(129), "a/b", "a\x00b", "a\x1fb", "a\x7fb", "../x", "a\nb"]) {
      expect(() => assertArtifactName(name), JSON.stringify(name)).toThrow(BlobError)
    }
  })

  it("keys differ per encoding and per attempt hash", () => {
    const hash = "a".repeat(64)
    expect(artifactObjectKey(hash, "my report")).toBe(`artifact/${hash}/my%20report`)
    expect(() => artifactObjectKey(hash, "a/b")).toThrow()
    expect(artifactObjectKey(hash, "a+b")).not.toBe(artifactObjectKey(hash, "a b"))
    expect(artifactObjectKey(hash, "n")).not.toBe(artifactObjectKey("b".repeat(64), "n"))
    expect(() => artifactObjectKey("not-a-hash", "n")).toThrow()
  })
})

describe("artifact head", () => {
  const object = `artifact/${"a".repeat(64)}/report`

  it("confirms an object whose checksum and size match the record", async () => {
    const bucket = new FakeBucket()
    await bucket.seed(object, "bytes", { sha256: "s".repeat(64), uploadedAt: "1" })
    const hit = await artifactHead(bucket, object, { sha256: "s".repeat(64), bytes: 5 })
    expect(hit).toMatchObject({ object, sha256: "s".repeat(64), bytes: 5 })
  })

  it("counts nothing on missing objects, mismatched checksums, wrong sizes or missing stored checksums", async () => {
    const bucket = new FakeBucket()
    expect(await artifactHead(bucket, object, { sha256: "s".repeat(64), bytes: 5 })).toBeNull()
    await bucket.seed(object, "bytes", { sha256: "t".repeat(64), uploadedAt: "1" })
    expect(await artifactHead(bucket, object, { sha256: "s".repeat(64), bytes: 5 })).toBeNull()
    expect(await artifactHead(bucket, object, { sha256: "t".repeat(64), bytes: 6 })).toBeNull()
    await bucket.seed("artifact/nostored/x", "bytes", { uploadedAt: "1" })
    expect(await artifactHead(bucket, "artifact/nostored/x", { sha256: "s".repeat(64), bytes: 5 })).toBeNull()
  })
})
