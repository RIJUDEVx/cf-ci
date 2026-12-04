import * as Schema from "effect/Schema"

/**
 * Operator JSON API: wire shapes only. The control plane serves these, the console and the CLI read them.
 * Timestamps are epoch milliseconds. Optional keys are absent, never null.
 */

export const RunStatus = Schema.Literals(["queued", "running", "waiting", "success", "failure", "cancelled", "rejected"])
export type RunStatus = typeof RunStatus.Type

export const RunSummary = Schema.Struct({
  id: Schema.String,
  repository: Schema.String,
  pipeline: Schema.String,
  event: Schema.String,
  sha: Schema.String,
  ref: Schema.String,
  title: Schema.String,
  actor: Schema.String,
  status: RunStatus,
  createdAt: Schema.Int,
  startedAt: Schema.optionalKey(Schema.Int),
  finishedAt: Schema.optionalKey(Schema.Int),
  deliveredAt: Schema.optionalKey(Schema.Number),
  publishedAt: Schema.optionalKey(Schema.Number),
  costUsd: Schema.optionalKey(Schema.Number),
})
export type RunSummary = typeof RunSummary.Type

export const Problem = Schema.Struct({ file: Schema.String, line: Schema.Int, message: Schema.String })
export type Problem = typeof Problem.Type

export const JobStatus = Schema.Literals([
  "blocked", "approval", "lock", "lookup", "starting", "running", "unknown",
  "success", "failure", "cancelled", "skipped",
])
export type JobStatus = typeof JobStatus.Type

/** Not named in the API brief; chosen here. Change both sides together if the server needs others. */
export const StepStatus = Schema.Literals(["queued", "running", "success", "failure", "cancelled", "skipped"])
export type StepStatus = typeof StepStatus.Type

export const StepView = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  status: StepStatus,
  startedAt: Schema.optionalKey(Schema.Int),
  finishedAt: Schema.optionalKey(Schema.Int),
  exitCode: Schema.optionalKey(Schema.Int),
  message: Schema.optionalKey(Schema.String),
  cpuMs: Schema.optionalKey(Schema.Number),
  userMs: Schema.optionalKey(Schema.Number),
  systemMs: Schema.optionalKey(Schema.Number),
  peakMemoryBytes: Schema.optionalKey(Schema.Int),
})
export type StepView = typeof StepView.Type

export const SizeAdvice = Schema.Struct({
  current: Schema.String,
  recommended: Schema.String,
  reason: Schema.String,
  p95CpuPct: Schema.Number,
  p95MemPct: Schema.Number,
})
export type SizeAdvice = typeof SizeAdvice.Type

export const JobTimeline = Schema.Struct({
  deliveredAt: Schema.optionalKey(Schema.Number),
  queuedAt: Schema.optionalKey(Schema.Number),
  startedAt: Schema.optionalKey(Schema.Number),
  claimedAt: Schema.optionalKey(Schema.Number),
  bootMs: Schema.optionalKey(Schema.Number),
  finishedAt: Schema.optionalKey(Schema.Number),
  publishedAt: Schema.optionalKey(Schema.Number),
})
export type JobTimeline = typeof JobTimeline.Type

export const JobView = Schema.Struct({
  job: Schema.String,
  name: Schema.String,
  key: Schema.String,
  status: JobStatus,
  reason: Schema.optionalKey(Schema.String),
  reusedFrom: Schema.optionalKey(Schema.String),
  needs: Schema.Array(Schema.String),
  attempt: Schema.optionalKey(Schema.String),
  attemptNumber: Schema.optionalKey(Schema.Int),
  queuedAt: Schema.optionalKey(Schema.Number),
  startedAt: Schema.optionalKey(Schema.Int),
  finishedAt: Schema.optionalKey(Schema.Int),
  overheadMs: Schema.optionalKey(Schema.Int),
  cpuMs: Schema.optionalKey(Schema.Number),
  userMs: Schema.optionalKey(Schema.Number),
  systemMs: Schema.optionalKey(Schema.Number),
  peakMemoryBytes: Schema.optionalKey(Schema.Number),
  costUsd: Schema.optionalKey(Schema.Number),
  sizeAdvice: Schema.optionalKey(SizeAdvice),
  timeline: Schema.optionalKey(JobTimeline),
  heldUntil: Schema.optionalKey(Schema.Number),
  previewPort: Schema.optionalKey(Schema.Int),
  steps: Schema.Array(StepView),
  source: Schema.Struct({ file: Schema.String, line: Schema.Int }),
})
export type JobView = typeof JobView.Type

export const RunDetail = Schema.Struct({
  run: RunSummary,
  problems: Schema.Array(Problem),
  jobs: Schema.Array(JobView),
})
export type RunDetail = typeof RunDetail.Type

export const LogEvent = Schema.Struct({
  seq: Schema.Int,
  step: Schema.String,
  fd: Schema.Literals(["stdout", "stderr", "note"]),
  text: Schema.String,
  at: Schema.Int,
})
export type LogEvent = typeof LogEvent.Type

/** `next` is the cursor for the following request: the seq of the first event not returned yet. */
export const EventsPage = Schema.Struct({
  events: Schema.Array(LogEvent),
  next: Schema.Int,
  done: Schema.Boolean,
})
export type EventsPage = typeof EventsPage.Type

export const CacheBaseStatus = Schema.Literals(["building", "priming", "ready", "failed", "expired"])
export type CacheBaseStatus = typeof CacheBaseStatus.Type

export const CacheBase = Schema.Struct({
  name: Schema.String,
  key: Schema.String,
  scope: Schema.String,
  status: CacheBaseStatus,
  sizeBytes: Schema.optionalKey(Schema.Int),
  createdAt: Schema.Int,
  lastUsedAt: Schema.optionalKey(Schema.Int),
  buildMs: Schema.optionalKey(Schema.Int),
  primeMs: Schema.optionalKey(Schema.Int),
})
export type CacheBase = typeof CacheBase.Type

export const CacheStats = Schema.Struct({
  jobs: Schema.Int,
  baseHits: Schema.Int,
  baseStale: Schema.Int,
  baseMisses: Schema.Int,
  reused: Schema.Int,
  medianOverheadMs: Schema.Number,
})
export type CacheStats = typeof CacheStats.Type

export const CacheReport = Schema.Struct({ bases: Schema.Array(CacheBase), stats: CacheStats })
export type CacheReport = typeof CacheReport.Type

// ─── Requests and replies ────────────────────────────────────────────────────

export const RunsPage = Schema.Struct({ runs: Schema.Array(RunSummary) })
export type RunsPage = typeof RunsPage.Type

export const ListRunsQuery = Schema.Struct({
  repository: Schema.optionalKey(Schema.String),
  before: Schema.optionalKey(Schema.String), // opaque cursor, the id of the last run on the previous page
  limit: Schema.optionalKey(Schema.Int),
})
export type ListRunsQuery = typeof ListRunsQuery.Type

export const EventsQuery = Schema.Struct({ from: Schema.Int, wait: Schema.Int }) // wait: seconds, 0..25
export type EventsQuery = typeof EventsQuery.Type

export const CachesQuery = Schema.Struct({ repository: Schema.optionalKey(Schema.String) })
export type CachesQuery = typeof CachesQuery.Type

export const CancelBody = Schema.Struct({
  job: Schema.optionalKey(Schema.String),
  key: Schema.optionalKey(Schema.String),
})
export type CancelBody = typeof CancelBody.Type

export const RerunBody = Schema.Struct({ only: Schema.Literals(["failed", "all"]) })
export type RerunBody = typeof RerunBody.Type

export const ApproveBody = Schema.Struct({ job: Schema.String, key: Schema.String })
export type ApproveBody = typeof ApproveBody.Type

export const ResolveBody = Schema.Struct({
  job: Schema.String,
  key: Schema.String,
  as: Schema.Literals(["success", "failure"]),
})
export type ResolveBody = typeof ResolveBody.Type

export const DispatchBody = Schema.Struct({
  repository: Schema.String,
  pipeline: Schema.String,
  ref: Schema.optionalKey(Schema.String),
  inputs: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
  key: Schema.optionalKey(Schema.String),
})
export type DispatchBody = typeof DispatchBody.Type

export const DispatchStatus = Schema.Struct({
  state: Schema.Literals(["pending", "started", "refused"]),
  id: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
})
export type DispatchStatus = typeof DispatchStatus.Type

export const ScheduleEntry = Schema.Struct({
  repository: Schema.String,
  pipeline: Schema.String,
  cron: Schema.String,
  timeZone: Schema.String,
  next: Schema.Int,
})
export type ScheduleEntry = typeof ScheduleEntry.Type

export const SchedulesPage = Schema.Struct({ schedules: Schema.Array(ScheduleEntry) })
export type SchedulesPage = typeof SchedulesPage.Type

export const HookSecretReply = Schema.Struct({ secret: Schema.String })
export type HookSecretReply = typeof HookSecretReply.Type

export const ArtifactEntry = Schema.Struct({
  job: Schema.String,
  key: Schema.String,
  attempt: Schema.String,
  name: Schema.String,
  bytes: Schema.Int,
  sha256: Schema.String,
})
export type ArtifactEntry = typeof ArtifactEntry.Type

export const ArtifactsPage = Schema.Struct({ artifacts: Schema.Array(ArtifactEntry) })
export type ArtifactsPage = typeof ArtifactsPage.Type

export const ArtifactsQuery = Schema.Struct({ attempt: Schema.String, name: Schema.String })
export type ArtifactsQuery = typeof ArtifactsQuery.Type

export const IdReply = Schema.Struct({ id: Schema.String })
export type IdReply = typeof IdReply.Type

export const SecretEntry = Schema.Struct({
  name: Schema.String,
  version: Schema.optionalKey(Schema.Int),
  createdAt: Schema.optionalKey(Schema.String),
  updatedAt: Schema.optionalKey(Schema.String),
})
export type SecretEntry = typeof SecretEntry.Type

export const SecretsPage = Schema.Struct({ secrets: Schema.Array(SecretEntry) })
export type SecretsPage = typeof SecretsPage.Type

export const SecretKeyReply = Schema.Struct({ publicKey: Schema.String })
export type SecretKeyReply = typeof SecretKeyReply.Type

export const PutSecretBody = Schema.Struct({
  repository: Schema.String,
  environment: Schema.String,
  name: Schema.String,
  sealed: Schema.Struct({ v: Schema.Literal(1), eph: Schema.String, nonce: Schema.String, data: Schema.String }),
})
export type PutSecretBody = typeof PutSecretBody.Type

export const SecretsQuery = Schema.Struct({
  repository: Schema.String,
  environment: Schema.optionalKey(Schema.String),
})
export type SecretsQuery = typeof SecretsQuery.Type

export const SecretsAuditPage = Schema.Struct({ entries: Schema.Array(Schema.String) })
export type SecretsAuditPage = typeof SecretsAuditPage.Type

export const SecretsDiffPage = Schema.Struct({ missing: Schema.Array(Schema.String), newer: Schema.Array(Schema.String) })
export type SecretsDiffPage = typeof SecretsDiffPage.Type

export const AuditEntryView = Schema.Struct({
  id: Schema.String,
  at: Schema.Number,
  action: Schema.String,
  actor: Schema.String,
  repository: Schema.optionalKey(Schema.String),
  target: Schema.optionalKey(Schema.String),
  detail: Schema.optionalKey(Schema.String),
  ip: Schema.optionalKey(Schema.String),
})
export type AuditEntryView = typeof AuditEntryView.Type

export const AuditPage = Schema.Struct({ entries: Schema.Array(AuditEntryView) })
export type AuditPage = typeof AuditPage.Type

export const AuditQuery = Schema.Struct({
  repository: Schema.optionalKey(Schema.String),
  action: Schema.optionalKey(Schema.String),
  since: Schema.optionalKey(Schema.Number),
  before: Schema.optionalKey(Schema.Number),
  limit: Schema.optionalKey(Schema.Int),
})
export type AuditQuery = typeof AuditQuery.Type

export const WaitStatsSummary = Schema.Struct({
  count: Schema.Int,
  p50Ms: Schema.Number,
  p95Ms: Schema.Number,
  maxMs: Schema.Number,
  countsByReason: Schema.Record(Schema.String, Schema.Number),
})
export type WaitStatsSummary = typeof WaitStatsSummary.Type

export const StatsQuery = Schema.Struct({
  repository: Schema.optionalKey(Schema.String),
})
export type StatsQuery = typeof StatsQuery.Type

export const StatsReport = Schema.Struct({
  waits: WaitStatsSummary,
  advice: Schema.Record(Schema.String, SizeAdvice),
  cost: Schema.Struct({
    totalUsd: Schema.Number,
    byJob: Schema.Record(Schema.String, Schema.Number),
  }),
})
export type StatsReport = typeof StatsReport.Type

export const ShellBody = Schema.Struct({
  command: Schema.String,
  timeoutMs: Schema.optionalKey(Schema.Number),
})
export type ShellBody = typeof ShellBody.Type

export const ShellReply = Schema.Struct({
  exitCode: Schema.Int,
  stdout: Schema.String,
  stderr: Schema.String,
})
export type ShellReply = typeof ShellReply.Type

/** Every error reply, whatever the status code, has this body. `tag` is decoded as a string: new tags must not break old clients. */
export const ApiErrorBody = Schema.Struct({
  error: Schema.Struct({ tag: Schema.String, message: Schema.String }),
})
export type ApiErrorBody = typeof ApiErrorBody.Type

export class ApiError extends Schema.TaggedError<ApiError>()("ApiError", {
  status: Schema.Int,
  tag: Schema.String,
  message: Schema.String,
}) {}
