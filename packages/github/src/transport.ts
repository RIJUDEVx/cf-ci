import * as Layer from "effect/Layer"
import * as FetchHttpClient from "effect/http/FetchHttpClient"

/**
 * The fetch-based HttpClient with `redirect: "manual"`. `fetch` follows redirects by default, and would resend
 * credentials to wherever a 3xx points; this layer leaves redirects to the caller, who refuses them.
 * Use it for every client that carries a token.
 */
export const noRedirectTransport: Layer.Layer<import("effect/http/HttpClient").HttpClient> = FetchHttpClient.layer.pipe(
  Layer.provide(Layer.succeed(FetchHttpClient.RequestInit)({ redirect: "manual" })),
)
