import { BlobError, assertDigest, encodeSegment } from "./validate.ts"
import { metaOf } from "./r2.ts"
import type { Bucket } from "./r2.ts"

/** Artifacts: one immutable R2 object per (attempt, name).
 *
 *  Layout: `artifact/{sha256(attempt id)}/{encoded name}`. The attempt hash —
 *  not the raw attempt id — keeps the key alphabet tight, and the name is
 *  encoded per segment so a hostile name can never escape the namespace.
 *  Two uploads of the same name in one run by different jobs are separate
 *  artifacts, because their attempt ids differ.
 *
 *  An artifact belongs to one run: only the control plane resolves a
 *  descriptor to an object, and only for attempts of the consumer's own run
 *  (or a run it legitimately kept/reused from in the same repository).
 *  Retention: the bucket's lifecycle rule (deploy/alchemy.run.ts) deletes them after 14 days. */


/** 1-128 chars, no `/` and no control characters. Anything else is refused
 *  at upload and at resolve time: a bad name is a step failure, never an object. */
export const assertArtifactName = (value: string): void => {
  if (value.length < 1 || value.length > 128) throw new BlobError(400, `invalid artifact name: length must be 1..128`)
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0
    if (char === "/" || code < 0x20 || code === 0x7f) throw new BlobError(400, `invalid artifact name: no "/" or control characters`)
  }
}

/** The R2 object for one upload. `attemptHash` is the hex sha256 of the
 *  attempt id (64 lowercase hex); the name is validated then encoded. */
export const artifactObjectKey = (attemptHash: string, name: string): string => {
  assertDigest(attemptHash, "attempt hash")
  assertArtifactName(name)
  return `artifact/${attemptHash}/${encodeSegment(name)}`
}

export interface ArtifactHead {
  readonly object: string
  readonly name: string
  readonly sha256: string
  readonly bytes: number
}

/** The confirmed record of one upload: the object exists now and its stored
 *  checksum and size are the ones the runner declared. Anything else —
 *  missing, wrong checksum, wrong size — is null: a partial upload never
 *  counts as done. Single PUTs are R2-verified server-side; multipart
 *  completes are not (R2 has no whole-object checksum on complete), so for a
 *  multipart upload this confirms existence and the claimed checksum, not
 *  the bytes. Callers that need byte certainty re-hash on read. */
export const artifactHead = async (
  bucket: Bucket,
  object: string,
  expected: { readonly sha256: string; readonly bytes: number },
): Promise<ArtifactHead | null> => {
  const head = await bucket.head(object)
  if (head === null) return null
  const stored = metaOf(head)["sha256"]
  if (stored === undefined || stored === "" || stored !== expected.sha256) return null
  if (head.size !== expected.bytes) return null
  const slash = object.lastIndexOf("/")
  return { object, name: slash === -1 ? object : object.slice(slash + 1), sha256: stored, bytes: head.size }
}
