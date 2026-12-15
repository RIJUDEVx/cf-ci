import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import * as Semaphore from "effect/Semaphore"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import { AppKeyInvalid, signAppJwt } from "./app.ts"
import {
  BranchPoliciesReply,
  CustomRulesReply,
  EnvironmentReply,
  EnvironmentSecretsReply,
  EnvironmentVariablesReply,
  RepositoryVariablesReply,
  decodeEnvironment,
  type Environment,
  type EnvironmentSecretName,
  type EnvironmentVariable,
} from "./environments.ts"
import {
  DeploymentCreated,
  DeploymentsReply,
  deploymentPayload,
  toDeploymentSummary,
  type DeploymentInput,
  type DeploymentStatusInput,
  type DeploymentSummary,
} from "./deployments.ts"
import type { ChangedListing, TreeListing } from "./files.ts"

// ---- Typed errors. Messages come from GitHub's response body; no request header ever reaches an error.

export class RateLimited extends Schema.TaggedError<RateLimited>()("RateLimited", {
  status: Schema.Number,
  /** Epoch milliseconds after which a retry may succeed. */
  resetAt: Schema.Number,
  message: Schema.String,
}) {}
export class NotFound extends Schema.TaggedError<NotFound>()("NotFound", { path: Schema.String }) {}
export class Forbidden extends Schema.TaggedError<Forbidden>()("Forbidden", { path: Schema.String, message: Schema.String }) {}
/** 5xx, network failure, or timeout. Retried only for idempotent calls. */
export class Transient extends Schema.TaggedError<Transient>()("Transient", {
  status: Schema.optionalKey(Schema.Number),
  message: Schema.String,
}) {}
/** A deployment GitHub refused: required status checks not passed, or a merge conflict. Carries GitHub's message. */
export class DeploymentConflict extends Schema.TaggedError<DeploymentConflict>()("DeploymentConflict", {
  status: Schema.Number,
  message: Schema.String,
}) {}
/** A deployment GitHub rejected as invalid: unknown contexts, bad environment, spam. Carries GitHub's message. */
export class DeploymentUnprocessable extends Schema.TaggedError<DeploymentUnprocessable>()("DeploymentUnprocessable", {
  status: Schema.Number,
  message: Schema.String,
}) {}
/** Any other non-2xx answer: validation failures, conflicts, bad credentials. Never retried. */
export class Rejected extends Schema.TaggedError<Rejected>()("Rejected", { status: Schema.Number, message: Schema.String }) {}
/** A 2xx answer whose body does not have the shape we use, or a request we refuse to build. */
export class Malformed extends Schema.TaggedError<Malformed>()("Malformed", { message: Schema.String }) {}
/** A token request that would widen access: no repositories, or no permissions. Refused before any call. */
export class ScopeInvalid extends Schema.TaggedError<ScopeInvalid>()("ScopeInvalid", { reason: Schema.String }) {}
/**
 * A branch has protection rules of kinds we do not recognise and no known kind. We cannot say whether it is
 * protected, so the caller must refuse rather than guess.
 */
export class UnknownRuleKind extends Schema.TaggedError<UnknownRuleKind>()("UnknownRuleKind", { kinds: Schema.Array(Schema.String) }) {}

export type GitHubError =
  | RateLimited
  | NotFound
  | Forbidden
  | Transient
  | Rejected
  | Malformed
  | ScopeInvalid
  | UnknownRuleKind
  | DeploymentConflict
  | DeploymentUnprocessable
  | AppKeyInvalid

// ---- Shapes

export type Permission = "read" | "write"
export type Permissions = Readonly<Record<string, Permission>>

/** A repository inside one installation. Each call narrows its own token to the permission it needs. */
export interface RepoRef {
  readonly installationId: number
  readonly owner: string
  readonly repo: string
}

export interface TokenScope {
  readonly installationId: number
  /** Repository names (not owner/name). Must not be empty: an empty list would mean every repository. */
  readonly repositories: ReadonlyArray<string>
  readonly permissions: Permissions
}

export interface Annotation {
  readonly path: string
  readonly startLine: number
  readonly endLine: number
  readonly level: "notice" | "warning" | "failure"
  readonly message: string
  readonly title?: string
}

export interface CheckRunInput {
  readonly name: string
  readonly headSha: string
  /** Identity of this check on this commit. Re-sending with the same value updates the existing check run. */
  readonly externalId: string
  /** The check run's id from an earlier call. Skips looking it up, when there are no annotations to resume. */
  readonly id?: number
  readonly status: "queued" | "in_progress" | "completed"
  readonly conclusion?: "success" | "failure" | "neutral" | "cancelled" | "skipped" | "timed_out" | "action_required"
  readonly detailsUrl?: string
  /** Buttons while waiting: max 3, label <= 20, description <= 40, identifier <= 20. */
  readonly actions?: ReadonlyArray<{ readonly label: string; readonly description: string; readonly identifier: string }>
  readonly output?: {
    readonly title: string
    readonly summary: string
    readonly text?: string
    readonly annotations?: ReadonlyArray<Annotation>
  }
}

export interface CommitStatusInput {
  readonly sha: string
  readonly state: "error" | "failure" | "pending" | "success"
  readonly context: string
  readonly description?: string
  readonly targetUrl?: string
}

export type GitHubConfig =
  | {
    readonly appId: string
    readonly privateKey: Redacted.Redacted<string>
    /** Defaults to https://api.github.com. Only this origin ever receives a token. */
    readonly apiBase?: string
  }
  | {
    /** Personal access token (PAT) used when no GitHub App is installed. */
    readonly token: Redacted.Redacted<string>
    /** Defaults to https://api.github.com. Only this origin ever receives a token. */
    readonly apiBase?: string
  }

export const ANNOTATIONS_PER_REQUEST = 50
export const OUTPUT_TEXT_LIMIT_BYTES = 65535
export const STATUS_DESCRIPTION_MAX = 140

/** Converts a check run payload to a GitHub commit status for PAT mode (where `/check-runs` is unavailable). */
export const toCommitStatus = (input: CheckRunInput): CommitStatusInput => {
  const state: CommitStatusInput["state"] =
    input.status !== "completed" ? "pending"
    : input.conclusion === "success" || input.conclusion === "neutral" || input.conclusion === "skipped" ? "success"
    : input.conclusion === "cancelled" ? "error"
    : "failure"
  const rawDescription = input.output?.title?.trim() || (input.status === "completed" ? (input.conclusion ?? "completed") : input.status)
  const description = rawDescription.slice(0, STATUS_DESCRIPTION_MAX)
  return {
    sha: input.headSha,
    state,
    context: input.name,
    ...(description === "" ? {} : { description }),
    ...(input.detailsUrl === undefined || input.detailsUrl === "" ? {} : { targetUrl: input.detailsUrl }),
  }
}
const PR_FILES_PER_PAGE = 100
const PR_FILES_MAX_PAGES = 30 // 3000 files, GitHub's cap
const COMPARE_FILE_CAP = 300
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000
const MAX_ATTEMPTS = 3
const MAX_RETRY_WAIT_MS = 120_000
const SECONDARY_LIMIT_WAIT_MS = 60_000

const NAME = /^[A-Za-z0-9._-]+$/
const KNOWN_RULE_TYPES: ReadonlySet<string> = new Set([
  "creation", "update", "deletion", "required_linear_history", "merge_queue", "required_deployments",
  "required_signatures", "pull_request", "required_status_checks", "non_fast_forward", "commit_message_pattern",
  "commit_author_email_pattern", "committer_email_pattern", "branch_name_pattern", "tag_name_pattern",
  "workflows", "code_scanning", "copilot_code_review",
])

const checkRepo = (repo: RepoRef): Effect.Effect<void, ScopeInvalid> => {
  if (!NAME.test(repo.owner) || !NAME.test(repo.repo) || repo.owner === "." || repo.repo === "." || repo.owner === ".." || repo.repo === "..") {
    return Effect.fail(new ScopeInvalid({ reason: "owner or repository name has characters outside [A-Za-z0-9._-]" }))
  }
  return Effect.void
}

// ---- Output text: a cut on a UTF-8 boundary, never a partial character.

const encoder = new TextEncoder()
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false })

export const truncateUtf8 = (text: string, maxBytes: number): string => {
  const bytes = encoder.encode(text)
  if (bytes.length <= maxBytes) return text
  let end = maxBytes
  // bytes[end] is the first byte NOT kept; step back past any continuation bytes so the cut lands on a boundary.
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--
  return decoder.decode(bytes.subarray(0, end))
}

const chunk = <A>(items: ReadonlyArray<A>, size: number): Array<Array<A>> => {
  const out: Array<Array<A>> = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

const annotationBody = (a: Annotation) => ({
  path: a.path,
  start_line: a.startLine,
  end_line: a.endLine,
  annotation_level: a.level,
  message: a.message,
  ...(a.title === undefined ? {} : { title: a.title }),
})

// ---- Reply handling

interface Reply {
  readonly status: number
  readonly link: string | undefined
  readonly body: unknown
}

const jsonOrMessage = (text: string): unknown => {
  if (text === "") return undefined
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

const messageOf = (body: unknown): string => {
  if (typeof body === "object" && body !== null && "message" in body && typeof body.message === "string") return body.message
  return "no message"
}

const headerOf = (response: HttpClientResponse.HttpClientResponse, name: string): string | undefined => {
  const value = response.headers[name]
  return value === undefined ? undefined : value
}

const classify = (
  path: string,
  status: number,
  headers: { readonly retryAfter: string | undefined; readonly remaining: string | undefined; readonly reset: string | undefined },
  message: string,
  now: number,
): GitHubError => {
  if (status === 404) return new NotFound({ path })
  if (status === 403 || status === 429) {
    if (headers.retryAfter !== undefined && Number.isFinite(Number(headers.retryAfter))) {
      return new RateLimited({ status, resetAt: now + Number(headers.retryAfter) * 1000, message })
    }
    if (headers.remaining === "0" && headers.reset !== undefined && Number.isFinite(Number(headers.reset))) {
      return new RateLimited({ status, resetAt: Number(headers.reset) * 1000, message })
    }
    if (status === 429 || /secondary rate limit/i.test(message)) {
      return new RateLimited({ status, resetAt: now + SECONDARY_LIMIT_WAIT_MS, message })
    }
    return new Forbidden({ path, message })
  }
  if (status >= 500) return new Transient({ status, message })
  return new Rejected({ status, message })
}

const isRetryable = (error: GitHubError): boolean => error._tag === "Transient" || error._tag === "RateLimited"

const nextCursor = (link: string | undefined): string | undefined => {
  if (link === undefined) return undefined
  for (const part of link.split(",")) {
    const m = /<([^>]+)>;\s*rel="next"/.exec(part.trim())
    if (m === null) continue
    try {
      return new URL(m[1]!).searchParams.get("cursor") ?? undefined
    } catch {
      return undefined
    }
  }
  return undefined
}

// ---- Service

export interface GitHubShape {
  /** A token narrowed to exactly `scope`. Cached until 5 minutes before expiry; concurrent callers share one request. */
  readonly installationToken: (scope: TokenScope) => Effect.Effect<Redacted.Redacted<string>, GitHubError>
  /** Creates the check run, or updates the one with the same `externalId` on this commit. Annotations are appended by GitHub, so they are sent once per check run. */
  readonly ensureCheckRun: (repo: RepoRef, input: CheckRunInput) => Effect.Effect<{ readonly id: number }, GitHubError>
  /** Posts a commit status (`POST /repos/{owner}/{repo}/statuses/{sha}`). Used when authenticating with a PAT instead of a GitHub App. */
  readonly createCommitStatus: (repo: RepoRef, input: CommitStatusInput) => Effect.Effect<void, GitHubError>
  readonly getTree: (repo: RepoRef, commit: string) => Effect.Effect<TreeListing, GitHubError>
  /** Paths changed from `base` to `head`, both sides of renames. `truncated` at the 300-file cap. */
  readonly compareFiles: (repo: RepoRef, base: string, head: string) => Effect.Effect<ChangedListing, GitHubError>
  /** Paths changed by a pull request, up to 3000 files. `truncated` when the cap was reached. */
  readonly pullRequestFiles: (repo: RepoRef, pullNumber: number) => Effect.Effect<ChangedListing, GitHubError>
  /** Whether `commit` is `head` or one of its ancestors. */
  readonly contains: (repo: RepoRef, head: string, commit: string) => Effect.Effect<boolean, GitHubError>
  /** The commit a branch, tag or sha names. An annotated tag names the commit it points at. */
  readonly commitOf: (repo: RepoRef, ref: string) => Effect.Effect<string, GitHubError>
  readonly getRef: (repo: RepoRef, ref: string) => Effect.Effect<{ readonly ref: string; readonly sha: string; readonly type: string }, GitHubError>
  readonly getCommit: (repo: RepoRef, sha: string) => Effect.Effect<{ readonly sha: string; readonly treeSha: string; readonly parents: ReadonlyArray<string> }, GitHubError>
  /** Failed app webhook deliveries, one page. Pass `nextCursor` back for the next page. */
  readonly failedDeliveries: (cursor: string | undefined) => Effect.Effect<{ readonly items: ReadonlyArray<FailedDelivery>; readonly nextCursor: string | undefined }, GitHubError>
  readonly redeliver: (deliveryId: number) => Effect.Effect<void, GitHubError>
  /** Whether a branch is protected. Unknown rule kinds with no known kind fail with `UnknownRuleKind`. */
  readonly protection: (repo: RepoRef, branch: string) => Effect.Effect<{ readonly protected: boolean; readonly sources: ReadonlyArray<"branch" | "ruleset"> }, GitHubError>
  /**
   * The live environment: protection rules plus custom branch patterns. Unknown
   * rule kinds are kept (see `unknownRuleTypes`) so the gate can fail closed.
   * Reads deploy-time state, so the token is minted per call like every other read.
   */
  readonly getEnvironment: (repo: RepoRef, environment: string) => Effect.Effect<Environment, GitHubError>
  /** One page of environment variables (values included: variables are not secret). */
  readonly listEnvironmentVariables: (
    repo: RepoRef,
    environment: string,
    page?: number,
  ) => Effect.Effect<{ readonly variables: ReadonlyArray<EnvironmentVariable>; readonly totalCount: number }, GitHubError>
  /** Environment secret names and dates only. GitHub never returns values; neither do we. */
  readonly listEnvironmentSecretNames: (
    repo: RepoRef,
    environment: string,
  ) => Effect.Effect<{ readonly secrets: ReadonlyArray<EnvironmentSecretName>; readonly totalCount: number }, GitHubError>
  /** Repository variables (values included). */
  readonly listRepositoryVariables: (
    repo: RepoRef,
  ) => Effect.Effect<{ readonly variables: ReadonlyArray<EnvironmentVariable>; readonly totalCount: number }, GitHubError>
  /** Whether a user is an active team member. A 404 is "not a member", not an error. */
  readonly teamMembership: (
    repo: RepoRef,
    org: string,
    team: string,
    username: string,
  ) => Effect.Effect<{ readonly member: boolean; readonly role?: string }, GitHubError>
  /** A user's permission on the repository. */
  readonly collaboratorPermission: (
    repo: RepoRef,
    username: string,
  ) => Effect.Effect<{ readonly permission: "admin" | "maintain" | "write" | "triage" | "read" }, GitHubError>
  /**
   * Creates a deployment with `auto_merge: false` and our `cfci` payload. A 409
   * (checks not passed / merge conflict) rejects the job; a 422 (bad contexts)
   * is author error. Never retried: a second POST would create a second
   * deployment. After a lost reply, list by sha+environment and reuse the one
   * carrying our payload instead of creating another.
   */
  readonly createDeployment: (
    repo: RepoRef,
    input: DeploymentInput,
  ) => Effect.Effect<{ readonly id: number }, GitHubError | DeploymentConflict | DeploymentUnprocessable>
  /** Posts a deployment status. Not retried: statuses are an append-only log. */
  readonly createDeploymentStatus: (
    repo: RepoRef,
    deploymentId: number,
    input: DeploymentStatusInput,
  ) => Effect.Effect<void, GitHubError>
  /** Deployments for a sha+environment, newest first. Find ours by payload. */
  readonly listDeployments: (
    repo: RepoRef,
    query: { readonly sha?: string; readonly environment?: string },
  ) => Effect.Effect<ReadonlyArray<DeploymentSummary>, GitHubError>
}

export interface FailedDelivery {
  readonly id: number
  readonly guid: string
  readonly event: string
  readonly action: string | undefined
  readonly redelivery: boolean
  readonly deliveredAt: string
}

export class GitHubClient extends Context.Service<GitHubClient, GitHubShape>()("@cf-ci/github/GitHubClient") {}

const TokenReply = Schema.Struct({ token: Schema.String, expires_at: Schema.String })
const CheckRunList = Schema.Struct({
  total_count: Schema.Number,
  check_runs: Schema.Array(Schema.Struct({ id: Schema.Number, external_id: Schema.NullOr(Schema.String), output: Schema.Struct({ annotations_count: Schema.Number }) })),
})
const TreeReply = Schema.Struct({
  truncated: Schema.Boolean,
  tree: Schema.Array(Schema.Struct({ path: Schema.String, type: Schema.String, sha: Schema.String })),
})
const CompareStatusReply = Schema.Struct({ status: Schema.String })
const ShaReply = Schema.Struct({ sha: Schema.String })
const CompareReply = Schema.Struct({
  files: Schema.Array(Schema.Struct({ filename: Schema.String, previous_filename: Schema.optionalKey(Schema.String) })),
})
const PullFilesReply = Schema.Array(Schema.Struct({ filename: Schema.String, previous_filename: Schema.optionalKey(Schema.String) }))
const RefReply = Schema.Struct({ ref: Schema.String, object: Schema.Struct({ sha: Schema.String, type: Schema.String }) })
const CommitReply = Schema.Struct({ sha: Schema.String, tree: Schema.Struct({ sha: Schema.String }), parents: Schema.Array(Schema.Struct({ sha: Schema.String })) })
const DeliveriesReply = Schema.Array(Schema.Struct({
  id: Schema.Number,
  guid: Schema.String,
  event: Schema.String,
  action: Schema.NullOr(Schema.String),
  redelivery: Schema.Boolean,
  delivered_at: Schema.String,
}))
const BranchReply = Schema.Struct({ protected: Schema.Boolean })
const RulesReply = Schema.Array(Schema.Struct({ type: Schema.String }))
const CheckRunCreated = Schema.Struct({ id: Schema.Number })
const TeamMembershipReply = Schema.Struct({ state: Schema.Literals(["active", "pending"]), role: Schema.String })
const CollaboratorPermissionReply = Schema.Struct({
  permission: Schema.Literals(["admin", "maintain", "write", "triage", "read"]),
})

const decodeReply = <S extends Schema.Constraint>(schema: S, body: unknown, path: string) =>
  Schema.decodeUnknownEffect(schema)(body).pipe(
    Effect.mapError((e) => new Malformed({ message: `unexpected reply from ${path}: ${String(e)}` })),
  )

/** A ref or sha as URL path segments. Refuses whitespace, "..", and leading or trailing slashes. */
const segments = (ref: string): Effect.Effect<string, ScopeInvalid> => {
  if (ref === "" || /\s|\.\.|^\/|\/$/.test(ref)) {
    return Effect.fail(new ScopeInvalid({ reason: `refusing ref ${JSON.stringify(ref)}` }))
  }
  return Effect.succeed(ref.split("/").map(encodeURIComponent).join("/"))
}

/** Builds the client layer. Requires an `HttpClient`; the caller decides the transport (see `./transport.ts`). */
export const layer = (config: GitHubConfig): Layer.Layer<GitHubClient, never, HttpClient.HttpClient> =>
  Layer.effect(GitHubClient)(
    Effect.gen(function*() {
      const http = yield* HttpClient.HttpClient
      const api = config.apiBase ?? "https://api.github.com"
      const staticToken = "token" in config ? config.token : undefined

      const appJwt = Effect.gen(function*() {
        if (staticToken !== undefined) {
          return yield* new AppKeyInvalid({ reason: "GitHub App credentials are not configured" })
        }
        const appConfig = config as { readonly appId: string; readonly privateKey: Redacted.Redacted<string> }
        const now = yield* Clock.currentTimeMillis
        const jwt = yield* signAppJwt({ appId: appConfig.appId, privateKey: appConfig.privateKey, nowSeconds: Math.floor(now / 1000) })
        return Redacted.make(jwt)
      })

      // One request, classified. Reads the body so the connection is released before any retry.
      const once = (req: HttpClientRequest.HttpClientRequest, path: string): Effect.Effect<Reply, GitHubError> =>
        Effect.gen(function*() {
          const response = yield* http.execute(req).pipe(
            Effect.mapError(() => new Transient({ message: "transport failure" })),
          )
          const text = yield* response.text.pipe(Effect.mapError(() => new Transient({ message: "body read failed" })))
          const body = jsonOrMessage(text)
          const link = headerOf(response, "link")
          if (response.status >= 200 && response.status < 300) return { status: response.status, link, body }
          const now = yield* Clock.currentTimeMillis
          return yield* Effect.fail(classify(path, response.status, {
            retryAfter: headerOf(response, "retry-after"),
            remaining: headerOf(response, "x-ratelimit-remaining"),
            reset: headerOf(response, "x-ratelimit-reset"),
          }, messageOf(body), now))
        })

      // Retries only when `idempotent`. Waits as GitHub asks (retry-after, reset time); exponential for 5xx.
      const send = (req: HttpClientRequest.HttpClientRequest, path: string, idempotent: boolean): Effect.Effect<Reply, GitHubError> => {
        const attempt = (n: number): Effect.Effect<Reply, GitHubError> =>
          once(req, path).pipe(
            Effect.catchIf(
              (e) => idempotent && n < MAX_ATTEMPTS && isRetryable(e),
              (e) =>
                Effect.gen(function*() {
                  const now = yield* Clock.currentTimeMillis
                  const wait = e._tag === "RateLimited" ? Math.max(0, e.resetAt - now) : 500 * 2 ** (n - 1)
                  if (wait > MAX_RETRY_WAIT_MS) return yield* Effect.fail(e)
                  yield* Effect.sleep(wait)
                  return yield* attempt(n + 1)
                }),
            ),
          )
        return attempt(1)
      }

      const build = (
        method: "GET" | "POST" | "PATCH",
        path: string,
        auth: Redacted.Redacted<string>,
        options: { readonly query?: Record<string, string>; readonly body?: unknown } = {},
      ): Effect.Effect<HttpClientRequest.HttpClientRequest, GitHubError> =>
        Effect.gen(function*() {
          const query = options.query === undefined ? "" : `?${new URLSearchParams(options.query).toString()}`
          const base = HttpClientRequest.make(method)(`${api}${path}${query}`, {
            headers: {
              accept: "application/vnd.github+json",
              authorization: `Bearer ${Redacted.value(auth)}`,
              "x-github-api-version": "2022-11-28",
              "user-agent": "cf-ci-github",
            },
          })
          if (options.body === undefined) return base
          return yield* base.pipe(HttpClientRequest.bodyJson(options.body)).pipe(
            Effect.mapError(() => new Malformed({ message: "request body is not JSON-encodable" })),
          )
        })

      const tokenCache = new Map<string, { readonly token: Redacted.Redacted<string>; readonly expiresAt: number }>()
      const locks = new Map<string, Semaphore.Semaphore>()

      const installationToken = (scope: TokenScope): Effect.Effect<Redacted.Redacted<string>, GitHubError> =>
        Effect.gen(function*() {
          if (scope.repositories.length === 0) {
            return yield* new ScopeInvalid({ reason: "no repositories: an empty list would mean every repository" })
          }
          if (Object.keys(scope.permissions).length === 0) {
            return yield* new ScopeInvalid({ reason: "no permissions: an empty set would mean every permission" })
          }
          for (const name of scope.repositories) {
            if (!NAME.test(name)) return yield* new ScopeInvalid({ reason: "repository name has invalid characters" })
          }
          if (staticToken !== undefined) {
            if (Redacted.value(staticToken).trim() === "") {
              return yield* new ScopeInvalid({ reason: "GitHub token is empty" })
            }
            return staticToken
          }
          const key = JSON.stringify([
            scope.installationId,
            [...scope.repositories].sort(),
            Object.entries(scope.permissions).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
          ])
          const cached = yield* Effect.sync(() => tokenCache.get(key))
          const usable = (entry: { readonly expiresAt: number }, now: number) => entry.expiresAt - now > TOKEN_REFRESH_MARGIN_MS
          const now0 = yield* Clock.currentTimeMillis
          if (cached !== undefined && usable(cached, now0)) return cached.token

          const lock = locks.get(key) ?? Semaphore.makeUnsafe(1)
          locks.set(key, lock)
          return yield* lock.withPermits(1)(
            Effect.gen(function*() {
              const again = tokenCache.get(key)
              const nowLocked = yield* Clock.currentTimeMillis
              if (again !== undefined && usable(again, nowLocked)) return again.token
              const jwt = yield* appJwt
              const req = yield* build("POST", `/app/installations/${scope.installationId}/access_tokens`, jwt, {
                body: { repositories: [...scope.repositories], permissions: scope.permissions },
              })
              // Not retried: each attempt mints a new token.
              const reply = yield* send(req, "access_tokens", false)
              const decoded = yield* decodeReply(TokenReply, reply.body, "access_tokens")
              const expiresAt = Date.parse(decoded.expires_at)
              if (Number.isNaN(expiresAt)) return yield* new Malformed({ message: "access token has no valid expiry" })
              const token = Redacted.make(decoded.token)
              tokenCache.set(key, { token, expiresAt })
              return token
            }),
          )
        })

      const tokenFor = (repo: RepoRef, permissions: Permissions) =>
        installationToken({ installationId: repo.installationId, repositories: [repo.repo], permissions })

      const repoPath = (repo: RepoRef) => `/repos/${repo.owner}/${repo.repo}`

      const ensureCheckRun = (repo: RepoRef, input: CheckRunInput): Effect.Effect<{ readonly id: number }, GitHubError> =>
        Effect.gen(function*() {
          yield* checkRepo(repo)
          const token = yield* tokenFor(repo, { checks: "write" })
          const known = input.id !== undefined && (input.output?.annotations ?? []).length === 0 ? input.id : undefined
          const listPath = `${repoPath(repo)}/commits/${yield* segments(input.headSha)}/check-runs`
          let existing: (typeof CheckRunList.Type)["check_runs"][number] | undefined
          if (known !== undefined) existing = { id: known, external_id: input.externalId, output: { annotations_count: 0 } }
          else {
            // `all`: after a re-run, "latest" hides the older check run and an update to it would create a twin.
            const listReq = yield* build("GET", listPath, token, {
              query: { check_name: input.name, per_page: "100", filter: "all" },
            })
            const listed = yield* decodeReply(CheckRunList, (yield* send(listReq, listPath, true)).body, listPath)
            if (listed.total_count > listed.check_runs.length) {
              return yield* new Malformed({ message: `more than one page of check runs named ${input.name}` })
            }
            existing = listed.check_runs.find((r) => r.external_id === input.externalId)
          }

          // GitHub appends annotations and reports how many a check run has. Resume after those, so a retry that
          // follows a partly sent batch neither repeats nor drops any.
          const already = existing === undefined ? 0 : existing.output.annotations_count
          const pending = (input.output?.annotations ?? []).slice(already)
          const batches = chunk(pending, ANNOTATIONS_PER_REQUEST)
          const outputFor = (batch: ReadonlyArray<Annotation> | undefined) =>
            input.output === undefined
              ? undefined
              : {
                title: input.output.title,
                summary: truncateUtf8(input.output.summary, OUTPUT_TEXT_LIMIT_BYTES),
                ...(input.output.text === undefined ? {} : { text: truncateUtf8(input.output.text, OUTPUT_TEXT_LIMIT_BYTES) }),
                ...(batch === undefined ? {} : { annotations: batch.map(annotationBody) }),
              }
          const common = {
            name: input.name,
            status: input.status,
            ...(input.conclusion === undefined ? {} : { conclusion: input.conclusion }),
            ...(input.detailsUrl === undefined ? {} : { details_url: input.detailsUrl }),
            ...(input.actions === undefined ? {} : {
              actions: input.actions.slice(0, 3).map((a) => ({
                label: a.label.slice(0, 20),
                description: a.description.slice(0, 40),
                identifier: a.identifier.slice(0, 20),
              })),
            }),
          }

          const firstBatch = batches[0]

          let id: number
          if (existing === undefined) {
            // Not retried: a second POST would create a duplicate check run.
            const createPath = `${repoPath(repo)}/check-runs`
            const createReq = yield* build("POST", createPath, token, {
              body: {
                ...common,
                head_sha: input.headSha,
                external_id: input.externalId,
                ...(outputFor(firstBatch) === undefined ? {} : { output: outputFor(firstBatch) }),
              },
            })
            const created = yield* decodeReply(CheckRunCreated, (yield* send(createReq, createPath, false)).body, createPath)
            id = created.id
          } else {
            id = existing.id
            const patchPath = `${repoPath(repo)}/check-runs/${id}`
            const patchReq = yield* build("PATCH", patchPath, token, {
              body: { ...common, ...(outputFor(firstBatch) === undefined ? {} : { output: outputFor(firstBatch) }) },
            })
            // Retried only when it carries no annotations: a repeated annotation PATCH would append twice.
            yield* send(patchReq, patchPath, firstBatch === undefined)
          }

          for (const batch of batches.slice(1)) {
            const batchPath = `${repoPath(repo)}/check-runs/${id}`
            const batchReq = yield* build("PATCH", batchPath, token, {
              body: { output: outputFor(batch) },
            })
            yield* send(batchReq, batchPath, false)
          }
          return { id }
        })

      const createCommitStatus = (repo: RepoRef, input: CommitStatusInput): Effect.Effect<void, GitHubError> =>
        Effect.gen(function*() {
          yield* checkRepo(repo)
          const token = yield* tokenFor(repo, { statuses: "write" })
          const path = `${repoPath(repo)}/statuses/${yield* segments(input.sha)}`
          const description = input.description === undefined ? undefined : input.description.slice(0, STATUS_DESCRIPTION_MAX)
          const req = yield* build("POST", path, token, {
            body: {
              state: input.state,
              context: input.context,
              ...(description === undefined || description === "" ? {} : { description }),
              ...(input.targetUrl === undefined || input.targetUrl === "" ? {} : { target_url: input.targetUrl }),
            },
          })
          // Not retried: commit statuses append; a repeated POST duplicates the history entry.
          yield* send(req, path, false)
        })

      const getTree = (repo: RepoRef, commit: string): Effect.Effect<TreeListing, GitHubError> =>
        Effect.gen(function*() {
          yield* checkRepo(repo)
          const token = yield* tokenFor(repo, { contents: "read" })
          const path = `${repoPath(repo)}/git/trees/${yield* segments(commit)}`
          const req = yield* build("GET", path, token, { query: { recursive: "1" } })
          const tree = yield* decodeReply(TreeReply, (yield* send(req, path, true)).body, path)
          return {
            commit,
            truncated: tree.truncated,
            entries: tree.tree.flatMap((e) => (e.type === "blob" || e.type === "tree" || e.type === "commit" ? [{ path: e.path, type: e.type, sha: e.sha }] : [])),
          }
        })

      const compareFiles = (repo: RepoRef, base: string, head: string): Effect.Effect<ChangedListing, GitHubError> =>
        Effect.gen(function*() {
          yield* checkRepo(repo)
          const token = yield* tokenFor(repo, { contents: "read" })
          const path = `${repoPath(repo)}/compare/${yield* segments(base)}...${yield* segments(head)}`
          const req = yield* build("GET", path, token, { query: { per_page: String(COMPARE_FILE_CAP) } })
          const compare = yield* decodeReply(CompareReply, (yield* send(req, path, true)).body, path)
          return {
            truncated: compare.files.length >= COMPARE_FILE_CAP,
            paths: compare.files.flatMap((f) => (f.previous_filename === undefined ? [f.filename] : [f.filename, f.previous_filename])),
          }
        })

      const contains = (repo: RepoRef, head: string, commit: string): Effect.Effect<boolean, GitHubError> =>
        Effect.gen(function*() {
          yield* checkRepo(repo)
          const token = yield* tokenFor(repo, { contents: "read" })
          const path = `${repoPath(repo)}/compare/${yield* segments(commit)}...${yield* segments(head)}`
          const reply = yield* decodeReply(CompareStatusReply, (yield* send(yield* build("GET", path, token, { query: { per_page: "1" } }), path, true)).body, path)
          // GitHub compares any two commits: only these two say that nothing in `commit` is missing from `head`.
          return reply.status === "ahead" || reply.status === "identical"
        }).pipe(Effect.catchIf((e): e is NotFound => e._tag === "NotFound", () => Effect.succeed(false)))

      const commitOf = (repo: RepoRef, ref: string): Effect.Effect<string, GitHubError> =>
        Effect.gen(function*() {
          yield* checkRepo(repo)
          const token = yield* tokenFor(repo, { contents: "read" })
          const path = `${repoPath(repo)}/commits/${yield* segments(ref)}`
          return (yield* decodeReply(ShaReply, (yield* send(yield* build("GET", path, token), path, true)).body, path)).sha
        })

      const pullRequestFiles = (repo: RepoRef, pullNumber: number): Effect.Effect<ChangedListing, GitHubError> =>
        Effect.gen(function*() {
          yield* checkRepo(repo)
          const token = yield* tokenFor(repo, { pull_requests: "read" })
          const paths: Array<string> = []
          for (let page = 1; page <= PR_FILES_MAX_PAGES; page++) {
            const path = `${repoPath(repo)}/pulls/${pullNumber}/files`
            const req = yield* build("GET", path, token, { query: { per_page: String(PR_FILES_PER_PAGE), page: String(page) } })
            const files = yield* decodeReply(PullFilesReply, (yield* send(req, path, true)).body, path)
            for (const f of files) {
              paths.push(f.filename)
              if (f.previous_filename !== undefined) paths.push(f.previous_filename)
            }
            if (files.length < PR_FILES_PER_PAGE) return { truncated: false, paths }
          }
          return { truncated: true, paths }
        })

      const getRef = (repo: RepoRef, ref: string) =>
        Effect.gen(function*() {
          yield* checkRepo(repo)
          const token = yield* tokenFor(repo, { contents: "read" })
          const short = ref.replace(/^refs\//, "")
          const path = `${repoPath(repo)}/git/ref/${yield* segments(short)}`
          const reply = yield* decodeReply(RefReply, (yield* send(yield* build("GET", path, token), path, true)).body, path)
          return { ref: reply.ref, sha: reply.object.sha, type: reply.object.type }
        })

      const getCommit = (repo: RepoRef, sha: string) =>
        Effect.gen(function*() {
          yield* checkRepo(repo)
          const token = yield* tokenFor(repo, { contents: "read" })
          const path = `${repoPath(repo)}/git/commits/${yield* segments(sha)}`
          const reply = yield* decodeReply(CommitReply, (yield* send(yield* build("GET", path, token), path, true)).body, path)
          return { sha: reply.sha, treeSha: reply.tree.sha, parents: reply.parents.map((p) => p.sha) }
        })

      const failedDeliveries = (cursor: string | undefined) =>
        Effect.gen(function*() {
          const jwt = yield* appJwt
          const path = "/app/hook/deliveries"
          const query: Record<string, string> = { status: "failure", per_page: "100" }
          if (cursor !== undefined) query.cursor = cursor
          const req = yield* build("GET", path, jwt, { query })
          const reply = yield* send(req, path, true)
          const items = yield* decodeReply(DeliveriesReply, reply.body, path)
          return {
            items: items.map((d) => ({
              id: d.id,
              guid: d.guid,
              event: d.event,
              action: d.action ?? undefined,
              redelivery: d.redelivery,
              deliveredAt: d.delivered_at,
            })),
            nextCursor: nextCursor(reply.link),
          }
        })

      const redeliver = (deliveryId: number) =>
        Effect.gen(function*() {
          const jwt = yield* appJwt
          const path = `/app/hook/deliveries/${deliveryId}/attempts`
          // Not retried: each attempt is a new delivery to our own webhook.
          yield* send(yield* build("POST", path, jwt), path, false)
        })

      const protection = (repo: RepoRef, branch: string) =>
        Effect.gen(function*() {
          yield* checkRepo(repo)
          const token = yield* tokenFor(repo, { contents: "read" })
          const branchPath = `${repoPath(repo)}/branches/${yield* segments(branch)}`
          const branchReply = yield* decodeReply(BranchReply, (yield* send(yield* build("GET", branchPath, token), branchPath, true)).body, branchPath)
          const rulesPath = `${repoPath(repo)}/rules/branches/${yield* segments(branch)}`
          const rules = yield* decodeReply(RulesReply, (yield* send(yield* build("GET", rulesPath, token, { query: { per_page: "100" } }), rulesPath, true)).body, rulesPath)
          const known = rules.some((r) => KNOWN_RULE_TYPES.has(r.type))
          const unknown = rules.filter((r) => !KNOWN_RULE_TYPES.has(r.type)).map((r) => r.type)
          const sources: Array<"branch" | "ruleset"> = []
          if (branchReply.protected) sources.push("branch")
          if (known) sources.push("ruleset")
          // Fail closed: unrecognised kinds with nothing known to decide by.
          if (sources.length === 0 && unknown.length > 0) return yield* new UnknownRuleKind({ kinds: [...new Set(unknown)] })
          return { protected: sources.length > 0, sources }
        })

      const getEnvironment = (repo: RepoRef, environment: string): Effect.Effect<Environment, GitHubError> =>
        Effect.gen(function*() {
          yield* checkRepo(repo)
          if (environment === "") return yield* new ScopeInvalid({ reason: "environment name is empty" })
          const token = yield* tokenFor(repo, { actions: "read" })
          const path = `${repoPath(repo)}/environments/${encodeURIComponent(environment)}`
          const reply = yield* decodeReply(EnvironmentReply, (yield* send(yield* build("GET", path, token), path, true)).body, path)
          const rulesPath = `${path}/deployment_protection_rules`
          const custom = yield* decodeReply(CustomRulesReply, (yield* send(yield* build("GET", rulesPath, token), rulesPath, true)).body, rulesPath)
          const customRules = custom.custom_deployment_protection_rules.filter((r) => r.enabled).map((r) => r.app.slug)
          let customBranchPolicies: ReadonlyArray<string> = []
          let customTagPolicies: ReadonlyArray<string> = []
          if (reply.deployment_branch_policy !== null && reply.deployment_branch_policy.custom_branch_policies) {
            const policiesPath = `${path}/deployment-branch-policies`
            const policies = yield* decodeReply(
              BranchPoliciesReply,
              (yield* send(yield* build("GET", policiesPath, token, { query: { per_page: "100" } }), policiesPath, true)).body,
              policiesPath,
            )
            customBranchPolicies = policies.branch_policies.filter((p) => p.type !== "tag").map((p) => p.name)
            customTagPolicies = policies.branch_policies.filter((p) => p.type === "tag").map((p) => p.name)
          }
          return decodeEnvironment(reply, customBranchPolicies, customTagPolicies, customRules)
        })

      const listEnvironmentVariables = (
        repo: RepoRef,
        environment: string,
        page = 1,
      ): Effect.Effect<{ readonly variables: ReadonlyArray<EnvironmentVariable>; readonly totalCount: number }, GitHubError> =>
        Effect.gen(function*() {
          yield* checkRepo(repo)
          if (environment === "") return yield* new ScopeInvalid({ reason: "environment name is empty" })
          const token = yield* tokenFor(repo, { environments: "read" })
          const path = `${repoPath(repo)}/environments/${encodeURIComponent(environment)}/variables`
          const reply = yield* decodeReply(
            EnvironmentVariablesReply,
            (yield* send(yield* build("GET", path, token, { query: { per_page: "100", page: String(page) } }), path, true)).body,
            path,
          )
          return {
            variables: reply.variables.map((v) => ({ name: v.name, value: v.value, createdAt: v.created_at, updatedAt: v.updated_at })),
            totalCount: reply.total_count,
          }
        })

      const listEnvironmentSecretNames = (
        repo: RepoRef,
        environment: string,
      ): Effect.Effect<{ readonly secrets: ReadonlyArray<EnvironmentSecretName>; readonly totalCount: number }, GitHubError> =>
        Effect.gen(function*() {
          yield* checkRepo(repo)
          if (environment === "") return yield* new ScopeInvalid({ reason: "environment name is empty" })
          const token = yield* tokenFor(repo, { environments: "read" })
          const path = `${repoPath(repo)}/environments/${encodeURIComponent(environment)}/secrets`
          const reply = yield* decodeReply(
            EnvironmentSecretsReply,
            (yield* send(yield* build("GET", path, token, { query: { per_page: "100" } }), path, true)).body,
            path,
          )
          return {
            secrets: reply.secrets.map((s) => ({ name: s.name, createdAt: s.created_at, updatedAt: s.updated_at })),
            totalCount: reply.total_count,
          }
        })

      const listRepositoryVariables = (
        repo: RepoRef,
      ): Effect.Effect<{ readonly variables: ReadonlyArray<EnvironmentVariable>; readonly totalCount: number }, GitHubError> =>
        Effect.gen(function*() {
          yield* checkRepo(repo)
          const token = yield* tokenFor(repo, { variables: "read" })
          const path = `${repoPath(repo)}/actions/variables`
          const reply = yield* decodeReply(
            RepositoryVariablesReply,
            (yield* send(yield* build("GET", path, token, { query: { per_page: "100" } }), path, true)).body,
            path,
          )
          return {
            variables: reply.variables.map((v) => ({ name: v.name, value: v.value, createdAt: v.created_at, updatedAt: v.updated_at })),
            totalCount: reply.total_count,
          }
        })

      const teamMembership = (
        repo: RepoRef,
        org: string,
        team: string,
        username: string,
      ): Effect.Effect<{ readonly member: boolean; readonly role?: string }, GitHubError> =>
        Effect.gen(function*() {
          yield* checkRepo(repo)
          if (org === "" || team === "" || username === "") {
            return yield* new ScopeInvalid({ reason: "org, team and username must not be empty" })
          }
          const token = yield* tokenFor(repo, { members: "read" })
          const path = `/orgs/${encodeURIComponent(org)}/teams/${encodeURIComponent(team)}/memberships/${encodeURIComponent(username)}`
          const reply = yield* send(yield* build("GET", path, token), path, true).pipe(
            Effect.catchIf(
              (e): e is NotFound => e._tag === "NotFound",
              () => Effect.succeed(undefined),
            ),
          )
          if (reply === undefined) return { member: false }
          const decoded = yield* decodeReply(TeamMembershipReply, reply.body, path)
          return { member: decoded.state === "active", role: decoded.role }
        })

      const collaboratorPermission = (
        repo: RepoRef,
        username: string,
      ): Effect.Effect<{ readonly permission: "admin" | "maintain" | "write" | "triage" | "read" }, GitHubError> =>
        Effect.gen(function*() {
          yield* checkRepo(repo)
          if (username === "") return yield* new ScopeInvalid({ reason: "username is empty" })
          const token = yield* tokenFor(repo, { metadata: "read" })
          const path = `${repoPath(repo)}/collaborators/${encodeURIComponent(username)}/permission`
          const reply = yield* decodeReply(CollaboratorPermissionReply, (yield* send(yield* build("GET", path, token), path, true)).body, path)
          return { permission: reply.permission }
        })

      const createDeployment = (
        repo: RepoRef,
        input: DeploymentInput,
      ): Effect.Effect<{ readonly id: number }, GitHubError | DeploymentConflict | DeploymentUnprocessable> =>
        Effect.gen(function*() {
          yield* checkRepo(repo)
          if (input.ref === "" || input.environment === "") {
            return yield* new ScopeInvalid({ reason: "deployment needs a ref and an environment" })
          }
          const token = yield* tokenFor(repo, { deployments: "write" })
          const path = `${repoPath(repo)}/deployments`
          const req = yield* build("POST", path, token, {
            body: {
              ref: input.ref,
              environment: input.environment,
              auto_merge: false,
              required_contexts: [...input.requiredContexts],
              payload: deploymentPayload(input.key),
              ...(input.description === undefined ? {} : { description: input.description }),
              ...(input.task === undefined ? {} : { task: input.task }),
              ...(input.transientEnvironment === undefined ? {} : { transient_environment: input.transientEnvironment }),
              ...(input.productionEnvironment === undefined ? {} : { production_environment: input.productionEnvironment }),
            },
          })
          // Not retried: each attempt would create another deployment.
          const response = yield* http.execute(req).pipe(Effect.mapError(() => new Transient({ message: "transport failure" })))
          const text = yield* response.text.pipe(Effect.mapError(() => new Transient({ message: "body read failed" })))
          const body = jsonOrMessage(text)
          if (response.status >= 200 && response.status < 300) {
            const created = yield* decodeReply(DeploymentCreated, body, path)
            return { id: created.id }
          }
          const message = messageOf(body)
          if (response.status === 409) return yield* new DeploymentConflict({ status: 409, message })
          if (response.status === 422) return yield* new DeploymentUnprocessable({ status: 422, message })
          const now = yield* Clock.currentTimeMillis
          return yield* Effect.fail(classify(path, response.status, {
            retryAfter: headerOf(response, "retry-after"),
            remaining: headerOf(response, "x-ratelimit-remaining"),
            reset: headerOf(response, "x-ratelimit-reset"),
          }, message, now))
        })

      const createDeploymentStatus = (
        repo: RepoRef,
        deploymentId: number,
        input: DeploymentStatusInput,
      ): Effect.Effect<void, GitHubError> =>
        Effect.gen(function*() {
          yield* checkRepo(repo)
          const token = yield* tokenFor(repo, { deployments: "write" })
          const path = `${repoPath(repo)}/deployments/${deploymentId}/statuses`
          const req = yield* build("POST", path, token, {
            body: {
              state: input.state,
              ...(input.description === undefined ? {} : { description: input.description }),
              ...(input.logUrl === undefined ? {} : { log_url: input.logUrl }),
              ...(input.environmentUrl === undefined ? {} : { environment_url: input.environmentUrl }),
              ...(input.autoInactive === undefined ? {} : { auto_inactive: input.autoInactive }),
            },
          })
          // Not retried: statuses append; a repeated status would duplicate the log line.
          yield* send(req, path, false)
        })

      const listDeployments = (
        repo: RepoRef,
        query: { readonly sha?: string; readonly environment?: string },
      ): Effect.Effect<ReadonlyArray<DeploymentSummary>, GitHubError> =>
        Effect.gen(function*() {
          yield* checkRepo(repo)
          const token = yield* tokenFor(repo, { deployments: "read" })
          const path = `${repoPath(repo)}/deployments`
          const params: Record<string, string> = { per_page: "100" }
          if (query.sha !== undefined) params.sha = query.sha
          if (query.environment !== undefined) params.environment = query.environment
          const reply = yield* decodeReply(DeploymentsReply, (yield* send(yield* build("GET", path, token, { query: params }), path, true)).body, path)
          return reply.map(toDeploymentSummary)
        })

      return GitHubClient.of({
        installationToken,
        ensureCheckRun,
        createCommitStatus,
        getTree,
        compareFiles,
        contains,
        commitOf,
        pullRequestFiles,
        getRef,
        getCommit,
        failedDeliveries,
        redeliver,
        protection,
        getEnvironment,
        listEnvironmentVariables,
        listEnvironmentSecretNames,
        listRepositoryVariables,
        teamMembership,
        collaboratorPermission,
        createDeployment,
        createDeploymentStatus,
        listDeployments,
      })
    }),
  )
