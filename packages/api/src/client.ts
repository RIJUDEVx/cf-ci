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
  ArtifactsPage,
  ArtifactsQuery,
  AuditPage,
  AuditQuery,
  CacheReport,
  CachesQuery,
  CancelBody,
  DispatchBody,
  DispatchStatus,
  EventsPage,
  EventsQuery,
  HookSecretReply,
  IdReply,
  ListRunsQuery,
  PutSecretBody,
  RerunBody,
  ResolveBody,
  RunDetail,
  RunsPage,
  SchedulesPage,
  SecretKeyReply,
  SecretsAuditPage,
  SecretsDiffPage,
  SecretsPage,
  SecretsQuery,
  ShellBody,
  ShellReply,
  StatsQuery,
  StatsReport,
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
  dispatchStatus: { method: "GET", path: "/api/dispatch/:id", reply: DispatchStatus },
  secrets: { method: "GET", path: "/api/secrets", query: SecretsQuery, reply: SecretsPage },
  secretKey: { method: "GET", path: "/api/secrets/key", query: SecretsQuery, reply: SecretKeyReply },
  putSecret: { method: "PUT", path: "/api/secrets", body: PutSecretBody },
  deleteSecret: { method: "DELETE", path: "/api/secrets", query: SecretsQuery },
  secretsAudit: { method: "GET", path: "/api/secrets/audit", query: SecretsQuery, reply: SecretsAuditPage },
  secretsDiff: { method: "GET", path: "/api/secrets/diff", query: SecretsQuery, reply: SecretsDiffPage },
  schedules: { method: "GET", path: "/api/schedules", query: CachesQuery, reply: SchedulesPage },
  hookSecret: { method: "GET", path: "/api/hooks/:owner/:name/:hook", reply: HookSecretReply },
  runArtifacts: { method: "GET", path: "/api/runs/:id/artifacts", reply: ArtifactsPage },
  downloadArtifact: { method: "GET", path: "/api/artifacts", query: ArtifactsQuery },
  audit: { method: "GET", path: "/api/audit", query: AuditQuery, reply: AuditPage },
  stats: { method: "GET", path: "/api/stats", query: StatsQuery, reply: StatsReport },
  releaseAttempt: { method: "POST", path: "/api/attempts/:id/release" },
  shellAttempt: { method: "POST", path: "/api/attempts/:id/shell", body: ShellBody, reply: ShellReply },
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
  /** A dispatch that is still evaluating reports pending; a refused one names its reason. */
  readonly dispatchStatus: (id: string) => Effect.Effect<typeof DispatchStatus.Type, ApiFailure>
  readonly secrets: (repository: string, environment?: string) => Effect.Effect<typeof SecretsPage.Type, ApiFailure>
  readonly secretKey: (repository: string) => Effect.Effect<typeof SecretKeyReply.Type, ApiFailure>
  readonly putSecret: (body: typeof PutSecretBody.Type) => Effect.Effect<void, ApiFailure>
  readonly deleteSecret: (repository: string, environment: string, name: string) => Effect.Effect<void, ApiFailure>
  readonly secretsAudit: (repository: string, limit?: number) => Effect.Effect<typeof SecretsAuditPage.Type, ApiFailure>
  readonly secretsDiff: (repository: string, environment: string) => Effect.Effect<typeof SecretsDiffPage.Type, ApiFailure>
  readonly schedules: (repository?: string) => Effect.Effect<typeof SchedulesPage.Type, ApiFailure>
  readonly hookSecret: (owner: string, name: string, hook: string) => Effect.Effect<typeof HookSecretReply.Type, ApiFailure>
  readonly runArtifacts: (id: string) => Effect.Effect<typeof ArtifactsPage.Type, ApiFailure>
  readonly downloadArtifact: (attempt: string, name: string) => Effect.Effect<ArrayBuffer, ApiFailure>
  readonly audit: (query?: typeof AuditQuery.Type) => Effect.Effect<typeof AuditPage.Type, ApiFailure>
  readonly stats: (repository?: string) => Effect.Effect<typeof StatsReport.Type, ApiFailure>
  readonly releaseAttempt: (attemptId: string) => Effect.Effect<void, ApiFailure>
  readonly shellAttempt: (attemptId: string, body: typeof ShellBody.Type) => Effect.Effect<typeof ShellReply.Type, ApiFailure>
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
        Effect.withSpan("api.request", {
          kind: "client",
          attributes: { "http.method": request.method, "http.url": request.url },
        }),
        Effect.annotateLogs({ component: "api-client" }),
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
      dispatchStatus: (id) =>
        send(HttpClientRequest.get(urlFor(fill(routes.dispatchStatus.path, id)))).pipe(
          Effect.flatMap(decode(DispatchStatus)),
        ),
      secrets: (repository, environment) =>
        send(HttpClientRequest.get(urlFor(routes.secrets.path, { repository, environment }))).pipe(
          Effect.flatMap(decode(SecretsPage)),
        ),
      secretKey: (repository) =>
        send(HttpClientRequest.get(urlFor(routes.secretKey.path, { repository }))).pipe(
          Effect.flatMap(decode(SecretKeyReply)),
        ),
      putSecret: (body) =>
        send(HttpClientRequest.put(urlFor(routes.putSecret.path)).pipe(HttpClientRequest.bodyJsonUnsafe(body))).pipe(
          Effect.asVoid,
        ),
      deleteSecret: (repository, environment, name) =>
        send((HttpClientRequest as unknown as { delete: (url: URL, opts?: unknown) => HttpClientRequest.HttpClientRequest }).delete(urlFor(routes.deleteSecret.path, { repository, environment, name }))).pipe(
          Effect.asVoid,
        ),
      secretsAudit: (repository, limit) =>
        send(HttpClientRequest.get(urlFor(routes.secretsAudit.path, { repository, limit }))).pipe(
          Effect.flatMap(decode(SecretsAuditPage)),
        ),
      secretsDiff: (repository, environment) =>
        send(HttpClientRequest.get(urlFor("/api/secrets/diff", { repository, environment }))).pipe(
          Effect.flatMap(decode(SecretsDiffPage)),
        ),
      schedules: (repository) =>
        send(HttpClientRequest.get(urlFor(routes.schedules.path, { repository }))).pipe(Effect.flatMap(decode(SchedulesPage))),
      hookSecret: (owner, name, hook) =>
        send(HttpClientRequest.get(urlFor(routes.hookSecret.path.replace(":owner", encodeURIComponent(owner)).replace(":name", encodeURIComponent(name)).replace(":hook", encodeURIComponent(hook))))).pipe(
          Effect.flatMap(decode(HookSecretReply)),
        ),
      runArtifacts: (id) =>
        send(HttpClientRequest.get(urlFor(fill(routes.runArtifacts.path, id)))).pipe(
          Effect.flatMap(decode(ArtifactsPage)),
        ),
      downloadArtifact: (attempt, name) =>
        send(HttpClientRequest.get(urlFor(routes.downloadArtifact.path, { attempt, name }))).pipe(
          Effect.flatMap((response) =>
            Effect.mapError(
              response.arrayBuffer,
              () => new ApiError({ status: response.status, tag: "unparsed", message: "could not read the artifact bytes" }),
            )
          ),
        ),
      audit: (query) =>
        send(HttpClientRequest.get(urlFor(routes.audit.path, query))).pipe(Effect.flatMap(decode(AuditPage))),
      stats: (repository) =>
        send(HttpClientRequest.get(urlFor(routes.stats.path, { repository }))).pipe(Effect.flatMap(decode(StatsReport))),
      releaseAttempt: (attemptId) =>
        send(HttpClientRequest.post(urlFor(fill(routes.releaseAttempt.path, attemptId))).pipe(HttpClientRequest.bodyJsonUnsafe({}))).pipe(
          Effect.asVoid,
        ),
      shellAttempt: (attemptId, body) =>
        send(HttpClientRequest.post(urlFor(fill(routes.shellAttempt.path, attemptId))).pipe(HttpClientRequest.bodyJsonUnsafe(body))).pipe(
          Effect.flatMap(decode(ShellReply)),
        ),
    }
  })
