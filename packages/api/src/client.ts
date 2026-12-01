import * as Effect from "effect/Effect"
import type * as Schema from "effect/Schema"
import * as HttpClient from "effect/http/HttpClient"
import type { HttpClientError } from "effect/http/HttpClientError"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import {
  ApiError,
  ApiErrorBody,
  ApproveBody,
  CacheReport,
  CachesQuery,
  CancelBody,
  DispatchBody,
  EventsPage,
  EventsQuery,
  IdReply,
  ListRunsQuery,
  RerunBody,
  ResolveBody,
  RunDetail,
  RunsPage,
} from "./schemas.ts"

/** Every failure a call can have: the server refused it, the wire failed, or the reply does not match its schema. */
export type ApiFailure = ApiError | HttpClientError | Schema.SchemaError

/** Route table: the one place paths live. The server binds these; the client below calls these. */
export const routes = {
  listRuns: { method: "GET", path: "/api/runs", query: ListRunsQuery, reply: RunsPage },
  getRun: { method: "GET", path: "/api/runs/:id", reply: RunDetail },
  events: { method: "GET", path: "/api/attempts/:id/events", query: EventsQuery, reply: EventsPage },
  caches: { method: "GET", path: "/api/caches", query: CachesQuery, reply: CacheReport },
  cancel: { method: "POST", path: "/api/runs/:id/cancel", body: CancelBody },
  rerun: { method: "POST", path: "/api/runs/:id/rerun", body: RerunBody, reply: IdReply },
  approve: { method: "POST", path: "/api/runs/:id/approve", body: ApproveBody },
  resolve: { method: "POST", path: "/api/runs/:id/resolve", body: ResolveBody },
  dispatch: { method: "POST", path: "/api/dispatch", body: DispatchBody, reply: IdReply },
} as const

export interface ClientConfig {
  /** Origin the API is served from, e.g. `https://ci.example.dev`. */
  readonly url: string
  /** Operator bearer token. Sent only as the Authorization header, never in a URL. */
  readonly token: string
}

export interface CiClient {
  readonly listRuns: (query: typeof ListRunsQuery.Type) => Effect.Effect<typeof RunsPage.Type, ApiFailure>
  readonly getRun: (id: string) => Effect.Effect<typeof RunDetail.Type, ApiFailure>
  /** Long poll: the server holds the request up to `wait` seconds (max 25) until events past `from` exist. */
  readonly events: (attemptId: string, from: number, wait: number) => Effect.Effect<typeof EventsPage.Type, ApiFailure>
  readonly caches: (repository?: string) => Effect.Effect<typeof CacheReport.Type, ApiFailure>
  readonly cancel: (id: string, body: typeof CancelBody.Type) => Effect.Effect<void, ApiFailure>
  readonly rerun: (id: string, only: "failed" | "all") => Effect.Effect<typeof IdReply.Type, ApiFailure>
  readonly approve: (id: string, job: string, key: string) => Effect.Effect<void, ApiFailure>
  readonly resolve: (id: string, job: string, key: string, as: "success" | "failure") => Effect.Effect<void, ApiFailure>
  readonly dispatch: (body: typeof DispatchBody.Type) => Effect.Effect<typeof IdReply.Type, ApiFailure>
}

const fill = (path: string, id: string): string => path.replace(":id", encodeURIComponent(id))

/** Builds the typed client on the caller's `HttpClient`. The `HttpClient` requirement is satisfied here, once. */
export const makeClient = (config: ClientConfig): Effect.Effect<CiClient, never, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient
    const origin = new URL(config.url)

    const urlFor = (path: string, query?: Record<string, string | number | boolean | undefined>): URL => {
      const url = new URL(path, origin)
      if (query !== undefined) {
        for (const [key, value] of Object.entries(query)) {
          if (value !== undefined) url.searchParams.set(key, String(value))
        }
      }
      return url
    }

    /** A non-2xx reply must carry the typed error body; if it does not, the failure is tagged "unparsed". */
    const send = (request: HttpClientRequest.HttpClientRequest) =>
      http.execute(request.pipe(HttpClientRequest.bearerToken(config.token))).pipe(
        Effect.flatMap((response) => {
          if (response.status >= 200 && response.status < 300) return Effect.succeed(response)
          return HttpClientResponse.schemaBodyJson(ApiErrorBody)(response).pipe(
            Effect.map((body) => new ApiError({ status: response.status, tag: body.error.tag, message: body.error.message })),
            Effect.catch(() =>
              Effect.succeed(new ApiError({ status: response.status, tag: "unparsed", message: `HTTP ${response.status} with no typed error body` })),
            ),
            Effect.flatMap((error) => Effect.fail(error)),
          )
        }),
      )

    const decode = <S extends Schema.Constraint>(schema: S) => (response: HttpClientResponse.HttpClientResponse) =>
      HttpClientResponse.schemaBodyJson(schema)(response)

    return {
      listRuns: (query) =>
        send(HttpClientRequest.get(urlFor(routes.listRuns.path, query))).pipe(Effect.flatMap(decode(RunsPage))),
      getRun: (id) =>
        send(HttpClientRequest.get(urlFor(fill(routes.getRun.path, id)))).pipe(Effect.flatMap(decode(RunDetail))),
      events: (attemptId, from, wait) =>
        send(HttpClientRequest.get(urlFor(fill(routes.events.path, attemptId), { from, wait }))).pipe(
          Effect.flatMap(decode(EventsPage)),
        ),
      caches: (repository) =>
        send(HttpClientRequest.get(urlFor(routes.caches.path, { repository }))).pipe(Effect.flatMap(decode(CacheReport))),
      cancel: (id, body) =>
        send(HttpClientRequest.post(urlFor(fill(routes.cancel.path, id))).pipe(HttpClientRequest.bodyJsonUnsafe(body))).pipe(
          Effect.asVoid,
        ),
      rerun: (id, only) =>
        send(HttpClientRequest.post(urlFor(fill(routes.rerun.path, id))).pipe(HttpClientRequest.bodyJsonUnsafe({ only }))).pipe(
          Effect.flatMap(decode(IdReply)),
        ),
      approve: (id, job, key) =>
        send(HttpClientRequest.post(urlFor(fill(routes.approve.path, id))).pipe(HttpClientRequest.bodyJsonUnsafe({ job, key }))).pipe(
          Effect.asVoid,
        ),
      resolve: (id, job, key, as) =>
        send(HttpClientRequest.post(urlFor(fill(routes.resolve.path, id))).pipe(HttpClientRequest.bodyJsonUnsafe({ job, key, as }))).pipe(
          Effect.asVoid,
        ),
      dispatch: (body) =>
        send(HttpClientRequest.post(urlFor(routes.dispatch.path)).pipe(HttpClientRequest.bodyJsonUnsafe(body))).pipe(
          Effect.flatMap(decode(IdReply)),
        ),
    }
  })
