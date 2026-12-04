/** Failure-mode tests for @cf-ci/server signed webhook notification dispatcher.
 *
 *  Each test guards a silent or reliability defect:
 *  - malformed target JSON or unsafe URLs (`javascript:`, `file:`, credentials) crashing startup;
 *  - forged, tampered, or replayed webhook signatures passing verification;
 *  - slow or failing webhook endpoints throwing and blocking other targets.
 */

import { describe, expect, it } from "vitest"
import {
  parseNotificationTargets,
  sendNotifications,
  signNotificationPayload,
  verifyNotificationSignature,
  type NotificationTarget,
} from "../src/notify.ts"

describe("notify", () => {
  it("parses valid notification targets and drops malformed or unsafe entries cleanly", () => {
    expect(parseNotificationTargets(undefined)).toEqual([])
    expect(parseNotificationTargets("not-json")).toEqual([])
    expect(parseNotificationTargets('{"url":"https://example.com"}')).toEqual([])

    const raw = JSON.stringify([
      {
        url: "https://hooks.example.com/ci",
        secret: "whsec_123",
        events: ["run.completed", "run.failed"],
        repositories: ["acme/widgets"],
      },
      { url: "http://localhost:8787/hook" },
      { url: "javascript:alert(1)" },
      { url: "file:///etc/passwd" },
      { url: "https://user:pass@example.com/hook" },
      { url: "https://bad-event.example.com", events: ["run.bogus"] },
      { url: "https://bad-repo.example.com", repositories: [123] },
      null,
      42,
    ])

    expect(parseNotificationTargets(raw)).toEqual([
      {
        url: "https://hooks.example.com/ci",
        secret: "whsec_123",
        events: ["run.completed", "run.failed"],
        repositories: ["acme/widgets"],
      },
      { url: "http://localhost:8787/hook" },
    ])
  })

  it("signs and verifies HMAC-SHA256 notification headers and rejects tampering or skew", async () => {
    const secret = "top-secret-webhook-key"
    const body = JSON.stringify({ event: "run.failed", repository: "acme/widgets", run_id: "r1" })
    const nowSec = 1_700_000_000
    const sig = await signNotificationPayload(body, secret, nowSec)
    expect(sig).toMatch(/^sha256=[0-9a-f]{64}$/)

    const headers = new Headers({
      "X-CF-CI-Timestamp": String(nowSec),
      "X-CF-CI-Signature-256": sig,
    })

    expect(await verifyNotificationSignature(body, headers, secret, nowSec + 5)).toBe(true)
    expect(await verifyNotificationSignature(body + " ", headers, secret, nowSec + 5)).toBe(false)
    expect(await verifyNotificationSignature(body, headers, "wrong-secret", nowSec + 5)).toBe(false)
    expect(await verifyNotificationSignature(body, headers, secret, nowSec + 301)).toBe(false)
    expect(await verifyNotificationSignature(body, new Headers(), secret, nowSec)).toBe(false)
  })

  it("filters by event and repository and returns per-target outcomes without throwing", async () => {
    const targets: NotificationTarget[] = [
      {
        url: "https://ok.example.com/hook",
        secret: "sec-1",
        events: ["run.completed"],
        repositories: ["acme/widgets"],
      },
      {
        url: "https://skip-event.example.com/hook",
        events: ["run.failed"],
      },
      {
        url: "https://skip-repo.example.com/hook",
        repositories: ["acme/other"],
      },
      {
        url: "https://fail-500.example.com/hook",
      },
      {
        url: "https://network-err.example.com/hook",
      },
    ]

    const seen: Array<{ readonly url: string; readonly headers: Headers; readonly body: string }> = []
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      const headers = new Headers(init?.headers)
      const body = typeof init?.body === "string" ? init.body : ""
      seen.push({ url, headers, body })

      if (url.includes("fail-500")) return new Response("err", { status: 500 })
      if (url.includes("network-err")) throw new Error("connection refused")
      return new Response("ok", { status: 202 })
    }

    const nowMs = 1_700_000_000_000
    const results = await sendNotifications(
      targets,
      "run.completed",
      { repository: "acme/widgets", run_id: "r_42" },
      fakeFetch,
      nowMs,
    )

    expect(results).toEqual([
      { url: "https://ok.example.com/hook", ok: true, status: 202 },
      { url: "https://fail-500.example.com/hook", ok: false, status: 500, error: "HTTP 500" },
      { url: "https://network-err.example.com/hook", ok: false, error: "connection refused" },
    ])

    const okReq = seen.find((s) => s.url.includes("ok.example.com"))!
    expect(okReq.headers.get("X-CF-CI-Event")).toBe("run.completed")
    expect(okReq.headers.get("X-CF-CI-Timestamp")).toBe("1700000000")
    expect(await verifyNotificationSignature(okReq.body, okReq.headers, "sec-1", 1_700_000_000)).toBe(true)
  })
})
