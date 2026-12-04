import { config, type Env } from "./config.ts"
import { bounded, message } from "./util.ts"

/**
 * Non-GitHub webhooks: `POST /hooks/<owner>/<name>/<hook>`.
 *
 * Authentication is HMAC-SHA256 over `<timestamp>.<body>`, with the timestamp in
 * `x-cf-ci-timestamp` (unix seconds) and the hex signature in
 * `x-cf-ci-signature`. The per-hook secret is `HMAC(SIGNING_KEY, "hook\\n" +
 * repository + "\\n" + hook)`, readable by the operator at
 * `GET /api/hooks/<owner>/<name>/<hook>`. Bodies are capped at 64 KiB, the
 * timestamp must be within 5 minutes, and a repeated signature starts nothing
 * new (the signature is the idempotency key).
 *
 * A webhook body becomes `inputs`: validated JSON that can never name a ref, an
 * image or a secret. The run always uses the head of the repository's default
 * branch at fire time.
 */

export const HOOK_BODY_MAX = 64 * 1024
const HOOK_WINDOW_SECONDS = 5 * 60
const NAME = /^[A-Za-z0-9._-]+$/
const SIGNATURE = /^[0-9a-f]{64}$/
const TIMESTAMP = /^\d+$/

const encoder = new TextEncoder()

const importKey = (secret: string): Promise<CryptoKey> =>
  crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])

const join = (head: Uint8Array, tail: Uint8Array): Uint8Array => {
  const out = new Uint8Array(head.length + tail.length)
  out.set(head)
  out.set(tail, head.length)
  return out
}

const hex = (bytes: ArrayBuffer): string =>
  [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("")

/**
 * Constant-time comparison over equal-length hex. Written out instead of using
 * `timingSafeEqual` so verification compares the same way in every runtime the
 * tests run in. Lengths are checked first (a wrong-length signature is refused
 * before this), so the loop itself reveals nothing about the content.
 */
const equalHex = (a: string, b: string): boolean => {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

/** The secret that signs and verifies one hook. Binding the repository and the hook stops a signature for one hook from firing another. */
export const hookSecret = async (signingKey: string, repository: string, hook: string): Promise<string> =>
  hex(await crypto.subtle.sign("HMAC", await importKey(signingKey), encoder.encode(`hook\n${repository}\n${hook}`)))

/** `HMAC(secret, "<timestamp>.<raw body>")`, hex. Kept separate so tests vector it independently. */
export const signHookBody = async (secret: string, timestamp: string, body: Uint8Array): Promise<string> =>
  hex(await crypto.subtle.sign("HMAC", await importKey(secret), join(encoder.encode(`${timestamp}.`), body)))

export type HookVerification =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string }

/**
 * Pure except for the HMAC itself (`nowMillis` is a parameter, so tests pin it).
 * Every refusal says which check failed, but a wrong signature never says how
 * close it was: the comparison is constant-time over equal-length hex.
 */
export const verifyHook = async (secret: string, body: Uint8Array, timestamp: string | null, signature: string | null, nowMillis: number): Promise<HookVerification> => {
  if (timestamp === null || !TIMESTAMP.test(timestamp)) return { ok: false, reason: "missing or malformed x-cf-ci-timestamp" }
  if (signature === null || !SIGNATURE.test(signature)) return { ok: false, reason: "missing or malformed x-cf-ci-signature" }
  const age = Math.abs(nowMillis / 1000 - Number(timestamp))
  if (!Number.isFinite(age) || age > HOOK_WINDOW_SECONDS) return { ok: false, reason: "timestamp is outside the 5-minute window" }
  const expected = await signHookBody(secret, timestamp, body)
  return equalHex(expected, signature) ? { ok: true } : { ok: false, reason: "signature does not match" }
}

export interface HookPath {
  readonly repository: string
  readonly hook: string
}

/** The `/hooks/<owner>/<name>/<hook>` path, split. Anything else is not a hook route. */
export const parseHookPath = (pathname: string): HookPath | undefined => {
  const parts = pathname.split("/")
  if (parts.length !== 5 || parts[0] !== "" || parts[1] !== "hooks") return undefined
  const [owner, name, hook] = [parts[2], parts[3], parts[4]] as [string | undefined, string | undefined, string | undefined]
  if (owner === undefined || name === undefined || hook === undefined) return undefined
  if (!NAME.test(owner) || !NAME.test(name) || !NAME.test(hook)) return undefined
  return { repository: `${owner}/${name}`, hook }
}

/** A webhook body must decode to a JSON object: `inputs` have named fields, never a bare list. */
export const hookInputs = (json: unknown): { readonly ok: true; readonly inputs: Record<string, unknown> } | { readonly ok: false; readonly reason: string } => {
  if (typeof json !== "object" || json === null || Array.isArray(json)) return { ok: false, reason: "body must be a JSON object" }
  return { ok: true, inputs: json as Record<string, unknown> }
}

/**
 * Serves `POST /hooks/<owner>/<name>/<hook>`. Worker wiring (routing the path
 * here) belongs to worker.ts, which someone else owns; this export is the whole
 * route. Success is 202 with the run id. A repeated signature returns the same
 * run id without starting anything new.
 */
export const hookRoute = async (request: Request, env: Env): Promise<Response> => {
  const fail = (status: number, text: string): Response => Response.json({ error: { tag: status === 401 ? "Unauthorized" : "BadRequest", message: text } }, { status })
  try {
    if (request.method !== "POST") return fail(405, "POST only")
    const route = parseHookPath(new URL(request.url).pathname)
    if (route === undefined) return Response.json({ error: { tag: "NotFound", message: "no such hook" } }, { status: 404 })
    // Lowercase like the hub names: the secret must be derived from exactly the
    // string the operator reads back from GET /api/hooks, whatever the URL's case.
    const repository = route.repository.toLowerCase()
    if (!config().repositories.some((r) => r.toLowerCase() === repository)) {
      return Response.json({ error: { tag: "NotFound", message: "repository not configured" } }, { status: 404 })
    }
    const body = await bounded(request, HOOK_BODY_MAX)
    if (body === undefined) return Response.json({ error: { tag: "TooLarge", message: "body over 64 KiB" } }, { status: 413 })
    const secret = await hookSecret(env.SIGNING_KEY, repository, route.hook)
    const verified = await verifyHook(secret, body, request.headers.get("x-cf-ci-timestamp"), request.headers.get("x-cf-ci-signature"), Date.now())
    if (!verified.ok) return fail(401, verified.reason)
    let json: unknown
    try {
      json = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(body))
    } catch {
      return fail(400, "body is not UTF-8 JSON")
    }
    const parsed = hookInputs(json)
    if (!parsed.ok) return fail(400, parsed.reason)
    const stub = env.HUB.getByName(repository, { locationHint: config().locationHint })
    const signature = request.headers.get("x-cf-ci-signature") as string
    const outcome = await stub.webhook({ repository, hook: route.hook, inputs: parsed.inputs, signature })
    return outcome.ok
      ? Response.json({ id: outcome.id }, { status: 202 })
      : Response.json({ error: { tag: "Refused", message: outcome.message } }, { status: outcome.status })
  } catch (e) {
    console.error("hook", message(e))
    return Response.json({ error: { tag: "Internal", message: "internal error" } }, { status: 500 })
  }
}
