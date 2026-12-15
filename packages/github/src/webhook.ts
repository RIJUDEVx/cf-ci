import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"

export class WebhookSignatureMissing extends Schema.TaggedError<WebhookSignatureMissing>()("WebhookSignatureMissing", {}) {}
export class WebhookSignatureInvalid extends Schema.TaggedError<WebhookSignatureInvalid>()("WebhookSignatureInvalid", {
  reason: Schema.String,
}) {}

const SIGNATURE_HEADER = "x-hub-signature-256"
const HEX_SIGNATURE = /^sha256=([0-9a-f]{64})$/
const encoder = new TextEncoder()

const fromHex = (hex: string): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

/**
 * Checks GitHub's `X-Hub-Signature-256` over the raw body. Run this before the body is parsed. The comparison is
 * done by `crypto.subtle.verify`, which compares in constant time, so the failure reason reveals nothing about
 * how many bytes matched.
 */
export const verifyWebhook = (
  secret: Redacted.Redacted<string>,
  headers: Headers,
  body: Uint8Array,
): Effect.Effect<void, WebhookSignatureMissing | WebhookSignatureInvalid> =>
  Effect.gen(function*() {
    const rawSecret = Redacted.value(secret)
    if (rawSecret === "") return yield* new WebhookSignatureInvalid({ reason: "webhook secret is empty" })
    const header = headers.get(SIGNATURE_HEADER)
    if (header === null) return yield* new WebhookSignatureMissing({})
    const match = HEX_SIGNATURE.exec(header)
    if (match === null) return yield* new WebhookSignatureInvalid({ reason: "malformed signature header" })
    const signature = fromHex(match[1]!)
    const valid = yield* Effect.tryPromise({
      try: async () => {
        const key = await crypto.subtle.importKey(
          "raw",
          encoder.encode(rawSecret),
          { name: "HMAC", hash: "SHA-256" },
          false,
          ["verify"],
        )
        return crypto.subtle.verify("HMAC", key, signature, new Uint8Array(body))
      },
      catch: () => new WebhookSignatureInvalid({ reason: "verification failed" }),
    })
    if (!valid) return yield* new WebhookSignatureInvalid({ reason: "signature does not match body" })
  })
