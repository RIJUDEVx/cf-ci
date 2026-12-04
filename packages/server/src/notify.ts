import { hex, message } from "./util.ts"

const encoder = new TextEncoder()

const DELIVERY_TIMEOUT_MS = 5_000
const DEFAULT_MAX_SKEW_SEC = 300
const SIGNATURE_HEADER = "x-cf-ci-signature-256"
const TIMESTAMP_HEADER = "x-cf-ci-timestamp"
const HEX_SIGNATURE = /^sha256=([0-9a-f]{64})$/

export type NotificationEvent =
  | "run.completed"
  | "run.failed"
  | "run.approval_required"
  | "run.unknown"

const VALID_EVENTS: ReadonlySet<string> = new Set<NotificationEvent>([
  "run.completed",
  "run.failed",
  "run.approval_required",
  "run.unknown",
])

export interface NotificationTarget {
  readonly url: string
  readonly secret?: string
  readonly events?: ReadonlyArray<NotificationEvent>
  readonly repositories?: ReadonlyArray<string>
}

export interface NotificationPayload {
  readonly repository: string
  readonly [key: string]: unknown
}

export interface NotificationDeliveryResult {
  readonly url: string
  readonly ok: boolean
  readonly status?: number
  readonly error?: string
}

const isValidHttpUrl = (rawUrl: string): boolean => {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false
    if (parsed.username !== "" || parsed.password !== "") return false
    return true
  } catch {
    return false
  }
}

const parseStringArray = (value: unknown): ReadonlyArray<string> | undefined => {
  if (!Array.isArray(value)) return undefined
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== "string" || item.length === 0) return undefined
    out.push(item)
  }
  return out
}

const parseEventsArray = (value: unknown): ReadonlyArray<NotificationEvent> | undefined => {
  if (!Array.isArray(value)) return undefined
  const out: NotificationEvent[] = []
  for (const item of value) {
    if (typeof item !== "string" || !VALID_EVENTS.has(item)) return undefined
    out.push(item as NotificationEvent)
  }
  return out
}

/** Parses `NotificationTarget[]` JSON from env/config, validating URLs and dropping malformed entries safely. */
export const parseNotificationTargets = (raw?: string): ReadonlyArray<NotificationTarget> => {
  if (raw === undefined || raw.trim() === "") return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []

  const targets: NotificationTarget[] = []
  for (const item of parsed) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue
    const candidate = item as {
      readonly url?: unknown
      readonly secret?: unknown
      readonly events?: unknown
      readonly repositories?: unknown
    }
    if (typeof candidate.url !== "string" || !isValidHttpUrl(candidate.url)) continue

    let secret: string | undefined
    if (candidate.secret !== undefined) {
      if (typeof candidate.secret !== "string") continue
      if (candidate.secret.length > 0) secret = candidate.secret
    }

    let events: ReadonlyArray<NotificationEvent> | undefined
    if (candidate.events !== undefined) {
      events = parseEventsArray(candidate.events)
      if (events === undefined) continue
    }

    let repositories: ReadonlyArray<string> | undefined
    if (candidate.repositories !== undefined) {
      repositories = parseStringArray(candidate.repositories)
      if (repositories === undefined) continue
    }

    targets.push({
      url: candidate.url,
      ...(secret !== undefined ? { secret } : {}),
      ...(events !== undefined ? { events } : {}),
      ...(repositories !== undefined ? { repositories } : {}),
    })
  }

  return targets
}

const importHmacKey = (secret: string, usage: "sign" | "verify"): Promise<CryptoKey> =>
  crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    [usage],
  )

/** Computes `sha256=<hex>` over `"${timestampSec}.${body}"` using HMAC-SHA256. */
export const signNotificationPayload = async (
  body: string,
  secret: string,
  timestampSec: number,
): Promise<string> => {
  const key = await importHmacKey(secret, "sign")
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(`${timestampSec}.${body}`))
  return `sha256=${hex(mac)}`
}

const fromHex = (hexStr: string): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(hexStr.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hexStr.slice(i * 2, i * 2 + 2), 16)
  return out
}

/** Verifies `X-CF-CI-Timestamp` and `X-CF-CI-Signature-256` against `body` in constant time. */
export const verifyNotificationSignature = async (
  body: string,
  headers: Headers,
  secret: string,
  nowSec?: number,
  maxSkewSec: number = DEFAULT_MAX_SKEW_SEC,
): Promise<boolean> => {
  if (secret.length === 0) return false
  const tsHeader = headers.get(TIMESTAMP_HEADER)
  const sigHeader = headers.get(SIGNATURE_HEADER)
  if (tsHeader === null || sigHeader === null) return false

  if (!/^\d+$/.test(tsHeader)) return false
  const timestampSec = Number.parseInt(tsHeader, 10)
  if (!Number.isSafeInteger(timestampSec)) return false

  if (maxSkewSec >= 0) {
    const now = Math.floor(nowSec ?? Date.now() / 1000)
    if (Math.abs(now - timestampSec) > maxSkewSec) return false
  }

  const match = HEX_SIGNATURE.exec(sigHeader)
  if (match === null || match[1] === undefined) return false

  const signature = fromHex(match[1])
  const key = await importHmacKey(secret, "verify")
  return crypto.subtle.verify("HMAC", key, signature, encoder.encode(`${timestampSec}.${body}`))
}

const deliverOne = async (
  target: NotificationTarget,
  event: NotificationEvent,
  body: string,
  timestampSec: number,
  fetchFn: typeof fetch,
): Promise<NotificationDeliveryResult> => {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error("notification timeout")), DELIVERY_TIMEOUT_MS)
  try {
    const headers = new Headers({
      "Content-Type": "application/json",
      "X-CF-CI-Event": event,
      "X-CF-CI-Timestamp": String(timestampSec),
    })
    if (target.secret !== undefined) {
      headers.set("X-CF-CI-Signature-256", await signNotificationPayload(body, target.secret, timestampSec))
    }
    const response = await fetchFn(target.url, {
      method: "POST",
      headers,
      body,
      signal: controller.signal,
    })
    if (!response.ok) {
      return {
        url: target.url,
        ok: false,
        status: response.status,
        error: `HTTP ${response.status}`,
      }
    }
    return { url: target.url, ok: true, status: response.status }
  } catch (err) {
    return { url: target.url, ok: false, error: message(err) }
  } finally {
    clearTimeout(timer)
  }
}

/** Filters targets by event and repository, then dispatches signed JSON notifications concurrently with a 5s timeout. */
export const sendNotifications = async (
  targets: ReadonlyArray<NotificationTarget>,
  event: NotificationEvent,
  payload: NotificationPayload,
  fetchFn: typeof fetch = fetch,
  nowMs?: number,
): Promise<ReadonlyArray<NotificationDeliveryResult>> => {
  const matching = targets.filter((target) => {
    if (target.events !== undefined && target.events.length > 0 && !target.events.includes(event)) {
      return false
    }
    if (
      target.repositories !== undefined &&
      target.repositories.length > 0 &&
      !target.repositories.includes(payload.repository)
    ) {
      return false
    }
    return true
  })

  if (matching.length === 0) return []

  const timestampSec = Math.floor((nowMs ?? Date.now()) / 1000)
  const body = JSON.stringify({ event, timestamp: timestampSec, ...payload })

  return Promise.all(matching.map((target) => deliverOne(target, event, body, timestampSec, fetchFn)))
}
