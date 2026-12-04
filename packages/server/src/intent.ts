import { canonicalJson } from "@cf-ci/plan"
import type { DeliveryEvent } from "@cf-ci/github"
import type { FileFacts } from "./facts.ts"
import { sha256 } from "./util.ts"

/** One pull request as the control plane last saw it. Every pull_request event rewrites its row. */
export interface PullRequestRow {
  readonly number: number
  /** refs/heads/x: the branch the push is compared against. */
  readonly headRef: string
  readonly headSha: string
  /** No refs/heads/ prefix: "main". */
  readonly baseRef: string
  readonly baseSha: string
  readonly title: string
  readonly draft: boolean
  readonly labels: ReadonlyArray<string>
  readonly fork: boolean
  readonly open: boolean
}

/** The stored row for a pull_request delivery. Undefined when the delivery is not a pull_request event. */
export const pullRequestRow = (event: DeliveryEvent): PullRequestRow | undefined => {
  const pr = event.pullRequest
  if (event.kind !== "pull_request" || pr === undefined) return undefined
  return {
    number: pr.number,
    headRef: pr.headRef,
    headSha: event.headSha ?? "",
    baseRef: pr.baseRef.replace(/^refs\/heads\//, ""),
    baseSha: event.baseSha ?? "",
    title: pr.title,
    draft: pr.draft,
    labels: [...pr.labels],
    fork: event.fork,
    open: event.action !== "closed",
  }
}

export type StandInReason =
  | "deleted" | "not-a-branch" | "protected" | "no-open-pr"
  | "many-open-prs" | "fork" | "not-next-commit" | "definition-is-base"

export type StandIn =
  | { readonly _tag: "Yes"; readonly row: PullRequestRow }
  | { readonly _tag: "No"; readonly reason: StandInReason }

/**
 * Whether a push may start its pull request's run early. `rows` are the open
 * rows on the push's ref. The protected-branch match is `provenanceOf`'s
 * (delivery.ts): refs/heads/ plus list membership, never on a deletion.
 */
export const standIn = (
  push: DeliveryEvent,
  rows: ReadonlyArray<PullRequestRow>,
  o: { readonly protectedBranches: ReadonlyArray<string>; readonly memberDefinition: "head" | "base" },
): StandIn => {
  if (push.deleted) return { _tag: "No", reason: "deleted" }
  const branch = push.ref !== undefined && push.ref.startsWith("refs/heads/") ? push.ref.slice("refs/heads/".length) : undefined
  if (branch === undefined) return { _tag: "No", reason: "not-a-branch" }
  if (o.protectedBranches.includes(branch)) return { _tag: "No", reason: "protected" }
  const open = rows.filter((r) => r.open && r.headRef === push.ref)
  if (open.length === 0) return { _tag: "No", reason: "no-open-pr" }
  if (open.length > 1) return { _tag: "No", reason: "many-open-prs" }
  const [row] = open
  if (row === undefined) return { _tag: "No", reason: "no-open-pr" }
  if (row.fork) return { _tag: "No", reason: "fork" }
  if (row.headSha !== push.before) return { _tag: "No", reason: "not-next-commit" }
  if (o.memberDefinition === "base") return { _tag: "No", reason: "definition-is-base" }
  return { _tag: "Yes", row }
}

/**
 * The pull_request synchronize delivery GitHub will send for this push,
 * built from the push and the stored row. Every field matches what
 * decodeDelivery gives a real synchronize (delivery.ts): same kind, action,
 * ref shape, fork rule and actor; only the pull-request facts can be stale.
 */
export const synthesize = (push: DeliveryEvent, row: PullRequestRow): DeliveryEvent => ({
  _tag: "Event",
  deliveryId: push.deliveryId,
  kind: "pull_request",
  action: "synchronize",
  repository: push.repository,
  installationId: push.installationId,
  headSha: push.headSha,
  baseSha: row.baseSha,
  ref: `refs/pull/${row.number}/head`,
  deleted: false,
  actor: { ...push.actor },
  pullRequest: {
    number: row.number,
    title: row.title,
    draft: row.draft,
    labels: [...row.labels],
    headRepo: row.fork || push.repository === undefined
      ? null
      : { id: push.repository.id, fullName: push.repository.fullName },
    headRef: row.headRef,
    baseRef: row.baseRef,
  },
  fork: row.fork,
  deployment: undefined,
  requestedAction: undefined,
  ...(push.before === undefined ? {} : { before: push.before }),
})

export type PullRequestFact = "title" | "draft" | "labels" | "baseRef" | "baseSha" | "files" | "number" | "actor"

const ALL_FACTS: ReadonlyArray<PullRequestFact> = ["actor", "baseRef", "baseSha", "draft", "files", "labels", "number", "title"]

const isFact = (key: string): key is PullRequestFact => (ALL_FACTS as ReadonlyArray<string>).includes(key)

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** Which fact one Event field reads. kind, sha and ref ride along on both paths, so they read nothing. */
const eventFacts = (field: unknown, found: Set<PullRequestFact>, all: () => void): void => {
  if (typeof field !== "string") {
    all()
    return
  }
  if (field === "kind" || field === "sha" || field === "ref") return
  if (field === "actor" || field.startsWith("actor.")) {
    found.add("actor")
    return
  }
  if (field === "baseSha") {
    found.add("baseSha")
    return
  }
  if (field === "pullRequest") {
    found.add("title")
    found.add("draft")
    found.add("labels")
    found.add("number")
    return
  }
  if (field.startsWith("pullRequest.")) {
    const key = field.slice("pullRequest.".length).split(".")[0]
    if (key === "title" || key === "draft" || key === "labels" || key === "number") {
      found.add(key)
      return
    }
    all()
    return
  }
  all()
}

/**
 * Which pull-request facts a pipeline can observe. Walks the pipeline as
 * plain JSON, so a field added later is visited, not skipped, except the
 * top-level `on` array: whether a pipeline is triggered is decided again
 * when the event arrives. A Program step's bundle code sees only its
 * evaluated `input` plus a fixed context (repository, sha, attempt,
 * deployment id; runner/src/job.ts:57-94, runner/src/steps.ts:161-168,
 * runner/src/program.ts:54-82), never the whole event, so its input
 * expressions are the whole story and nothing more is needed here.
 */
export const factsUsed = (pipeline: unknown): ReadonlyArray<PullRequestFact> => {
  const found = new Set<PullRequestFact>()
  let all = false
  const markAll = (): void => {
    all = true
  }
  const visit = (node: unknown): void => {
    if (all) return
    if (Array.isArray(node)) {
      for (const item of node) visit(item)
      return
    }
    if (!isRecord(node)) return
    if (node._tag === "Event") {
      eventFacts(node.field, found, markAll)
      return
    }
    if (node._tag === "Get") {
      const of = node.of
      if (isRecord(of) && of._tag === "Event" && of.field === "pullRequest") {
        if (typeof node.key === "string" && isFact(node.key)) found.add(node.key)
        else all = true
        return
      }
      if (of === undefined) {
        all = true
        return
      }
      visit(of)
      return
    }
    if (node._tag === "FilesChanged") {
      found.add("files")
      return
    }
    if (node._tag === "FilesHash") return // the commit's tree alone: identical on both paths
    if (node._tag === "Op") {
      if (Array.isArray(node.args)) {
        for (const arg of node.args) visit(arg)
      } else {
        all = true
      }
      return
    }
    for (const value of Object.values(node)) visit(value)
  }
  if (isRecord(pipeline)) {
    for (const [key, value] of Object.entries(pipeline)) {
      if (key === "on") continue
      visit(value)
    }
  } else {
    visit(pipeline)
  }
  return all ? [...ALL_FACTS] : [...found].sort()
}

/**
 * The canonical JSON of only the facts the pipeline reads: the push path
 * (from the stored row, via synthesize) and the event path (from the
 * delivery) agree exactly when the facts agree. Files hold the answers the
 * pipeline gets (its `changed` map), never the raw list; a missing oracle
 * reads as "unknown".
 */
export const factsDigestInput = (pipeline: unknown, event: DeliveryEvent, facts: FileFacts | undefined): string => {
  const used = new Set(factsUsed(pipeline))
  const pr = event.pullRequest
  const out: Record<string, unknown> = {}
  if (pr !== undefined) {
    if (used.has("title")) out.title = pr.title
    if (used.has("draft")) out.draft = pr.draft
    if (used.has("labels")) out.labels = [...pr.labels].sort()
    if (used.has("baseRef")) out.baseRef = pr.baseRef
    if (used.has("number")) out.number = pr.number
  }
  if (used.has("actor")) out.actor = event.actor.login
  if (used.has("baseSha") && event.baseSha !== undefined) out.baseSha = event.baseSha
  if (used.has("files")) out.files = facts === undefined ? "unknown" : facts.changed
  return canonicalJson(out)
}

/**
 * What separates runs that must never be shared. A push and an opened share
 * lineage; a synchronize carries its parent commit, so a force-push back to
 * an old commit names a new run instead of adopting the cancelled one, while
 * a redelivery still names the same run. A reopen, a ready_for_review or
 * anything else starts fresh under its own delivery id, so a person's cancel
 * stands against the synchronize that follows. Anything else shares nothing.
 */
export const lineageOf = (event: DeliveryEvent): string => {
  if (event.kind === "push") return ""
  if (event.kind === "pull_request" && event.action === "opened") return ""
  if (event.kind === "pull_request" && event.action === "synchronize") return `s:${event.before ?? ""}`
  return event.deliveryId
}

export interface RunKeyInput {
  readonly kind: string
  readonly pullRequest: number | null
  readonly sha: string
  readonly pipeline: string
  readonly facts: string
  readonly lineage: string
}

/** The canonical string to hash: a JSON array, never a join, so no two different tuples collide. */
export const runKey = (o: RunKeyInput): string =>
  JSON.stringify([o.kind, o.pullRequest, o.sha, o.pipeline, o.facts, o.lineage])

/**
 * Whether a pipeline may start before its pull_request event arrives. Every
 * fact it reads must already be settled: the file answers, which the push's
 * own compare computed, and the pull request number, which names the run.
 * Anything reading title, draft, labels, actor, baseRef, baseSha or unknown
 * fields waits for the event.
 */
export const earlyAllowed = (pipeline: unknown): boolean =>
  factsUsed(pipeline).every((fact) => fact === "files" || fact === "number")

/** The run key both the early start and the event use for one pull_request
 *  pipeline run, so the event's enqueue adopts the early run by id. */
export const pullRequestRunKey = (event: DeliveryEvent, pipeline: string, facts: string): string =>
  runKey({ kind: event.kind, pullRequest: event.pullRequest?.number ?? null, sha: event.headSha ?? "", pipeline, facts, lineage: lineageOf(event) })

/** The run id both paths use for a pull_request pipeline run: the key above
 *  hashed with the repository. Push, schedule, webhook, manual, chain,
 *  deployment and rerun ids stay as they are. */
export const pullRequestRunId = async (repository: string, key: string): Promise<string> =>
  (await sha256(`${repository}\n${key}`)).slice(0, 20)

/**
 * Which early runs the event keeps. `early` maps each pipeline the early
 * path started to its key; `event` maps each pipeline the event triggers
 * to its key. Same key adopts the early run, a changed key replaces it,
 * an untriggered pipeline drops its early run, and a new pipeline starts.
 */
export const confirm = (
  early: Readonly<Record<string, string>>,
  event: Readonly<Record<string, string>>,
): { readonly adopt: ReadonlyArray<string>; readonly replace: ReadonlyArray<string>; readonly drop: ReadonlyArray<string>; readonly start: ReadonlyArray<string> } => {
  const adopt: Array<string> = []
  const replace: Array<string> = []
  const drop: Array<string> = []
  const start: Array<string> = []
  for (const [pipeline, key] of Object.entries(early)) {
    if (!Object.hasOwn(event, pipeline)) drop.push(pipeline)
    else if (event[pipeline] === key) adopt.push(pipeline)
    else replace.push(pipeline)
  }
  for (const pipeline of Object.keys(event)) {
    if (!Object.hasOwn(early, pipeline)) start.push(pipeline)
  }
  adopt.sort()
  replace.sort()
  drop.sort()
  start.sort()
  return { adopt, replace, drop, start }
}

/**
 * What a pull_request synchronize said about the shadow map: which pipelines
 * it kept, replaced, dropped or started, plus, for every replaced pipeline,
 * each fact whose value differed, with both values (early first). Stored as
 * JSON in `early.confirmed`; `{ none: true }` when no early row existed.
 */
export interface EarlyConfirmation {
  readonly adopt: ReadonlyArray<string>
  readonly replace: ReadonlyArray<string>
  readonly drop: ReadonlyArray<string>
  readonly start: ReadonlyArray<string>
  readonly facts: Readonly<Record<string, Readonly<Record<string, readonly [unknown, unknown]>>>>
}
