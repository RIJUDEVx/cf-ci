/** Validation for every string that becomes part of an R2 object key.
 *
 * Rule: no key is ever formed by unvalidated concatenation. Every component
 * (repo, scope, name, hash, digest, key segment) passes one of the asserts
 * below before it is joined into a `cache/…`, `turbo/…`, `reuse/…` or
 * `content/…` path. R2 has no directory traversal, but `..` segments and
 * slashes inside a component would break the layout (scope shadowing, prefix
 * confusion), so they are rejected outright. */

export class BlobError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = "BlobError"
    this.status = status
  }
}

const SCOPE_RE = /^[a-z0-9-]{1,40}$/
const NAME_RE = /^[a-z0-9-]{1,64}$/
const REPO_PART_RE = /^[A-Za-z0-9_.-]{1,100}$/
const HASH_RE = /^[0-9a-f]{1,64}$/
const DIGEST_RE = /^[0-9a-f]{64}$/
/** R2 chooses these; real ones run past 256 characters. Only ever passed back to R2. */
const UPLOAD_ID_RE = /^[A-Za-z0-9_.~=+/-]{1,2048}$/
const SEGMENT_RE = /^[A-Za-z0-9_.~%+-]{1,200}$/
const HEX64_RE = /^[0-9a-f]{64}$/

export const assertScope = (value: string, what = "scope"): void => {
  if (!SCOPE_RE.test(value)) throw new BlobError(400, `invalid ${what}: ${value}`)
}

export const assertName = (value: string): void => {
  if (!NAME_RE.test(value)) throw new BlobError(400, `invalid name: ${value}`)
}

/** `owner/name`; each side alphanumerics plus `_. -`, never `.` or `..`. */
export const assertRepo = (value: string): void => {
  const parts = value.split("/")
  if (parts.length !== 2 || parts.some((p) => !REPO_PART_RE.test(p) || p === "." || p === "..")) {
    throw new BlobError(400, `invalid repo: ${value}`)
  }
}

/** Turbo artifact hash: lowercase hex, 1..64 chars. Uppercase is rejected so
 *  the same artifact cannot be stored under two keys. */
export const assertHash = (value: string): void => {
  if (!HASH_RE.test(value)) throw new BlobError(400, `invalid hash: ${value}`)
}

export const assertDigest = (value: string, what = "digest"): void => {
  if (!DIGEST_RE.test(value)) throw new BlobError(400, `invalid ${what}: ${value}`)
}

export const assertSha256Hex = (value: string, what = "sha256"): void => {
  if (!HEX64_RE.test(value)) throw new BlobError(400, `invalid ${what}: expected 64 hex chars`)
}

export const assertUploadId = (value: string): void => {
  if (!UPLOAD_ID_RE.test(value)) throw new BlobError(400, "invalid upload id")
}

/** A full object path already carrying its prefix (`cache/…`, …). Rejects
 *  empty segments, `.`/`..`, leading/trailing slashes and anything outside
 *  the encoder's alphabet, so a token's `object` claim can never escape its
 *  namespace. */
export const assertObjectKey = (value: string): void => {
  if (value.length === 0 || value.length > 2048) throw new BlobError(400, "invalid object key")
  const segments = value.split("/")
  if (segments.some((s) => s.length === 0 || s === "." || s === ".." || !SEGMENT_RE.test(s))) {
    throw new BlobError(400, `invalid object key: ${value}`)
  }
}

/** Percent-encode one `/`-separated segment; `/` itself stays a separator so
 *  restore prefixes keep working. Output alphabet is a subset of what
 *  `assertObjectKey` accepts. */
export const encodeSegment = (segment: string): string => {
  if (segment.length === 0 || segment === "." || segment === "..") {
    throw new BlobError(400, `invalid key segment: ${segment}`)
  }
  let out = ""
  for (const char of segment) {
    const code = char.codePointAt(0) ?? 0
    if (
      (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) ||
      char === "-" || char === "_" || char === "." || char === "~"
    ) {
      out += char
    } else {
      for (const byte of new TextEncoder().encode(char)) {
        out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`
      }
    }
  }
  if (out.length > 200) throw new BlobError(400, "key segment too long")
  return out
}

/** Encode a logical cache key (`a/b/c`) to its storage suffix. Decoding is
 *  never needed: exact lookups re-encode, restore uses prefix match. */
export const encodeKey = (key: string): string => {
  if (key.length === 0 || key.length > 1024) throw new BlobError(400, "invalid cache key")
  return key.split("/").map(encodeSegment).join("/")
}
