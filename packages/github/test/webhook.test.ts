import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import { describe, expect, it } from "vitest"
import { acceptDelivery } from "../src/delivery.ts"
import { verifyWebhook } from "../src/webhook.ts"

const SECRET = Redacted.make("whsec_test")
const encoder = new TextEncoder()

const sign = async (secret: string, body: Uint8Array): Promise<string> => {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new Uint8Array(body)))
  return `sha256=${Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("")}`
}

const headersWith = (signature: string | undefined): Headers => {
  const h = new Headers({ "x-github-delivery": "d-1", "x-github-event": "push" })
  if (signature !== undefined) h.set("x-hub-signature-256", signature)
  return h
}

const failureTag = (effect: Effect.Effect<unknown, { readonly _tag: string }>): Promise<string> =>
  Effect.runPromise(effect.pipe(Effect.flip, Effect.map((e) => e._tag)))

describe("verifyWebhook", () => {
  const body = encoder.encode(JSON.stringify({ ref: "refs/heads/main" }))

  it("accepts a correct signature over the exact body", async () => {
    const sig = await sign("whsec_test", body)
    await Effect.runPromise(verifyWebhook(SECRET, headersWith(sig), body))
  })

  it("reports a missing signature as missing", async () => {
    expect(await failureTag(verifyWebhook(SECRET, headersWith(undefined), body))).toBe("WebhookSignatureMissing")
  })

  it("refuses a signature made with another secret", async () => {
    const sig = await sign("whsec_other", body)
    expect(await failureTag(verifyWebhook(SECRET, headersWith(sig), body))).toBe("WebhookSignatureInvalid")
  })

  it("refuses a valid signature over a different body", async () => {
    const sig = await sign("whsec_test", encoder.encode("{}"))
    expect(await failureTag(verifyWebhook(SECRET, headersWith(sig), body))).toBe("WebhookSignatureInvalid")
  })

  it("refuses a malformed signature header", async () => {
    expect(await failureTag(verifyWebhook(SECRET, headersWith("sha256=zz"), body))).toBe("WebhookSignatureInvalid")
  })

  it("refuses an empty webhook secret instead of accepting or crashing", async () => {
    const sig = await sign("whsec_test", body)
    expect(await failureTag(verifyWebhook(Redacted.make(""), headersWith(sig), body))).toBe("WebhookSignatureInvalid")
  })

  // The security property: a body that fails the signature must never reach the decoder.
  it("rejects an unsigned body before it is parsed", async () => {
    const notJson = encoder.encode("{ not json")
    expect(await failureTag(acceptDelivery(SECRET, headersWith(undefined), notJson))).toBe("WebhookSignatureMissing")
  })

  it("parses a correctly signed body, and only then reports a parse failure", async () => {
    const notJson = encoder.encode("{ not json")
    const sig = await sign("whsec_test", notJson)
    expect(await failureTag(acceptDelivery(SECRET, headersWith(sig), notJson))).toBe("DeliveryInvalid")
  })
})
