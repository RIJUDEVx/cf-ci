import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import { NotFound, Rejected, Transient, type GitHubError } from "./client.ts"

/** Permissions the CI app asks for. Reads only, except checks (status reporting) and deployments (environment gates). */
export const APP_PERMISSIONS = {
  checks: "write",
  contents: "read",
  pull_requests: "read",
  metadata: "read",
  statuses: "read",
  deployments: "write",
} as const

/** Events to ask for. GitHub sends `installation` to every App unasked, and refuses a manifest that names it. */
export const APP_EVENTS = ["pull_request", "push", "check_run", "check_suite", "deployment"] as const

export interface ManifestInput {
  readonly name: string
  readonly url: string
  readonly webhookUrl: string
  /** Where GitHub sends the browser after the app is created; must be the page that calls `convertManifest`. */
  readonly redirectUrl: string
  readonly setupUrl?: string
}

/** The JSON for GitHub's app-manifest flow (POST it to /settings/apps/new with a `manifest` form field). */
export const appManifest = (input: ManifestInput) => ({
  name: input.name,
  url: input.url,
  hook_attributes: { url: input.webhookUrl, active: true },
  redirect_url: input.redirectUrl,
  ...(input.setupUrl === undefined ? {} : { setup_url: input.setupUrl }),
  public: false,
  default_permissions: APP_PERMISSIONS,
  default_events: APP_EVENTS,
})

const Conversion = Schema.Struct({
  id: Schema.Number,
  slug: Schema.String,
  pem: Schema.String,
  webhook_secret: Schema.String,
})

export interface ConvertedApp {
  readonly appId: number
  readonly slug: string
  readonly privateKey: Redacted.Redacted<string>
  readonly webhookSecret: Redacted.Redacted<string>
}

/**
 * Exchanges the one-time `code` from the manifest redirect for the app's credentials. The code is single-use, so
 * the request is not retried. The returned key and secret are Redacted.
 */
export const convertManifest = (input: {
  readonly code: string
  readonly apiBase?: string
}): Effect.Effect<ConvertedApp, GitHubError, HttpClient.HttpClient> =>
  Effect.gen(function*() {
    const http = yield* HttpClient.HttpClient
    const api = input.apiBase ?? "https://api.github.com"
    const path = `/app-manifests/${encodeURIComponent(input.code)}/conversions`
    const req = HttpClientRequest.post(`${api}${path}`, {
      headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "cf-ci-github" },
    })
    const response = yield* http.execute(req).pipe(Effect.mapError(() => new Transient({ message: "transport failure" })))
    const text = yield* response.text.pipe(Effect.mapError(() => new Transient({ message: "body read failed" })))
    if (response.status === 404) return yield* new NotFound({ path })
    if (response.status < 200 || response.status >= 300) {
      return yield* new Rejected({ status: response.status, message: "manifest conversion refused" })
    }
    const json = yield* Effect.try({
      try: () => JSON.parse(text) as unknown,
      catch: () => new Rejected({ status: response.status, message: "conversion reply is not JSON" }),
    })
    const decoded = yield* Schema.decodeUnknownEffect(Conversion)(json).pipe(
      Effect.mapError(() => new Rejected({ status: response.status, message: "conversion reply has an unexpected shape" })),
    )
    return {
      appId: decoded.id,
      slug: decoded.slug,
      privateKey: Redacted.make(decoded.pem),
      webhookSecret: Redacted.make(decoded.webhook_secret),
    }
  })
