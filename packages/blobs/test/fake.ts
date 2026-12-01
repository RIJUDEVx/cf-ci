import { BlobError } from "../src/validate.ts"
import type { Bucket, BucketBody, BucketGetOptions, BucketHead, BucketListResult, BucketMultipartUpload, BucketPutOptions, BucketValue, EdgeCache } from "../src/r2.ts"

/** In-memory R2 stand-in, faithful where the tests rely on it:
 *  conditional put (`etagDoesNotMatch: "*"` returns null), server-side sha256
 *  verification, lexicographic list order with limit/cursor pagination,
 *  byte ranges incl. suffix, multipart part storage/complete/abort, and a
 *  deterministic clock for `uploadedAt` ordering. */

const sha256Hex = async (bytes: Uint8Array<ArrayBuffer>): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-256", bytes)
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("")
}

const copyBytes = (input: Uint8Array): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(input.byteLength)
  out.set(input)
  return out
}

const toBytes = async (value: string | ArrayBuffer | ArrayBufferView | ReadableStream<Uint8Array>): Promise<Uint8Array<ArrayBuffer>> => {
  if (typeof value === "string") return new TextEncoder().encode(value)
  if (value instanceof ArrayBuffer) return copyBytes(new Uint8Array(value))
  if (ArrayBuffer.isView(value)) {
    return copyBytes(new Uint8Array(value.buffer as ArrayBuffer, value.byteOffset, value.byteLength))
  }
  const chunks: Array<Uint8Array> = []
  const reader = value.getReader()
  for (;;) {
    const { done, value: chunk } = await reader.read()
    if (done) break
    chunks.push(chunk)
  }
  const total = chunks.reduce((n, c) => n + c.byteLength, 0)
  const out = new Uint8Array(total)
  let at = 0
  for (const chunk of chunks) {
    out.set(chunk, at)
    at += chunk.byteLength
  }
  return out
}

interface Entry {
  bytes: Uint8Array
  etag: string
  uploaded: Date
  customMetadata: Record<string, string>
  contentType: string
}

export class FakeBucket implements Bucket {
  private readonly store = new Map<string, Entry>()
  private readonly uploads = new Map<string, { key: string; parts: Map<number, Uint8Array>; customMetadata: Record<string, string>; contentType: string }>()
  private clock = 1_700_000_000_000
  private uploadSeq = 0

  /** Test hook: raw write bypassing the server (custom uploadedAt, legacy entries). */
  async seed(key: string, body: string, customMetadata: Record<string, string> = {}): Promise<void> {
    const bytes = new TextEncoder().encode(body)
    this.store.set(key, {
      bytes,
      etag: await sha256Hex(bytes),
      uploaded: new Date(this.clock++),
      customMetadata: { ...customMetadata },
      contentType: "application/octet-stream",
    })
  }

  activeUploads(): number {
    return this.uploads.size
  }

  async get(key: string, options?: BucketGetOptions): Promise<BucketBody | null> {
    // Unexercised: blobs never issues conditional gets; the fake always
    // returns the body and ignores `onlyIf`.
    const entry = this.store.get(key)
    if (entry === undefined) return null
    let bytes = entry.bytes
    const range = options?.range
    if (range !== undefined) {
      if ("suffix" in range) {
        if (range.suffix <= 0) return null
        bytes = bytes.slice(Math.max(0, bytes.byteLength - range.suffix))
      } else {
        const end = range.length === undefined ? bytes.byteLength : range.offset + range.length
        bytes = bytes.slice(range.offset, Math.min(end, bytes.byteLength))
      }
    }
    const snapshot = bytes
    return {
      key,
      size: entry.bytes.byteLength,
      etag: entry.etag,
      uploaded: entry.uploaded,
      customMetadata: { ...entry.customMetadata },
      httpMetadata: { contentType: entry.contentType },
      body: new ReadableStream<Uint8Array>({ start: (c) => { c.enqueue(snapshot); c.close() } }),
    }
  }

  async head(key: string): Promise<BucketHead | null> {
    const entry = this.store.get(key)
    if (entry === undefined) return null
    return {
      key,
      size: entry.bytes.byteLength,
      etag: entry.etag,
      uploaded: entry.uploaded,
      customMetadata: { ...entry.customMetadata },
      httpMetadata: { contentType: entry.contentType },
    }
  }

  async put(key: string, value: BucketValue, options?: BucketPutOptions): Promise<BucketHead | null> {
    if (options?.onlyIf?.etagDoesNotMatch === "*" && this.store.has(key)) return null
    const bytes = await toBytes(value)
    const actual = await sha256Hex(bytes)
    if (options?.sha256 !== undefined) {
      const expected = typeof options.sha256 === "string"
        ? options.sha256.toLowerCase()
        : await sha256Hex(new Uint8Array(options.sha256))
      if (expected !== actual) throw new Error(`sha256 checksum mismatch for ${key}`)
    }
    this.store.set(key, {
      bytes,
      etag: actual,
      uploaded: new Date(this.clock++),
      customMetadata: { ...(options?.customMetadata ?? {}) },
      contentType: options?.httpMetadata?.contentType ?? "application/octet-stream",
    })
    return this.head(key)
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key)
  }

  async list(options?: { readonly prefix?: string; readonly limit?: number; readonly cursor?: string }): Promise<BucketListResult> {
    const prefix = options?.prefix ?? ""
    const limit = options?.limit ?? 1000
    const keys = [...this.store.keys()].filter((k) => k.startsWith(prefix)).sort()
    const start = options?.cursor === undefined ? 0 : Number(options.cursor)
    if (!Number.isInteger(start) || start < 0) throw new BlobError(400, "bad cursor")
    const page = keys.slice(start, start + limit)
    const objects: Array<BucketHead> = []
    for (const key of page) {
      const head = await this.head(key)
      if (head !== null) objects.push(head)
    }
    const next = start + page.length
    return next < keys.length
      ? { objects, truncated: true, cursor: String(next) }
      : { objects, truncated: false }
  }

  async createMultipartUpload(key: string, options?: BucketPutOptions): Promise<BucketMultipartUpload> {
    const uploadId = `upload-${++this.uploadSeq}-${this.clock++}`
    this.uploads.set(uploadId, {
      key,
      parts: new Map(),
      customMetadata: { ...(options?.customMetadata ?? {}) },
      contentType: options?.httpMetadata?.contentType ?? "application/octet-stream",
    })
    return this.resumeMultipartUpload(key, uploadId)
  }

  resumeMultipartUpload(key: string, uploadId: string): BucketMultipartUpload {
    const state = this.uploads.get(uploadId)
    if (state === undefined || state.key !== key) throw new Error(`unknown upload ${uploadId} for ${key}`)
    const self = this
    return {
      uploadId,
      async uploadPart(partNumber: number, value: BucketValue) {
        const bytes = await toBytes(value)
        state.parts.set(partNumber, bytes)
        return { partNumber, etag: await sha256Hex(bytes) }
      },
      async complete(parts: ReadonlyArray<{ readonly partNumber: number; readonly etag: string }>) {
        const ordered = [...parts].sort((a, b) => a.partNumber - b.partNumber)
        const chunks: Array<Uint8Array> = []
        for (const part of ordered) {
          const bytes = state.parts.get(part.partNumber)
          if (bytes === undefined) throw new Error(`missing part ${part.partNumber}`)
          chunks.push(bytes)
        }
        const total = chunks.reduce((n, c) => n + c.byteLength, 0)
        const joined = new Uint8Array(total)
        let at = 0
        for (const chunk of chunks) {
          joined.set(chunk, at)
          at += chunk.byteLength
        }
        self.uploads.delete(uploadId)
        self.store.set(key, {
          bytes: joined,
          etag: await sha256Hex(joined),
          uploaded: new Date(self.clock++),
          customMetadata: { ...state.customMetadata },
          contentType: state.contentType,
        })
        const head = await self.head(key)
        if (head === null) throw new Error("complete did not store object")
        return head
      },
      async abort() {
        self.uploads.delete(uploadId)
      },
    }
  }
}

/** Minimal Workers Cache stand-in: key is the request URL, bodies cloned. */
export class FakeCache implements EdgeCache {
  private readonly store = new Map<string, Response>()

  keys(): Array<string> {
    return [...this.store.keys()]
  }

  async match(request: Request | string): Promise<Response | undefined> {
    const url = typeof request === "string" ? request : request.url
    const hit = this.store.get(url)
    return hit === undefined ? undefined : hit.clone()
  }

  async put(request: Request | string, response: Response): Promise<void> {
    const url = typeof request === "string" ? request : request.url
    this.store.set(url, response.clone())
  }

  async delete(request: Request | string): Promise<boolean> {
    const url = typeof request === "string" ? request : request.url
    return this.store.delete(url)
  }
}
