import type { TurboClaims } from "./token.ts"
import { BlobError, assertHash, assertRepo, assertScope } from "./validate.ts"
import { errorJson, json, metaOf } from "./r2.ts"
import { respondWithObject } from "./objects.ts"
import type { Bucket } from "./r2.ts"

/** Turborepo Remote Cache API (`/v8/artifacts/*`) over one R2 binding.
 *
 *  Verified against the real client (vercel/turborepo `main`,
 *  `crates/turborepo-api-client/src/lib.rs` + `turborepo-cache/src/http.rs`)
 *  and the published OpenAPI remote-cache spec. Assumed, not verified: the
 *  exact request mix turbo 2.11 sends in practice (it may use HEAD, the
 *  batch endpoint, or both; both are implemented), and that PUTs are never
 *  retried after a 403 (they are skipped once `readOnly` status is seen).
 *
 *  Layout: `turbo/{repo}/{scope}/{hash}`. Reads fan out across the token's
 *  scopes in parallel and take the first scope's hit; writes go only to the
 *  token's write scope. Bodies stream end to end and are never buffered. */

export const turboObjectKey = (repo: string, scope: string, hash: string): string => {
  assertRepo(repo)
  assertScope(scope)
  assertHash(hash)
  return `turbo/${repo}/${scope}/${hash}`
}

const DURATION_RE = /^\d{1,12}$/

const readMeta = (headers: Headers, name: string, maxLength: number): string | undefined => {
  const value = headers.get(name)
  if (value === null || value === "") return undefined
  if (value.length > maxLength || /[\r\n]/.test(value)) return undefined
  return value
}

const metaHeaders = (meta: Record<string, string>): Record<string, string | undefined> => ({
  "x-artifact-duration": meta["duration"],
  "x-artifact-tag": meta["tag"],
  "x-artifact-sha": meta["sha"],
  "x-artifact-dirty-hash": meta["dirtyHash"],
})

const statusResponse = (claims: TurboClaims): Response =>
  json({ status: "enabled", readOnly: claims.write === null })

const forbiddenReadOnly = (): Response =>
  json({ error: { code: "remote_caching_disabled", message: "read-only token: uploads are disabled" } }, 403)

/** Route one request. Takes the route-verified claims. `teamId`/`slug` query
 *  params are accepted and ignored: tenancy is fully described by the token.
 *  `prefix` strips a mount point (`/turbo` when the Worker serves turbo under
 *  it) before the `/v8/…` routing. `OPTIONS` (turbo preflight) and
 *  `POST …/events` (analytics) are answered cheaply without touching R2 —
 *  preflight is answered without even looking at the token. */
export const handleTurbo = async (
  bucket: Bucket,
  request: Request,
  claims: TurboClaims,
  opts?: { readonly prefix?: string },
): Promise<Response> => {
  if (claims.use !== "turbo") return errorJson(403, "forbidden", "token is not a turbo token")
  const url = new URL(request.url)
  let path = url.pathname
  if (opts?.prefix !== undefined && opts.prefix !== "" && path.startsWith(opts.prefix)) {
    path = path.slice(opts.prefix.length)
  }
  if (path.startsWith("/v8/")) path = path.slice(3)
  else if (path === "/v8") path = "/"

  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, HEAD, PUT, POST, OPTIONS",
        "access-control-allow-headers": "*",
        "access-control-max-age": "86400",
      },
    })
  }

  if (path === "/artifacts/events" && request.method === "POST") {
    return json({})
  }

  try {
    if (path === "/artifacts/status" && request.method === "GET") {
      // `readOnly: true` is the supported read-only protocol: turbo skips
      // uploads for the run without warning and keeps remote reads. The 403
      // on PUT below is only a backstop. Returning "disabled" here instead
      // would also disable reads, which PR jobs need.
      return statusResponse(claims)
    }

    if (path === "/artifacts" && request.method === "POST") {
      let hashes: unknown
      try {
        hashes = (await request.json() as { hashes?: unknown }).hashes
      } catch {
        return errorJson(400, "bad_request", "batch query requires a JSON {hashes:[…]} body")
      }
      if (!Array.isArray(hashes) || hashes.length > 1000) {
        return errorJson(400, "bad_request", "hashes must be an array of at most 1000")
      }
      const found = await Promise.all(
        hashes.map(async (hash) => {
          if (typeof hash !== "string" || !/^[0-9a-f]{1,64}$/.test(hash)) return null
          for (const scope of claims.read) {
            const head = await bucket.head(turboObjectKey(claims.repo, scope, hash))
            if (head === null) continue
            const meta = metaOf(head)
            const entry: Record<string, string | number> = {
              size: head.size,
              taskDurationMs: Number(meta["duration"] ?? "0"),
            }
            const tag = meta["tag"]
            if (tag !== undefined && tag !== "") entry["tag"] = tag
            const sha = meta["sha"]
            if (sha !== undefined && sha !== "") entry["sha"] = sha
            const dirtyHash = meta["dirtyHash"]
            if (dirtyHash !== undefined && dirtyHash !== "") entry["dirtyHash"] = dirtyHash
            return entry
          }
          return null
        }),
      )
      const out: Record<string, unknown> = {}
      hashes.forEach((hash, i) => {
        out[String(hash)] = found[i] ?? null
      })
      return json(out)
    }

    const artifact = /^\/artifacts\/([A-Za-z0-9]+)$/.exec(path)
    if (artifact !== null && artifact[1] !== undefined) {
      const hash = artifact[1]
      try {
        assertHash(hash)
      } catch {
        return errorJson(400, "bad_request", `invalid hash: ${hash}`)
      }
      if (request.method === "HEAD" || request.method === "GET") {
        // Parallel across scopes; the first scope with the object wins, so
        // the answer is identical to sequential scope order.
        const hits = await Promise.all(
          claims.read.map(async (scope) => await bucket.head(turboObjectKey(claims.repo, scope, hash))),
        )
        const winner = hits.find((hit) => hit !== null) ?? null
        if (winner === null) return errorJson(404, "not_found", "artifact not found")
        if (request.method === "HEAD") {
          const headers: Record<string, string> = {
            "content-length": String(winner.size),
            "accept-ranges": "bytes",
          }
          for (const [k, v] of Object.entries(metaHeaders(metaOf(winner)))) {
            if (v !== undefined) headers[k] = v
          }
          return new Response(null, { status: 200, headers })
        }
        return respondWithObject(bucket, request, winner.key, { mapMeta: metaHeaders })
      }
      if (request.method === "PUT") {
        if (claims.write === null) return forbiddenReadOnly()
        const duration = readMeta(request.headers, "x-artifact-duration", 12)
        if (duration !== undefined && !DURATION_RE.test(duration)) {
          return errorJson(400, "bad_request", "invalid x-artifact-duration")
        }
        const customMetadata: Record<string, string> = { uploadedAt: String(Date.now()) }
        const set = (k: string, v: string | undefined): void => {
          if (v !== undefined) customMetadata[k] = v
        }
        set("duration", duration)
        set("tag", readMeta(request.headers, "x-artifact-tag", 600))
        set("sha", readMeta(request.headers, "x-artifact-sha", 256))
        set("dirtyHash", readMeta(request.headers, "x-artifact-dirty-hash", 256))
        if (request.body === null) return errorJson(400, "bad_request", "PUT requires a body")
        await bucket.put(turboObjectKey(claims.repo, claims.write, hash), request.body, {
          customMetadata,
          httpMetadata: { contentType: "application/octet-stream" },
        })
        return json({ urls: [hash] })
      }
      return errorJson(405, "method_not_allowed", "expected GET, HEAD or PUT")
    }

    return errorJson(404, "not_found", "unknown turbo route")
  } catch (error) {
    if (error instanceof BlobError) return errorJson(error.status, "bad_request", error.message)
    throw error
  }
}
