import * as Effect from "effect/Effect"
import type * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import { isOwnDeployment } from "./deployments.ts"
import { verifyWebhook, type WebhookSignatureInvalid, type WebhookSignatureMissing } from "./webhook.ts"

export class DeliveryInvalid extends Schema.TaggedError<DeliveryInvalid>()("DeliveryInvalid", { reason: Schema.String }) {}

// ---- Wire shapes: only the fields we use. Schema decoding rejects a payload missing any of them.

const Actor = Schema.Struct({ login: Schema.String, id: Schema.Number })
const RepoRef = Schema.Struct({ id: Schema.Number, full_name: Schema.String })
const Installation = Schema.Struct({ id: Schema.Number })
// Check payloads carry a PR's repos without `full_name`, so only the id is required here.
const BranchRepo = Schema.Struct({ id: Schema.Number, full_name: Schema.optionalKey(Schema.String) })
const BranchSide = Schema.Struct({ ref: Schema.String, sha: Schema.String, repo: Schema.NullOr(BranchRepo) })
const PullRequestRef = Schema.Struct({ number: Schema.Number, head: BranchSide, base: BranchSide })

const PullRequestPayload = Schema.Struct({
  action: Schema.String,
  pull_request: Schema.Struct({
    number: Schema.Number,
    title: Schema.String,
    draft: Schema.Boolean,
    labels: Schema.Array(Schema.Struct({ name: Schema.String })),
    head: BranchSide,
    base: BranchSide,
  }),
  repository: RepoRef,
  sender: Actor,
  installation: Schema.optionalKey(Installation),
  before: Schema.optionalKey(Schema.String),
})

const PushPayload = Schema.Struct({
  ref: Schema.String,
  before: Schema.String,
  after: Schema.String,
  deleted: Schema.Boolean,
  repository: RepoRef,
  sender: Actor,
  installation: Schema.optionalKey(Installation),
})

const CheckRunPayload = Schema.Struct({
  action: Schema.String,
  check_run: Schema.Struct({
    head_sha: Schema.String,
    name: Schema.String,
    external_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
    check_suite: Schema.Struct({ head_branch: Schema.NullOr(Schema.String) }),
    pull_requests: Schema.Array(PullRequestRef),
  }),
  requested_action: Schema.optionalKey(Schema.Struct({ identifier: Schema.String })),
  repository: RepoRef,
  sender: Actor,
  installation: Schema.optionalKey(Installation),
})

const CheckSuitePayload = Schema.Struct({
  action: Schema.String,
  check_suite: Schema.Struct({
    head_sha: Schema.String,
    head_branch: Schema.NullOr(Schema.String),
    pull_requests: Schema.Array(PullRequestRef),
  }),
  repository: RepoRef,
  sender: Actor,
  installation: Schema.optionalKey(Installation),
})

const InstallationPayload = Schema.Struct({
  action: Schema.String,
  installation: Schema.Struct({ id: Schema.Number, account: Schema.Struct({ login: Schema.String }) }),
  sender: Actor,
})

const MergeGroupPayload = Schema.Struct({
  action: Schema.String,
  merge_group: Schema.Struct({
    head_sha: Schema.String,
    head_ref: Schema.String,
    base_sha: Schema.String,
    base_ref: Schema.String,
  }),
  repository: RepoRef,
  sender: Actor,
  installation: Schema.optionalKey(Installation),
})

const DeploymentPayload = Schema.Struct({
  deployment: Schema.Struct({
    id: Schema.Number,
    sha: Schema.String,
    ref: Schema.String,
    environment: Schema.String,
    payload: Schema.optionalKey(Schema.Unknown),
  }),
  repository: RepoRef,
  sender: Actor,
  installation: Schema.optionalKey(Installation),
})

// ---- Normalized events

export interface PullRequestInfo {
  readonly number: number
  readonly title: string
  readonly draft: boolean
  readonly labels: ReadonlyArray<string>
  /** null when the head repository was deleted. Such a PR is always a fork. */
  readonly headRepo: { readonly id: number; readonly fullName: string | undefined } | null
  readonly baseRef: string
  readonly headRef: string
}

/** GitHub Merge Queue facts for a `merge_group` event. */
export interface MergeGroupInfo {
  readonly headSha: string
  readonly headRef: string
  readonly baseSha: string
  readonly baseRef: string
}

export type DeliveryKind = "pull_request" | "push" | "check_run" | "check_suite" | "installation" | "deployment" | "merge_group"

export interface DeliveryEvent {
  readonly _tag: "Event"
  readonly deliveryId: string
  readonly kind: DeliveryKind
  readonly action: string | undefined
  /** Undefined for installation events, which name no repository. */
  readonly repository: { readonly id: number; readonly fullName: string } | undefined
  readonly installationId: number | undefined
  readonly headSha: string | undefined
  readonly baseSha: string | undefined
  /** `refs/heads/x`, `refs/tags/x`, or `refs/pull/N/head` for anything tied to a pull request. */
  readonly ref: string | undefined
  readonly deleted: boolean
  readonly actor: { readonly login: string; readonly id: number }
  /** Set for `pull_request` events only. */
  readonly pullRequest: PullRequestInfo | undefined
  /** True when the code comes from another repository, or its head repository is gone. */
  readonly fork: boolean
  readonly deployment: { readonly id: number; readonly environment: string; readonly payload: unknown } | undefined
  /** Set for `check_run` `requested_action` events: which button was pressed. */
  readonly requestedAction: { readonly identifier: string } | undefined
  /** Set for `merge_group` events only: the merge queue entry's head/base. Never set for other kinds. */
  readonly mergeGroup?: MergeGroupInfo | undefined
  /** Set for `check_run` events: the id we gave the check. Any App may set one: it names, it proves nothing. */
  readonly externalId?: string
  /** The commit the code was at before this event. Set for `push`, and for `pull_request` `synchronize`. */
  readonly before?: string
}

export interface DeliveryIgnored {
  readonly _tag: "Ignored"
  readonly deliveryId: string
  readonly event: string
  readonly action: string | undefined
}

export type Delivery = DeliveryEvent | DeliveryIgnored

const PR_ACTIONS: ReadonlyArray<string> = ["opened", "synchronize", "reopened", "ready_for_review", "converted_to_draft", "closed", "edited", "labeled", "unlabeled"]
const CHECK_RUN_ACTIONS: ReadonlyArray<string> = ["rerequested", "requested_action"]
const CHECK_SUITE_ACTIONS: ReadonlyArray<string> = ["requested", "rerequested"]
const MERGE_GROUP_ACTIONS: ReadonlyArray<string> = ["checks_requested", "destroyed"]

/** A PR's code is a fork unless its head repository is the base repository. Unknown on either side counts as fork. */
const isForkPr = (pr: { readonly head: { readonly repo: { readonly id: number } | null }; readonly base: { readonly repo: { readonly id: number } | null } }): boolean => {
  const head = pr.head.repo
  const base = pr.base.repo
  if (head === null || base === null) return true
  return head.id !== base.id
}

const base = (repo: { readonly id: number; readonly full_name: string }) => ({ id: repo.id, fullName: repo.full_name })

const normalizePullRequest = (p: typeof PullRequestPayload.Type): DeliveryEvent => {
  const pr = p.pull_request
  return {
    _tag: "Event",
    deliveryId: "",
    kind: "pull_request",
    action: p.action,
    repository: base(p.repository),
    installationId: p.installation?.id,
    headSha: pr.head.sha,
    baseSha: pr.base.sha,
    ref: `refs/pull/${pr.number}/head`,
    deleted: false,
    actor: { login: p.sender.login, id: p.sender.id },
    pullRequest: {
      number: pr.number,
      title: pr.title,
      draft: pr.draft,
      labels: pr.labels.map((l) => l.name),
      headRepo: pr.head.repo === null ? null : { id: pr.head.repo.id, fullName: pr.head.repo.full_name },
      baseRef: pr.base.ref,
      headRef: `refs/heads/${pr.head.ref}`,
    },
    fork: isForkPr(pr),
    deployment: undefined,
    requestedAction: undefined,
    ...(p.action === "synchronize" && p.before !== undefined ? { before: p.before } : {}),
  }
}

const pullRequestsFork = (prs: ReadonlyArray<typeof PullRequestRef.Type>): boolean => prs.some((pr) => isForkPr(pr))


/**
 * Decodes one verified delivery. Events outside the list, and actions we do not use, become `Ignored` with their
 * name. Call `verifyWebhook` first: this function does not check the signature.
 */
export const decodeDelivery = (headers: Headers, body: Uint8Array): Effect.Effect<Delivery, DeliveryInvalid | Schema.SchemaError> =>
  Effect.gen(function*() {
    const deliveryId = headers.get("x-github-delivery")
    const event = headers.get("x-github-event")
    if (deliveryId === null || deliveryId === "") return yield* new DeliveryInvalid({ reason: "missing X-GitHub-Delivery" })
    if (event === null || event === "") return yield* new DeliveryInvalid({ reason: "missing X-GitHub-Event" })

    const json = yield* Effect.try({
      try: () => JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(body)) as unknown,
      catch: () => new DeliveryInvalid({ reason: "body is not UTF-8 JSON" }),
    })
    const ignored = (action: string | undefined): DeliveryIgnored => ({ _tag: "Ignored", deliveryId, event, action })
    const withId = (e: DeliveryEvent): DeliveryEvent => ({ ...e, deliveryId })
    const actionOf = (json: unknown): string | undefined =>
      typeof json === "object" && json !== null && "action" in json && typeof json.action === "string" ? json.action : undefined

    switch (event) {
      case "pull_request": {
        const action = actionOf(json)
        if (action === undefined || !PR_ACTIONS.includes(action)) return ignored(action)
        const p = yield* Schema.decodeUnknownEffect(PullRequestPayload)(json)
        return withId(normalizePullRequest(p))
      }
      case "push": {
        const p = yield* Schema.decodeUnknownEffect(PushPayload)(json)
        const ref = p.ref
        return withId({
          _tag: "Event",
          deliveryId,
          kind: "push",
          action: undefined,
          repository: base(p.repository),
          installationId: p.installation?.id,
          headSha: p.deleted ? undefined : p.after,
          baseSha: p.before,
          before: p.before,
          ref,
          deleted: p.deleted,
          actor: { login: p.sender.login, id: p.sender.id },
          pullRequest: undefined,
          fork: false,
          requestedAction: undefined,
          deployment: undefined,
        })
      }
      case "check_run": {
        const action = actionOf(json)
        if (action === undefined || !CHECK_RUN_ACTIONS.includes(action)) return ignored(action)
        const p = yield* Schema.decodeUnknownEffect(CheckRunPayload)(json)
        const cr = p.check_run
        if (action === "requested_action" && p.requested_action === undefined) {
          return yield* new DeliveryInvalid({ reason: "requested_action without requested_action" })
        }
        const pr = cr.pull_requests[0]
        return withId({
          _tag: "Event",
          deliveryId,
          kind: "check_run",
          action,
          repository: base(p.repository),
          installationId: p.installation?.id,
          headSha: cr.head_sha,
          baseSha: pr?.base.sha,
          ref: pr !== undefined ? `refs/pull/${pr.number}/head` : cr.check_suite.head_branch === null ? undefined : `refs/heads/${cr.check_suite.head_branch}`,
          deleted: false,
          actor: { login: p.sender.login, id: p.sender.id },
          pullRequest: undefined,
          fork: pullRequestsFork(cr.pull_requests),
          requestedAction: p.requested_action === undefined ? undefined : { identifier: p.requested_action.identifier },
          ...(typeof cr.external_id === "string" ? { externalId: cr.external_id } : {}),
          deployment: undefined,
        })
      }
      case "check_suite": {
        const action = actionOf(json)
        if (action === undefined || !CHECK_SUITE_ACTIONS.includes(action)) return ignored(action)
        const p = yield* Schema.decodeUnknownEffect(CheckSuitePayload)(json)
        const cs = p.check_suite
        const pr = cs.pull_requests[0]
        return withId({
          _tag: "Event",
          deliveryId,
          kind: "check_suite",
          action,
          repository: base(p.repository),
          installationId: p.installation?.id,
          headSha: cs.head_sha,
          baseSha: pr?.base.sha,
          ref: pr !== undefined ? `refs/pull/${pr.number}/head` : cs.head_branch === null ? undefined : `refs/heads/${cs.head_branch}`,
          deleted: false,
          actor: { login: p.sender.login, id: p.sender.id },
          pullRequest: undefined,
          fork: pullRequestsFork(cs.pull_requests),
          requestedAction: undefined,
          deployment: undefined,
        })
      }
      case "merge_group": {
        const action = actionOf(json)
        if (action === undefined || !MERGE_GROUP_ACTIONS.includes(action)) return ignored(action)
        const p = yield* Schema.decodeUnknownEffect(MergeGroupPayload)(json)
        const mg = p.merge_group
        return withId({
          _tag: "Event",
          deliveryId,
          kind: "merge_group",
          action: p.action,
          repository: base(p.repository),
          installationId: p.installation?.id,
          headSha: mg.head_sha,
          baseSha: mg.base_sha,
          ref: mg.head_ref,
          deleted: p.action === "destroyed",
          actor: { login: p.sender.login, id: p.sender.id },
          pullRequest: undefined,
          fork: false,
          deployment: undefined,
          requestedAction: undefined,
          mergeGroup: { headSha: mg.head_sha, headRef: mg.head_ref, baseSha: mg.base_sha, baseRef: mg.base_ref },
        })
      }
      case "installation": {
        const p = yield* Schema.decodeUnknownEffect(InstallationPayload)(json)
        return withId({
          _tag: "Event",
          deliveryId,
          kind: "installation",
          action: p.action,
          repository: undefined,
          installationId: p.installation.id,
          headSha: undefined,
          baseSha: undefined,
          ref: undefined,
          deleted: false,
          actor: { login: p.sender.login, id: p.sender.id },
          pullRequest: undefined,
          fork: false,
          requestedAction: undefined,
          deployment: undefined,
        })
      }
      case "deployment": {
        const p = yield* Schema.decodeUnknownEffect(DeploymentPayload)(json)
        const d = p.deployment
        return withId({
          _tag: "Event",
          deliveryId,
          kind: "deployment",
          action: undefined,
          repository: base(p.repository),
          installationId: p.installation?.id,
          headSha: d.sha,
          baseSha: undefined,
          ref: d.ref.startsWith("refs/") ? d.ref : `refs/heads/${d.ref}`,
          deleted: false,
          actor: { login: p.sender.login, id: p.sender.id },
          pullRequest: undefined,
          fork: false,
          deployment: { id: d.id, environment: d.environment, payload: d.payload },
          requestedAction: undefined,
        })
      }
      default:
        return ignored(actionOf(json))
    }
  })

/** A deployment webhook worth acting on: environment, sha, ref, id, our-or-theirs payload, and who created it. */
export interface DeploymentTarget {
  readonly id: number
  readonly environment: string
  readonly sha: string | undefined
  readonly ref: string | undefined
  readonly payload: unknown
  readonly creator: { readonly login: string; readonly id: number }
}

/**
 * The deployment this event carries, or `undefined` when it is not a
 * deployment event or it is one of ours (recognised by the `cfci` payload).
 * Our own deployments' echoes are never triggers: `Trigger.deployment` fires
 * only for deployments someone else made.
 */
export const deploymentTarget = (event: DeliveryEvent): DeploymentTarget | undefined => {
  if (event.kind !== "deployment" || event.deployment === undefined) return undefined
  if (isOwnDeployment(event.deployment.payload)) return undefined
  return {
    id: event.deployment.id,
    environment: event.deployment.environment,
    sha: event.headSha,
    ref: event.ref,
    payload: event.deployment.payload,
    creator: { ...event.actor },
  }
}

/** Where the DEFINITION came from. Not who pressed the button. */
export type Provenance = "protected" | "member" | "fork"

/**
 * `fork` when the code is from another repository (or its head repository is gone). `protected` only when a
 * branch-bound event (push, check on a branch, deployment) names a protected branch. Pull request events are
 * never `protected`: the PR head is a commit someone proposed, not the head of a protected branch.
 */
export const provenanceOf = (event: DeliveryEvent, protectedBranches: ReadonlyArray<string>): Provenance => {
  if (event.fork) return "fork"
  if (event.ref !== undefined && event.ref.startsWith("refs/heads/") && !event.deleted) {
    const branch = event.ref.slice("refs/heads/".length)
    if (protectedBranches.includes(branch)) return "protected"
  }
  return "member"
}

/**
 * Verifies the signature, then decodes. The body is parsed only after the signature passes.
 */
export const acceptDelivery = (
  secret: Redacted.Redacted<string>,
  headers: Headers,
  body: Uint8Array,
): Effect.Effect<Delivery, DeliveryInvalid | Schema.SchemaError | WebhookSignatureMissing | WebhookSignatureInvalid> =>
  verifyWebhook(secret, headers, body).pipe(Effect.andThen(decodeDelivery(headers, body)))
