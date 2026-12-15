import type { InstanceKey, Plan } from "@cf-ci/plan"
import { canonicalJson, decodePlan, evaluate } from "@cf-ci/plan"
import { deploymentTarget, filesOracle, findOwnDeployment, provenanceOf, type DeploymentKey, type DeploymentStatusInput, type ChangedListing, type CheckRunInput, type DeliveryEvent, type TreeListing } from "@cf-ci/github"
import { asBucket, content, listAll, manifestLayerObjects, metaOf } from "@cf-ci/blobs"
import { DurableObject } from "cloudflare:workers"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Redacted from "effect/Redacted"
import type * as Schema from "effect/Schema"
import { assets } from "./assets.ts"
import type { Owner, OwnerMessage, Size, StartSpec, ClaimBody, GitGrant } from "./attempt.ts"
import { ensureAuditSchema, queryAudit, recordAudit as writeAudit, type AuditEntry, type AuditEntryInput, type AuditQuery, type SqlLike } from "./audit.ts"
import type { EnvironmentFacts } from "./deploy.ts"
import { cacheLimitBytes, config, type Env, type Provenance } from "./config.ts"
import { files as planFiles, type FileFacts } from "./facts.ts"
import { isTokenMode, makeGitHub, makeStatusPoster, repoRef } from "./github.ts"
import { hookSecret } from "./hooks.ts"
import { validateInputs } from "./inputs.ts"
import { confirm, earlyAllowed, factsDigestInput, pullRequestRow, pullRequestRunId, pullRequestRunKey, standIn, synthesize, type EarlyConfirmation, type PullRequestRow } from "./intent.ts"
import { generateOidcKeyPair, sealOidcKey, signOidcJwt, unsealOidcKey, type OidcClaimsInput, type OidcPublicJwk, type SealedOidcKey } from "./oidc.ts"
import type { RunSpec } from "./run.ts"
import { FROZEN_MILLIS, FROZEN_SEED } from "./frozen.ts"
import { nextCron, scheduleProblem } from "./schedule.ts"
import { toolchainDigest, toolchainScript } from "./toolchain.ts"
import { conclusionFires, hasManualTrigger, pipelineSubscriptions, scheduleEntries, triggered, webhookNames } from "./triggers.ts"
import { message, randomToken, sha256 } from "./util.ts"
import { laneOf, next, type LaneInput } from "./lanes.ts"

export const INSTALL = "@install"
export const WARM_SIZES = ["standard-1", "standard-2", "standard-3", "standard-4"] as const
const EVALUATE_MILLIS = 5 * 60_000
const BUILD_MILLIS = 30 * 60_000
const ATTEMPTS = 3
/** Deliveries handled at once. A delivery's row stays `new` until its outcome
 *  is written exactly as before, so in-flight work is memory-only. */
const PUMP_LIMIT = 4
const BAKE_EVERY_MILLIS = 3 * 60_000
const BASE_IDLE_MILLIS = 25 * 24 * 3_600_000 // Cloudflare drops a snapshot 30 days after its last restore

export interface BaseQuery { readonly name: string; readonly key: string; readonly read: ReadonlyArray<string>; readonly write: string | null; readonly size: Size }
export interface BaseAnswer {
  /** null: no disk is ready yet, not even the toolchain. Try again shortly. */
  readonly snapshot: string | null
  readonly ready: boolean
  readonly restored: boolean
  /** Set when this caller should start the builder. */
  readonly build: string | null
  /** Set when this size is resting now: the launch waits without calling Cloudflare. */
  readonly restingUntil?: number
  /** Set when this size has unrest failures: a successful start clears them. */
  readonly restFailures?: number
}
interface BaseRow extends Record<string, SqlStorageValue> { id: string; name: string; key: string; scope: string; size: string; state: string; snapshot: string | null; bytes: number | null; created: number; used: number | null; buildMs: number | null; primeMs: number | null; tries: number; note: string | null }

export interface DiskRow extends Record<string, SqlStorageValue> { name: string; gen: number; object: string; sha256: string; bytes: number; at: number; run: string; prev: string | null }
export interface DiskSave { readonly name: string; readonly fromGen: number; readonly object: string; readonly sha256: string; readonly bytes: number; readonly run: string }

/**
 * The `diskSaved` decision, pure so tests can name every case. Given the
 * current row (none on first save) and the save: the new row or null, and
 * the R2 objects that may now be deleted. A kept save retires only the
 * object that was `prev` before — the replaced object stays as `prev`, so a
 * job that just claimed it can still download. A dropped save deletes only
 * its own new object, never `prev` or current.
 */
export const decideDiskSave = (current: DiskRow | undefined, save: DiskSave, now: number): { readonly kept: boolean; readonly gen: number; readonly row: DiskRow | null; readonly deleteObjects: ReadonlyArray<string> } => {
  // The outbox repeats a message whose reply was lost: a save already applied changes nothing and deletes nothing.
  if (current !== undefined && (current.object === save.object || current.prev === save.object)) return { kept: current.object === save.object, gen: current.gen, row: null, deleteObjects: [] }
  if (current === undefined) {
    if (save.fromGen !== 0) return { kept: false, gen: 0, row: null, deleteObjects: [save.object] }
    return { kept: true, gen: 1, row: { name: save.name, gen: 1, object: save.object, sha256: save.sha256, bytes: save.bytes, at: now, run: save.run, prev: null }, deleteObjects: [] }
  }
  if (current.gen !== save.fromGen) return { kept: false, gen: current.gen, row: null, deleteObjects: [save.object] }
  return {
    kept: true, gen: current.gen + 1,
    row: { name: save.name, gen: current.gen + 1, object: save.object, sha256: save.sha256, bytes: save.bytes, at: now, run: save.run, prev: current.object },
    deleteObjects: current.prev === null ? [] : [current.prev],
  }
}

/** A cache sweep runs at most once a day per repository. A touch within the
 *  hour is never evicted: a running job may be reading it or have just written it. */
const EVICT_EVERY_MILLIS = 24 * 3_600_000
const EVICT_GRACE_MILLIS = 3_600_000
/** A use record whose object is gone is forgotten after this long. */
const EVICT_STALE_MILLIS = 60 * 24 * 3_600_000
const EVICT_BATCH = 100

/**
 * Which cached objects a sweep deletes. Pure so tests name every case: while
 * the total is over the limit, oldest last-touch first, until the total is at
 * or under it. Last touch is the newer of upload and recorded use, so an old
 * entry read every day outlives a newer write-once one; anything touched
 * within the hour is never chosen, even when still over the limit.
 *
 * When `dependencies` maps surviving manifest keys to their referenced layer
 * object keys, referenced base/delta layer objects are protected while any
 * surviving manifest still depends on them.
 */
export const chooseEvictions = (
  objects: ReadonlyArray<{ readonly key: string; readonly bytes: number; readonly uploaded: number; readonly used?: number }>,
  limitBytes: number,
  now: number,
  dependencies?: ReadonlyMap<string, ReadonlyArray<string>> | Readonly<Record<string, ReadonlyArray<string>>>,
): string[] => {
  let total = 0
  for (const o of objects) total += o.bytes
  if (total <= limitBytes) return []
  const touched = (o: { readonly uploaded: number; readonly used?: number }): number => Math.max(o.uploaded, o.used ?? Number.NEGATIVE_INFINITY)
  const oldest = [...objects].sort((a, b) => touched(a) - touched(b) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  const depsOf = (key: string): ReadonlyArray<string> =>
    dependencies === undefined ? [] : dependencies instanceof Map ? (dependencies.get(key) ?? []) : ((dependencies as Readonly<Record<string, ReadonlyArray<string>>>)[key] ?? [])
  const out: string[] = []
  const evicted = new Set<string>()
  const isProtected = (key: string): boolean => {
    if (dependencies === undefined) return false
    for (const o of objects) {
      if (evicted.has(o.key)) continue
      if (depsOf(o.key).includes(key)) return true
    }
    return false
  }
  for (;;) {
    let progressed = false
    for (const o of oldest) {
      if (total <= limitBytes) break
      if (evicted.has(o.key)) continue
      if (now - touched(o) < EVICT_GRACE_MILLIS) continue
      if (isProtected(o.key)) continue
      evicted.add(o.key)
      out.push(o.key)
      total -= o.bytes
      progressed = true
    }
    if (total <= limitBytes || !progressed) break
  }
  return out
}

export type MergeQueueEntryStatus = "queued" | "running" | "passed" | "failed" | "cancelled" | "destroyed"

export interface MergeQueueEntry {
  readonly headSha: string
  readonly baseRef: string
  readonly baseSha: string
  readonly queueRef: string
  readonly runId: string
  readonly status: MergeQueueEntryStatus
  readonly createdAt: number
}

export interface MergeQueueBisectResult {
  readonly status: "clean" | "pending" | "isolated" | "bisecting" | "empty"
  readonly culprit?: MergeQueueEntry
  readonly candidates: ReadonlyArray<MergeQueueEntry>
  readonly left: ReadonlyArray<MergeQueueEntry>
  readonly right: ReadonlyArray<MergeQueueEntry>
}

/** Updates a merge queue entry's status from a run outcome without overwriting a `destroyed` entry. */
export const recordMergeGroupOutcome = (
  entries: ReadonlyArray<MergeQueueEntry>,
  runId: string,
  outcome: "success" | "failure" | "cancelled" | "rejected" | "destroyed",
): ReadonlyArray<MergeQueueEntry> => {
  const nextStatus: MergeQueueEntryStatus =
    outcome === "success" ? "passed"
    : outcome === "destroyed" ? "destroyed"
    : outcome === "cancelled" ? "cancelled"
    : "failed"
  return entries.map((e) => {
    if (e.runId !== runId) return e
    if (e.status === "destroyed" && outcome !== "destroyed") return e
    return { ...e, status: nextStatus }
  })
}

/** Computes bisection state for an ordered batch of cumulative merge-queue entries. */
export const bisectMergeQueueBatch = (entries: ReadonlyArray<MergeQueueEntry>): MergeQueueBisectResult => {
  const active = entries.filter((e) => e.status !== "destroyed" && e.status !== "cancelled")
  if (active.length === 0) return { status: "empty", candidates: [], left: [], right: [] }
  const firstFail = active.findIndex((e) => e.status === "failed")
  if (firstFail < 0) {
    const waiting = active.some((e) => e.status === "queued" || e.status === "running")
    return waiting
      ? { status: "pending", candidates: active, left: [], right: [] }
      : { status: "clean", candidates: [], left: [], right: [] }
  }
  let lastPassed = -1
  for (let i = firstFail - 1; i >= 0; i--) {
    if (active[i]?.status === "passed") { lastPassed = i; break }
  }
  const candidates = active.slice(lastPassed + 1, firstFail + 1)
  if (candidates.length === 1 && candidates[0] !== undefined) {
    return { status: "isolated", culprit: candidates[0], candidates, left: [], right: [] }
  }
  const mid = Math.ceil(candidates.length / 2)
  return { status: "bisecting", candidates, left: candidates.slice(0, mid), right: candidates.slice(mid) }
}

export interface InstallWaiter {
  readonly repo: string
  readonly since: number
}

/**
 * Picks the next waiting repository fairly: least-recently-served repository first
 * (never-served repositories come first), breaking ties by oldest `since`, then `repo`.
 */
export const chooseNextInstallWaiter = (
  waiters: ReadonlyArray<InstallWaiter>,
  lastServedByRepo: ReadonlyMap<string, number> | Readonly<Record<string, number>>,
  _now?: number,
): InstallWaiter | null => {
  if (waiters.length === 0) return null
  const servedAt = (repo: string): number =>
    lastServedByRepo instanceof Map
      ? (lastServedByRepo.get(repo) ?? Number.NEGATIVE_INFINITY)
      : ((lastServedByRepo as Readonly<Record<string, number>>)[repo] ?? Number.NEGATIVE_INFINITY)
  const sorted = [...waiters].sort((a, b) =>
    servedAt(a.repo) - servedAt(b.repo) ||
    a.since - b.since ||
    (a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : 0),
  )
  return sorted[0] ?? null
}

export interface JobMetricSample {
  readonly cpuMs: number
  readonly wallMs: number
  readonly peakMemoryBytes: number
}

export interface SizeAdvice {
  readonly current: Size
  readonly recommended: Size
  readonly reason: string
  readonly p95CpuPct: number
  readonly p95MemPct: number
}

const MACHINE_SPECS: ReadonlyArray<{ readonly size: Size; readonly cpu: number; readonly memoryMiB: number }> = [
  { size: "standard-1", cpu: 0.5, memoryMiB: 4096 },
  { size: "standard-2", cpu: 1, memoryMiB: 6144 },
  { size: "standard-3", cpu: 2, memoryMiB: 8192 },
  { size: "standard-4", cpu: 4, memoryMiB: 12288 },
]

const percentile = (values: ReadonlyArray<number>, p: number): number => {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))] ?? 0
}

/**
 * Advises resizing a job's machine only after `>= 3` samples when p95 CPU or memory
 * exceeds 85% (upsize) or fits comfortably under 65% of the next smaller size (downsize).
 */
export const recommendMachineSize = (
  history: ReadonlyArray<JobMetricSample>,
  currentMachine: Size,
): SizeAdvice | undefined => {
  if (history.length < 3) return undefined
  const idx = MACHINE_SPECS.findIndex((m) => m.size === currentMachine)
  if (idx < 0) return undefined
  const cur = MACHINE_SPECS[idx]!
  const cpuPcts = history.map((s) => (s.wallMs > 0 ? Math.min(100, (s.cpuMs / (s.wallMs * cur.cpu)) * 100) : 0))
  const memPcts = history.map((s) => (s.peakMemoryBytes / (cur.memoryMiB * 1024 * 1024)) * 100)
  const p95CpuPct = Math.round(percentile(cpuPcts, 0.95) * 10) / 10
  const p95MemPct = Math.round(percentile(memPcts, 0.95) * 10) / 10
  if (idx < MACHINE_SPECS.length - 1 && (p95CpuPct > 85 || p95MemPct > 85)) {
    const nextSize = MACHINE_SPECS[idx + 1]!.size
    return {
      current: currentMachine,
      recommended: nextSize,
      reason: `p95 CPU ${p95CpuPct}% / memory ${p95MemPct}% exceeds 85% on ${currentMachine}`,
      p95CpuPct,
      p95MemPct,
    }
  }
  if (idx > 0) {
    const prev = MACHINE_SPECS[idx - 1]!
    const fitsCpu = (p95CpuPct / 100) * cur.cpu <= prev.cpu * 0.65
    const fitsMem = (p95MemPct / 100) * cur.memoryMiB <= prev.memoryMiB * 0.65
    if (fitsCpu && fitsMem) {
      return {
        current: currentMachine,
        recommended: prev.size,
        reason: `p95 CPU ${p95CpuPct}% and memory ${p95MemPct}% fit comfortably on ${prev.size}`,
        p95CpuPct,
        p95MemPct,
      }
    }
  }
  return undefined
}

export type WaitReason = "cap" | "capacity" | "rest" | "lock" | "approval" | "dependency"

export interface WaitHistoryEntry {
  readonly reason: WaitReason
  readonly waitMs: number
  readonly at: number
}

export interface WaitStatsSummary {
  readonly count: number
  readonly p50Ms: number
  readonly p95Ms: number
  readonly maxMs: number
  readonly countsByReason: Record<WaitReason, number>
}

/** Summarizes resolved wait durations into percentiles and counts by reason. */
export const summarizeWaitStats = (entries: ReadonlyArray<WaitHistoryEntry>): WaitStatsSummary => {
  const countsByReason: Record<WaitReason, number> = {
    cap: 0, capacity: 0, rest: 0, lock: 0, approval: 0, dependency: 0,
  }
  if (entries.length === 0) {
    return { count: 0, p50Ms: 0, p95Ms: 0, maxMs: 0, countsByReason }
  }
  for (const e of entries) {
    if (e.reason in countsByReason) countsByReason[e.reason]++
  }
  const waits = entries.map((e) => Math.max(0, e.waitMs))
  return {
    count: entries.length,
    p50Ms: percentile(waits, 0.5),
    p95Ms: percentile(waits, 0.95),
    maxMs: Math.max(...waits),
    countsByReason,
  }
}

/** How long a size rests after its nth consecutive Cloudflare refusal, capped at a minute. */
export const restAfter = (failures: number): number => {
  if (failures >= 6) return 60_000
  if (failures <= 1) return 2_000
  return 2_000 * 2 ** (failures - 1)
}

/** A job waiting for a machine, one row per run instance, on the repository's Hub. */
export interface WaitRow extends Record<string, SqlStorageValue> {
  id: string
  run: string
  /** The `InstanceKey` as JSON. */
  instance: string
  attempt: string
  size: string
  /** When it first joined the queue: a repeat never moves it back. */
  queued: number
  /** Last time its run asked: a row the run stops renewing is dropped. */
  seen: number
  /** Last time the hub let it try, so one poll cannot flood the same job. */
  offered: number
  /** 0 for a manual run or a pull request labelled urgent, 1 otherwise. */
  priority: number
}

export interface WaitRequest {
  readonly run: string
  readonly instance: InstanceKey
  readonly attempt: string
  readonly size: Size
  readonly priority: number
}

/** A row the run stops renewing is dropped after this long: the run was cancelled, crashed, or moved on. */
export const WAIT_TTL_MILLIS = 60_000
/** While any job waits, the hub offers the queue this often. */
export const WAIT_POLL_MILLIS = 2_000
/** How many waiters one wake lets try. */
export const WAIT_OFFER_LIMIT = 8
/** After this wait a large job outranks smaller ones for the next offer. */
export const WAIT_LARGE_MILLIS = 30_000

const SIZE_ORDER: ReadonlyArray<Size> = ["standard-1", "standard-2", "standard-3", "standard-4"]
const sizeRank = (size: string): number => {
  const at = SIZE_ORDER.findIndex((s) => s === size)
  return at < 0 ? SIZE_ORDER.length : at
}

const waitId = (run: string, instance: InstanceKey): string => `${run}\n${JSON.stringify([instance.job, instance.key])}`

/** The fields queue order reads. */
export type Waiting = Pick<WaitRow, "id" | "size" | "queued" | "priority">

/**
 * The order waiting jobs are offered in: a manual run or an urgent pull request first, then the longest wait, then
 * the smaller machine. A large job that has waited `WAIT_LARGE_MILLIS` moves ahead of smaller ones in its class, so
 * a stream of small jobs cannot take the slot it has waited for.
 */
export const waitOrder = <W extends Waiting>(waiters: ReadonlyArray<W>, now: number): W[] => {
  const ordered = [...waiters].sort((a, b) =>
    a.priority - b.priority ||
    a.queued - b.queued ||
    sizeRank(a.size) - sizeRank(b.size) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const reserved = ordered.find((w) => sizeRank(w.size) >= 2 && now - w.queued >= WAIT_LARGE_MILLIS)
  if (reserved === undefined) return ordered
  const rest = ordered.filter((w) => w.id !== reserved.id)
  rest.splice(Math.max(0, rest.findIndex((w) => w.priority === reserved.priority)), 0, reserved)
  return rest
}

/** The waiters one wake lets try, in order. */
export const waitOffers = <W extends Waiting>(waiters: ReadonlyArray<W>, now: number, limit: number): W[] =>
  waitOrder(waiters, now).slice(0, Math.max(0, limit))

/** Registering a waiter is idempotent: a repeated message renews the row and its place, never resets the wait. */
export const decideWaitRegister = (
  rows: ReadonlyArray<WaitRow>,
  q: WaitRequest,
  now: number,
): { readonly row: WaitRow; readonly insert: boolean; readonly position: number; readonly count: number } => {
  const id = waitId(q.run, q.instance)
  const known = rows.find((r) => r.id === id)
  const row: WaitRow = {
    id, run: q.run, instance: JSON.stringify(q.instance), attempt: q.attempt, size: q.size,
    queued: known?.queued ?? now, seen: now, offered: known?.offered ?? 0, priority: q.priority,
  }
  const next = [...rows.filter((r) => r.id !== id), row]
  return { row, insert: known === undefined, position: waitOrder(next, now).findIndex((r) => r.id === id) + 1, count: next.length }
}

/** The waiters a run leaves behind: one instance's when named, every one of the run's otherwise. */
export const decideWaitGone = (rows: ReadonlyArray<WaitRow>, run: string, instance?: InstanceKey): ReadonlyArray<string> =>
  rows.filter((r) => r.run === run && (instance === undefined || r.id === waitId(run, instance))).map((r) => r.id)

/** A test stays flaky for this long after it last failed and passed on one commit. */
const FLAKY_MILLIS = 14 * 24 * 3_600_000

interface TimingRow extends Record<string, SqlStorageValue> { suite: string; file: string; ms: number; at: number }
interface TestrunRow extends Record<string, SqlStorageValue> { suite: string; test: string; sha: string; failed: number; passed: number; at: number }
interface FlakyRow extends Record<string, SqlStorageValue> { suite: string; test: string; at: number }

/**
 * The `timing` moving average, pure so tests name it. A file with no row yet
 * keeps the new value; otherwise the old average keeps 70 % against 30 % new,
 * so one slow run cannot treble a shard's weight, and one fast run cannot
 * hide a slow test.
 */
export const blendTiming = (oldMs: number | undefined, nextMs: number): number =>
  oldMs === undefined ? nextMs : Math.round(0.7 * oldMs + 0.3 * nextMs)

/** Flaky means both: failed and passed on the same commit. One alone never is. */
export const isFlaky = (failed: number, passed: number): boolean => failed > 0 && passed > 0

/** Permanent dispatch failures: the caller is told, and the delivery is not retried. */
class DispatchRefused extends Error {}

/** The branch schedules read and dispatch defaults to. The client cannot report the
 *  repository's default branch, so the first protected branch stands in for it. */
export const defaultBranch = (): string => config().protectedBranches[0] ?? "main"

/** `protected` only when the ref is a configured protected branch. The caller resolved
 *  the ref through GitHub, so GitHub has said the branch is at that sha. */
const provenanceFor = (ref: string): Provenance => {
  const branch = /^refs\/heads\/(.+)$/.exec(ref)?.[1]
  return branch !== undefined && config().protectedBranches.includes(branch) ? "protected" : "member"
}

interface ScheduleRow extends Record<string, SqlStorageValue> { pipeline: string; cron: string; zone: string; next: number; digest: string; failures: number }
interface DispatchRow extends Record<string, SqlStorageValue> {
  id: string; at: number; state: string; run: string | null; reason: string | null
  repository: string; pipeline: string; ref: string | null; inputs: string; key: string
}
interface HookRow extends Record<string, SqlStorageValue> { id: string; at: number; state: string; run: string | null; reason: string | null }

/** A synthetic delivery: a dispatch waiting for evaluation, like a push. */
interface ManualSynthetic { readonly kind: "manual"; readonly dispatch: string }

/** When a schedule is next worth trying. A failing one backs off, doubling from 10 s to an hour. */
const retryAt = (s: ScheduleRow): number => s.next + (s.failures === 0 ? 0 : Math.min(3_600_000, 5_000 * 2 ** Math.min(s.failures, 10)))

/** Nothing is known to have changed, so every path filter reads as changed: these runs are asked for, not diffed. */
const NO_DIFF: ChangedListing = { truncated: true, paths: [] }

/** How deep in a pipeline-trigger chain this event is. Runs from any other trigger are depth 0. */
const pipelineDepth = (event: Readonly<Record<string, Schema.Json>>): number => {
  const nested = event["pipeline"]
  if (typeof nested !== "object" || nested === null || Array.isArray(nested)) return 0
  const depth = (nested as Record<string, unknown>)["depth"]
  return typeof depth === "number" && Number.isSafeInteger(depth) && depth >= 0 ? depth : 0
}

export class Hub extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    const sql = ctx.storage.sql
    sql.exec("create table if not exists delivery(id text primary key, at integer, state text, json text, tries integer default 0, note text)")
    sql.exec("create table if not exists plan(key text primary key, digest text, reads text, at integer)")
    sql.exec("create table if not exists reads(ci text primary key, reads text)")
    sql.exec("create table if not exists eval(id text primary key, key text, json text, state text, at integer, tries integer default 0)")
    sql.exec("create table if not exists waiting(eval text, delivery text, primary key(eval, delivery))")
    sql.exec("create table if not exists run(id text primary key, at integer, pipeline text, grp text, state text, summary text, spec text)")
    sql.exec("create index if not exists run_grp on run(grp, state)")
    sql.exec("create table if not exists base(id text primary key, name text, key text, scope text, size text, state text, snapshot text, bytes integer, created integer, used integer, buildMs integer, primeMs integer, tries integer default 0, note text)")
    sql.exec("create table if not exists disk(name text primary key, gen integer, object text, sha256 text, bytes integer, at integer, run text, prev text)")
    sql.exec("create table if not exists timing(suite text, file text, ms real, at integer, primary key(suite, file))")
    sql.exec("create table if not exists testrun(suite text, test text, sha text, failed integer, passed integer, at integer, primary key(suite, test, sha))")
    sql.exec("create table if not exists flaky(suite text, test text, at integer, primary key(suite, test))")
    sql.exec("create table if not exists stat(at integer, kind text, overhead integer)")
    sql.exec("create table if not exists machine(attempt text primary key, until integer)")
    sql.exec("create table if not exists rest(size text primary key, until integer, failures integer)")
    sql.exec("create table if not exists wait(id text primary key, run text, instance text, attempt text, size text, queued integer, seen integer, offered integer default 0, priority integer)")
    sql.exec("create table if not exists held(name text primary key, holder text, run text, instance text, told integer)")
    sql.exec("create table if not exists lockwait(name text, holder text, run text, instance text, at integer, primary key(name, holder))")
    sql.exec("create table if not exists schedule(pipeline text, cron text, zone text, next integer, digest text, failures integer default 0, primary key(pipeline, cron, zone))")
    sql.exec("create table if not exists dispatch(id text primary key, at integer, state text, run text, reason text, repository text, pipeline text, ref text, inputs text, key text)")
    sql.exec("create table if not exists pr(number integer primary key, json text, headRef text, open integer, at integer)")
    sql.exec("create index if not exists pr_head_open on pr(headRef, open)")
    sql.exec("create table if not exists branch(ref text primary key, sha text, at integer)")
    sql.exec("create table if not exists early(sha text, number integer, at integer, reason text, keys text, confirmed text, confirmedAt integer, started text, primary key(sha, number))")
    try {
      sql.exec("alter table early add column started text")
    } catch {
      // It is there already.
    }
    sql.exec("create table if not exists hook(id text primary key, at integer, state text, run text, reason text)")
    sql.exec("create table if not exists cacheuse(object text primary key, at integer)")
    sql.exec("create table if not exists merge_queue(head_sha text, base_ref text, base_sha text, queue_ref text, run_id text, status text, created_at integer, primary key(head_sha, run_id))")
    sql.exec("create table if not exists install_wait(repo text primary key, since integer)")
    sql.exec("create table if not exists install_served(repo text primary key, at integer)")
    sql.exec("create table if not exists wait_history(id integer primary key autoincrement, reason text, wait_ms integer, at integer)")
    sql.exec("create table if not exists job_metrics(id integer primary key autoincrement, repository text, job text, size text, cpu_ms integer, wall_ms integer, peak_memory_bytes integer, cost_usd real, at integer)")
    sql.exec("create table if not exists oidc_keys(kid text primary key, created_at integer, public_jwk text, sealed_private_jwk text, active integer default 1)")
    ensureAuditSchema(this.auditSql(sql))
  }
  private auditSql(sql: SqlStorage = this.ctx.storage.sql): SqlLike {
    return {
      exec: <T = Record<string, unknown>>(q: string, ...b: unknown[]) => {
        const cursor = sql.exec(q, ...b)
        return { toArray: () => cursor.toArray() as T[] }
      },
    }
  }
  private readonly github = makeGitHub(this.env)
  private readonly postCommitStatus = makeStatusPoster(this.github)
  private get tokenMode(): boolean { return isTokenMode(this.env) }
  private installationFor(eventInstallation?: number): number | undefined { return eventInstallation ?? (this.tokenMode ? 0 : undefined) }
  private storedInstallation(): number | undefined { return this.ctx.storage.kv.get<number>("installation") ?? (this.tokenMode ? 0 : undefined) }
  private get sql(): SqlStorage { return this.ctx.storage.sql }
  private get repository(): string { return this.ctx.storage.kv.get<string>("repository") ?? "" }
  private attempt(name: string) { return this.env.ATTEMPT.getByName(name, { locationHint: config().locationHint }) }
  private installHub() { return this.env.HUB.getByName(INSTALL, { locationHint: config().locationHint }) }
  private runStub(id: string) { return this.env.RUN.getByName(id, { locationHint: config().locationHint }) }

  // ── Deliveries ─────────────────────────────────────────────────────────────

  async deliver(repository: string, event: DeliveryEvent): Promise<void> {
    this.ctx.storage.kv.put("repository", repository)
    this.sql.exec("insert or ignore into delivery(id, at, state, json) values(?,?,'new',?)", event.deliveryId, Date.now(), JSON.stringify(event))
    await this.sooner(Date.now() + 1_000)
    this.ctx.waitUntil(this.pump())
  }

  /** An alarm for `at`, unless an earlier one is already armed. Every purpose
   *  goes through here, so a schedule, a retry and an evaluation never overwrite
   *  each other's earlier alarm. */
  private async sooner(at: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm()
    if (current === null || at < current) await this.ctx.storage.setAlarm(at)
  }

  private pumping: Promise<void> | undefined
  /** Resolves the drain's wait when new rows arrive, so they start at once
   *  when a slot is free instead of waiting for a running delivery. */
  private drainWake: (() => void) | null = null
  /** When a failed delivery may be tried again. Memory-only: a crash loses it
   *  and the row is still `new`, so the next pump retries it, as before. */
  private retryAfter = new Map<string, number>()
  private async pump(): Promise<void> {
    for (;;) {
      const active = this.pumping
      if (active === undefined) {
        this.pumping = this.drain().finally(() => { this.pumping = undefined })
        await this.pumping
      } else {
        this.drainWake?.()
        await active
      }
      // Every row that was `new` now either left `new` or waits for its retry
      // time; rows that arrived meanwhile were picked up by the drain.
      if (!this.hasReadyDelivery()) return
    }
  }
  private hasReadyDelivery(): boolean {
    const now = Date.now()
    let offset = 0
    for (;;) {
      const rows = this.sql.exec<{ id: string }>("select id from delivery where state = 'new' order by at limit 100 offset ?", offset).toArray()
      if (rows.some((r) => (this.retryAfter.get(r.id) ?? 0) <= now)) return true
      if (rows.length < 100) return false
      offset += rows.length
    }
  }
  private async drain(): Promise<void> {
    const running = new Map<string, Promise<void>>()
    const inFlight = new Map<string, string>()
    try {
      for (;;) {
        const now = Date.now()
        const rows = this.sql.exec<{ id: string; json: string; tries: number }>("select id, json, tries from delivery where state = 'new' order by at").toArray()
        const byId = new Map(rows.map((r) => [r.id, r]))
        const pending: Array<{ id: string; lane: string }> = []
        for (const r of rows) {
          if (inFlight.has(r.id)) continue
          if ((this.retryAfter.get(r.id) ?? 0) > now) continue
          pending.push({ id: r.id, lane: this.laneOfRow(r.id, r.json) })
        }
        const picked = next(pending, new Set(inFlight.values()), PUMP_LIMIT)
        if (picked.length === 0) {
          if (running.size === 0) return
          await Promise.race([...running.values(), new Promise<void>((resolve) => { this.drainWake = resolve })])
          this.drainWake = null
          continue
        }
        for (const p of picked) {
          const row = byId.get(p.id)
          if (row === undefined) continue
          inFlight.set(p.id, p.lane)
          const task = this.deliverRow(row).finally(() => { inFlight.delete(p.id); running.delete(p.id) })
          running.set(p.id, task)
        }
      }
    } finally {
      this.drainWake = null
      if (running.size > 0) await Promise.allSettled(running.values())
    }
  }
  /** The ordering lane of a delivery row. Unparsable rows can never share a
   *  lane, so each gets its own and one poison row cannot wedge the rest. */
  private laneOfRow(id: string, json: string): string {
    try {
      return laneOf(JSON.parse(json) as LaneInput)
    } catch {
      return `delivery:${id}`
    }
  }
  private async deliverRow(row: { id: string; json: string; tries: number }): Promise<void> {
    try {
      const state = await this.handle(row.id, JSON.parse(row.json) as DeliveryEvent)
      this.sql.exec("update delivery set state = ? where id = ?", state, row.id)
      this.retryAfter.delete(row.id)
    } catch (e) {
      const dead = row.tries >= 8
      this.sql.exec("update delivery set tries = tries + 1, state = ?, note = ? where id = ?", dead ? "dead" : "new", message(e), row.id)
      let dispatch: string | undefined
      try {
        const gave = JSON.parse(row.json) as { kind?: string; dispatch?: string }
        dispatch = gave.kind === "manual" ? gave.dispatch : undefined
      } catch {
        dispatch = undefined
      }
      if (dead && dispatch !== undefined) this.sql.exec("update dispatch set state = 'refused', reason = ? where id = ? and state = 'pending'", message(e), dispatch)
      if (dead) {
        this.retryAfter.delete(row.id)
      } else {
        // No hotter than before: the row waits out its backoff while the alarm
        // retries it and other deliveries go on.
        const wait = Math.min(60_000, 1_000 * 2 ** row.tries)
        this.retryAfter.set(row.id, Date.now() + wait)
        await this.sooner(Date.now() + wait)
      }
    }
  }

  private async handle(id: string, event: DeliveryEvent): Promise<"done" | "waiting"> {
    this.recordRefs(id, event)
    const installation = this.installationFor(event.installationId)
    if (event.installationId !== undefined) this.ctx.storage.kv.put("installation", event.installationId)
    if (event.kind === "check_run" && event.action === "rerequested" && event.headSha !== undefined) {
      const last = this.sql.exec<{ id: string }>("select id from run where spec like ? order by at desc limit 1", `%"sha":"${event.headSha}"%`).toArray()[0]
      if (last !== undefined) await this.rerun(last.id, "failed", event.actor.login)
      return "done"
    }
    if (event.kind === "check_run" && event.requestedAction !== undefined) {
      const run = /^run:([0-9a-f]{20})$/.exec(event.externalId ?? "")?.[1]
      if (run === undefined || this.sql.exec("select id from run where id = ?", run).toArray().length === 0) return "done"
      if (event.requestedAction.identifier === "cancel" && await this.mayWrite(event.actor.login)) await this.cancel(run, event.actor.login)
      if (event.requestedAction.identifier === "approve") await this.runStub(run).press(event.actor.login)
      return "done"
    }
    if (event.kind === "deployment") return this.handleDeployment(id, event)
    if (event.kind === "merge_group" && event.action === "destroyed") {
      await this.cancelGroup((s) => s.event["kind"] === "merge_group" && (s.sha === event.headSha || (event.ref !== undefined && s.ref === event.ref)))
      if (event.headSha !== undefined) this.sql.exec("update merge_queue set status = 'destroyed' where head_sha = ?", event.headSha)
      if (event.ref !== undefined) this.sql.exec("update merge_queue set status = 'destroyed' where queue_ref = ?", event.ref)
      return "done"
    }
    if (event.kind !== "pull_request" && event.kind !== "push" && event.kind !== "merge_group") {
      // A dispatch is a synthetic delivery: it survives crashes and waits for
      // evaluation like a push. Anything else here has no runs to start.
      if ((event as { kind?: string }).kind === "manual") return this.handleManual(id, event as unknown as ManualSynthetic)
      return "done"
    }
    if (event.kind === "pull_request" && ["edited", "labeled", "unlabeled"].includes(event.action ?? "")) return "done"
    if (event.kind === "pull_request" && (event.action === "closed" || event.action === "converted_to_draft")) {
      await this.cancelGroup((s) => s.event["pullRequest"] !== undefined && (s.event["pullRequest"] as { number: number }).number === event.pullRequest?.number)
      return "done"
    }
    if (installation === undefined || event.headSha === undefined || event.deleted || /^0+$/.test(event.headSha)) return "done"
    const repo = repoRef(this.repository, installation)
    // A synchronize the branch has moved past would cancel the newer commit's runs.
    if (!(await this.currentSynchronize(event, repo))) return "done"
    let provenance: Provenance = provenanceOf(event, config().protectedBranches)
    // `provenance` can only fall from here, and a push governs itself, so the definition is known before GitHub answers.
    const definition = event.kind === "pull_request" && config().policy.definition(provenance) === "base" ? event.baseSha! : event.headSha
    // The early start's row is read now, so its compare joins the reads below and costs no extra round.
    const early = event.kind === "push" && config().earlyStart ? this.standInFor(event, provenance) : undefined
    const [now, tree, changed, commit, earlyChanged] = await Promise.all([
      // The event only claims a branch. Trust needs GitHub to say the branch is at this commit.
      provenance === "protected" ? this.github((gh) => gh.getRef(repo, event.ref!.replace(/^refs\//, ""))) : undefined,
      this.github((gh) => gh.getTree(repo, event.headSha!)),
      this.changed(event, repo),
      this.github((gh) => gh.getCommit(repo, definition)),
      early === undefined ? undefined : this.github((gh) => gh.compareFiles(repo, early.baseRef, event.headSha!)).catch(() => undefined),
    ])
    if (now !== undefined && now.sha !== event.headSha) provenance = "member"
    const definitionTree = definition === event.headSha ? tree : await this.github((gh) => gh.getTree(repo, definition))
    const ci = definitionTree.entries.find((e) => e.path === "ci" && e.type === "tree")
    if (ci === undefined || !definitionTree.entries.some((e) => e.path === "ci/index.ts")) return "done"

    const planKey = await this.planKey(ci.sha, commit.treeSha, definitionTree, provenance)
    const known = this.sql.exec<{ digest: string }>("select digest from plan where key = ?", planKey).toArray()[0]
    if (known === undefined) {
      await this.check(event, "in_progress", undefined, "Reading the pipeline", "Evaluating `ci/index.ts`.")
      await this.evaluate(planKey, id, { repository: this.repository, installation, sha: definition, treeSha: commit.treeSha, ci: ci.sha, provenance, headSha: event.headSha })
      return "waiting"
    }
    const plan = await this.plan(known.digest)
    // Schedules come only from the default branch's plan: a push to it refreshes them.
    const pushed = event.kind === "push" ? /^refs\/heads\/(.+)$/.exec(event.ref ?? "")?.[1] : undefined
    // `protected` also means GitHub says the branch is at this commit, so a late delivery cannot bring an old plan back.
    if (pushed === defaultBranch() && provenance === "protected") await this.refreshSchedules(plan, known.digest)
    // The synchronize confirms the early keys before its own runs exist, so a
    // replace starts first and the branch never has nothing running.
    const confirming = event.kind === "pull_request" && event.action === "synchronize" && event.pullRequest !== undefined && event.headSha !== undefined
      ? this.confirmEarly(event, plan, tree, changed)
      : undefined
    // The early start goes first, so nothing it needs waits for the push's own runs.
    if (early !== undefined && earlyChanged !== undefined) {
      const eventKey = await this.planKey(ci.sha, commit.treeSha, definitionTree, "member")
      let earlyPlan = plan
      let earlyDigest: string | undefined = known.digest
      if (eventKey !== planKey) {
        const other = this.sql.exec<{ digest: string }>("select digest from plan where key = ?", eventKey).toArray()[0]
        if (other === undefined) {
          earlyDigest = undefined
        } else {
          earlyDigest = other.digest
          earlyPlan = await this.plan(other.digest)
        }
      }
      if (earlyDigest !== undefined) {
        try {
          await this.startEarly(event, early, earlyPlan, earlyDigest, { tree, changed: earlyChanged, installation })
        } catch (e) {
          // The push's own runs must not fail with it. A started run stays recorded for the event.
          console.error("early start failed", message(e))
        }
      }
    }
    await this.startRuns(event, { plan, digest: known.digest, provenance, tree, changed, installation, definition })
    // After the event's own runs are enqueued: a replaced or dropped early run is cancelled by name.
    if (confirming !== undefined && config().earlyStart) {
      const started = this.sql.exec<{ started: string | null }>("select started from early where sha = ? and number = ?", event.headSha!, event.pullRequest!.number).toArray()[0]?.started
      const ids = started === undefined || started === null ? {} : (JSON.parse(started) as Record<string, string>)
      for (const name of [...confirming.replace, ...confirming.drop]) {
        const run = ids[name]
        if (run !== undefined) await this.cancel(run, "github")
      }
    }
    if (event.kind === "push" && event.headSha !== undefined && !event.deleted && !config().earlyStart) {
      this.ctx.waitUntil(this.shadowEarly(event, { plan, planKey, provenance, tree, treeSha: commit.treeSha, ciSha: ci.sha, installation }))
    }
    return "done"
  }

  /**
   * Whether a synchronize may start runs. One for a commit the branch has
   * moved past would cancel the newer commit's runs: the tip itself, a child
   * of what the branch row knows, or what GitHub says is the tip goes on,
   * anything else finishes as done. Forks have no branch row and go on as today.
   */
  private async currentSynchronize(event: DeliveryEvent, repo: ReturnType<typeof repoRef>): Promise<boolean> {
    if (event.kind !== "pull_request" || event.action !== "synchronize" || event.fork === true) return true
    const headRef = event.pullRequest?.headRef
    if (headRef === undefined || event.headSha === undefined) return true
    const tip = this.sql.exec<{ sha: string }>("select sha from branch where ref = ?", headRef).toArray()[0]?.sha
    if (tip === undefined || tip === event.headSha) return true
    if (event.before !== undefined && event.before === tip) return true
    return (await this.github((gh) => gh.getRef(repo, headRef.replace(/^refs\//, "")))).sha === event.headSha
  }

  private async changed(event: DeliveryEvent, repo: ReturnType<typeof repoRef>): Promise<ChangedListing> {
    if (event.pullRequest !== undefined) return this.github((gh) => gh.pullRequestFiles(repo, event.pullRequest!.number))
    if (event.baseSha === undefined || /^0+$/.test(event.baseSha)) return { truncated: true, paths: [] }
    return this.github((gh) => gh.compareFiles(repo, event.baseSha!, event.headSha!)).catch(() => ({ truncated: true, paths: [] }))
  }

  /**
   * Writes the pull request row (every pull_request event, before anything
   * else, so edited/labeled/closed facts are never missed) and the branch row
   * (every push to refs/heads/*; a deletion removes it). Records only: no run
   * starts, cancels or changes here.
   *
   * Deliveries can be late or repeated and carry no timestamp, so the delivery
   * row's `at` (arrival order; lanes keep one branch's deliveries in order) plus
   * the commit chain decide. Still wrong: same-millisecond arrivals (the chain
   * checks break the tie), and a genuinely reordered arrival with no branch
   * row to arbitrate (the later arrival wins even when it is the older event).
   * Both are harmless: a stale headSha only makes standIn refuse, so today's
   * path runs instead; stale facts only shape the early row's keys, which the
   * synchronize event's confirm replaces — the event path decides.
   */
  private recordRefs(id: string, event: DeliveryEvent): void {
    const at = this.sql.exec<{ at: number }>("select at from delivery where id = ?", id).toArray()[0]?.at ?? Date.now()
    const row = pullRequestRow(event)
    if (row !== undefined) {
      const stored = this.sql.exec<{ json: string; at: number }>("select json, at from pr where number = ?", row.number).toArray()[0]
      if (stored === undefined) {
        this.sql.exec("insert into pr(number, json, headRef, open, at) values(?,?,?,?,?)", row.number, JSON.stringify(row), row.headRef, row.open ? 1 : 0, at)
      } else if (this.newerPrRow(JSON.parse(stored.json) as PullRequestRow, stored.at, row, event.before, at)) {
        this.sql.exec("update pr set json = ?, headRef = ?, open = ?, at = ? where number = ?", JSON.stringify(row), row.headRef, row.open ? 1 : 0, at, row.number)
      }
    }
    const ref = event.kind === "push" ? event.ref : undefined
    if (ref !== undefined && ref.startsWith("refs/heads/")) {
      if (event.deleted || event.headSha === undefined) {
        this.sql.exec("delete from branch where ref = ?", ref)
      } else {
        const stored = this.sql.exec<{ sha: string; at: number }>("select sha, at from branch where ref = ?", ref).toArray()[0]
        // Arrival order decides; a reordered older push only makes standIn refuse, and the next delivery heals the row.
        if (stored === undefined || at >= stored.at) this.sql.exec("insert or replace into branch values(?,?,?)", ref, event.headSha, at)
      }
    }
  }

  /** Whether an incoming pull request row supersedes the stored one. */
  private newerPrRow(stored: PullRequestRow, storedAt: number, incoming: PullRequestRow, incomingBefore: string | undefined, incomingAt: number): boolean {
    // An earlier arrival executing late (retry, crash replay) never wins.
    if (incomingAt < storedAt) return false
    // Same commit: a repeat, or a fact change (edited, labeled, closed, draft).
    if (incoming.headSha === stored.headSha) return true
    // A synchronize chains its parent.
    if (incomingBefore !== undefined && incomingBefore === stored.headSha) return true
    // Otherwise the branch row, when it agrees with one side, names the tip:
    // a synchronize whose before is not the stored head while the tip is the
    // stored head is late. With no branch row, arrival order decides.
    const tip = this.sql.exec<{ sha: string }>("select sha from branch where ref = ?", incoming.headRef).toArray()[0]?.sha
    if (tip === undefined) return true
    if (tip === stored.headSha && tip !== incoming.headSha) return false
    return true
  }

  /**
   * The open pull request row this push stands in for, if any. Read before
   * the plan is known, so the early compare joins the reads below and costs
   * no extra round. Anything but Yes means the push goes the event's way alone.
   */
  private standInFor(event: DeliveryEvent, provenance: Provenance): PullRequestRow | undefined {
    if (event.ref === undefined) return undefined
    const rows = this.sql.exec<{ json: string }>("select json from pr where headRef = ? and open = 1", event.ref).toArray().map((r) => JSON.parse(r.json) as PullRequestRow)
    const said = standIn(event, rows, { protectedBranches: config().protectedBranches, memberDefinition: config().policy.definition(provenance) })
    return said._tag === "Yes" ? said.row : undefined
  }

  // ── Somebody else's deployment ───────────────────────────────────────────────

  private async handleDeployment(id: string, event: DeliveryEvent): Promise<"done" | "waiting"> {
    const target = deploymentTarget(event)
    const installation = this.installationFor(event.installationId)
    if (target === undefined || event.headSha === undefined || installation === undefined) return "done"
    const sha = event.headSha
    const repo = this.repo()
    const [commit, tree, trusted] = await Promise.all([
      this.github((gh) => gh.getCommit(repo, sha)), this.github((gh) => gh.getTree(repo, sha)), this.protectedCommit(sha),
    ])
    const provenance: Provenance = trusted ? "protected" : "member"
    const ci = tree.entries.find((e) => e.path === "ci" && e.type === "tree")
    if (ci === undefined || !tree.entries.some((e) => e.path === "ci/index.ts")) return "done"
    const planKey = await this.planKey(ci.sha, commit.treeSha, tree, provenance)
    const known = this.sql.exec<{ digest: string }>("select digest from plan where key = ?", planKey).toArray()[0]
    if (known === undefined) {
      await this.evaluate(planKey, id, { repository: this.repository, installation, sha, treeSha: commit.treeSha, ci: ci.sha, provenance, headSha: sha })
      return "waiting"
    }
    const plan = await this.plan(known.digest)
    const oracle = filesOracle({ tree, changed: NO_DIFF })
    for (const pipeline of plan.pipelines) {
      if (!pipeline.on.some((t) => t._tag === "Deployment" && (t.environments.length === 0 || t.environments.includes(target.environment)))) continue
      const inputs = validateInputs(pipeline.inputs, target.payload === "" || target.payload === undefined || target.payload === null ? {} : target.payload)
      if (!inputs.ok) {
        const reason = inputs.problems.map((p) => `input ${p.field}: ${p.message}`).join("; ")
        await this.check(event, "completed", "failure", `${pipeline.name}: the deployment's payload does not fit`, reason)
        await this.deploymentStatus(target.id, { state: "error", description: reason.slice(0, 140) })
        continue
      }
      await this.enqueue({
        id: (await sha256(`${this.repository}\n${event.deliveryId}\n${pipeline.name}`)).slice(0, 20), repository: this.repository, installation, plan: known.digest, pipeline: pipeline.name,
        event: { kind: "deployment", sha, ref: event.ref ?? "", actor: event.actor.login, deployment: { id: target.id, environment: target.environment } },
        inputs: inputs.value, sha, ref: event.ref ?? "", title: `${pipeline.name} (${target.environment})`, actor: event.actor.login,
        provenance, definitionSha: sha, facts: planFiles(pipeline, oracle), attemptOf: null, reuseOutputs: {},
      }, pipeline)
    }
    return "done"
  }

  // ── Manual dispatch ──────────────────────────────────────────────────────────

  /**
   * `POST /api/dispatch`. Stores the dispatch and a synthetic delivery, and
   * answers at once with the run id that will exist: evaluation is async, and a
   * retry with the same idempotency key returns the same id without starting a
   * second run. `GET /api/dispatch/<id>` reports pending, started or refused.
   */
  async dispatch(o: { readonly repository: string; readonly pipeline: string; readonly ref?: string; readonly inputs?: unknown; readonly key?: string }): Promise<{ readonly ok: true; readonly id: string } | { readonly ok: false; readonly reason: string }> {
    const repository = o.repository
    if (this.repository !== "" && this.repository.toLowerCase() !== repository.toLowerCase()) {
      return { ok: false, reason: `this hub serves ${this.repository}, not ${repository}` }
    }
    this.ctx.storage.kv.put("repository", repository)
    const key = o.key ?? randomToken()
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(key)) return { ok: false, reason: "the idempotency key must be 1-128 characters of A-Z a-z 0-9 . _ -" }
    const id = (await sha256(`${repository}\n${o.pipeline}\n${key}`)).slice(0, 20)
    const existing = this.sql.exec<{ id: string }>("select id from dispatch where id = ?", id).toArray()[0]
    if (existing !== undefined) return { ok: true, id }
    let inputsJson: string
    try {
      inputsJson = JSON.stringify(o.inputs ?? {})
    } catch {
      return { ok: false, reason: "inputs are not JSON-encodable" }
    }
    this.sql.exec(
      "insert into dispatch(id, at, state, run, reason, repository, pipeline, ref, inputs, key) values(?,?,'pending',null,null,?,?,?,?,?)",
      id, Date.now(), repository, o.pipeline, o.ref ?? null, inputsJson, key,
    )
    this.sql.exec("insert or ignore into delivery(id, at, state, json) values(?,?,'new',?)", `dispatch:${id}`, Date.now(), JSON.stringify({ kind: "manual", dispatch: id, actor: "operator" }))
    await this.sooner(Date.now() + 1_000)
    this.ctx.waitUntil(this.pump())
    return { ok: true, id }
  }

  dispatchStatus(id: string): { readonly state: "pending" } | { readonly state: "started"; readonly id: string } | { readonly state: "refused"; readonly reason: string } | null {
    const run = this.sql.exec<{ id: string }>("select id from run where id = ?", id).toArray()[0]
    if (run !== undefined) return { state: "started", id }
    const d = this.sql.exec<DispatchRow>("select * from dispatch where id = ?", id).toArray()[0]
    if (d === undefined) return null
    if (d.state === "refused") return { state: "refused", reason: d.reason ?? "refused" }
    return { state: "pending" }
  }

  /** Resolves a branch or tag to a commit. Unknown names are refused; GitHub failures are retried by the delivery. */
  private async resolveRef(repo: ReturnType<typeof repoRef>, ref: string | undefined, fallback: string): Promise<{ readonly sha: string; readonly ref: string }> {
    const candidates = ref === undefined || ref === "" ? [`refs/heads/${fallback}`]
      : ref.startsWith("refs/") ? [ref]
      : [`refs/heads/${ref}`, `refs/tags/${ref}`]
    for (const candidate of candidates) {
      try {
        const got = await this.github((gh) => gh.getRef(repo, candidate))
        return { sha: got.sha, ref: candidate }
      } catch (e) {
        if ((e as { _tag?: string } | undefined)?._tag === "NotFound") continue
        throw e
      }
    }
    throw new DispatchRefused(ref === undefined || ref === "" ? `default branch ${fallback} was not found` : `ref ${JSON.stringify(ref)} was not found`)
  }

  private async refuseDispatch(d: DispatchRow, reason: string, check?: { readonly installation: number; readonly sha: string }): Promise<void> {
    this.sql.exec("update dispatch set state = 'refused', reason = ? where id = ?", reason.slice(0, 500), d.id)
    if (check !== undefined) {
      await this.check({ headSha: check.sha, installationId: check.installation } as unknown as DeliveryEvent, "completed", "failure", "Manual dispatch refused", reason.slice(0, 60_000))
    }
  }

  private async handleManual(deliveryId: string, event: ManualSynthetic): Promise<"done" | "waiting"> {
    const d = this.sql.exec<DispatchRow>("select * from dispatch where id = ?", event.dispatch).toArray()[0]
    if (d === undefined || d.state !== "pending") return "done"
    const installation = this.storedInstallation()
    if (installation === undefined) {
      await this.refuseDispatch(d, "no GitHub installation is recorded for this repository yet; retry after a push or pull request delivery")
      return "done"
    }
    const repository = d.repository
    const repo = repoRef(repository, installation)
    let resolved: { readonly sha: string; readonly ref: string }
    try {
      resolved = await this.resolveRef(repo, d.ref ?? undefined, defaultBranch())
    } catch (e) {
      if (e instanceof DispatchRefused) {
        await this.refuseDispatch(d, e.message)
        return "done"
      }
      throw e
    }
    const [commit, tree] = await Promise.all([
      this.github((gh) => gh.getCommit(repo, resolved.sha)),
      this.github((gh) => gh.getTree(repo, resolved.sha)),
    ])
    const ci = tree.entries.find((e) => e.path === "ci" && e.type === "tree")
    if (ci === undefined || !tree.entries.some((e) => e.path === "ci/index.ts")) {
      await this.refuseDispatch(d, `ref ${resolved.ref} has no ci/index.ts`, { installation, sha: resolved.sha })
      return "done"
    }
    const provenance = provenanceFor(resolved.ref)
    const planKey = await this.planKey(ci.sha, commit.treeSha, tree, provenance)
    const known = this.sql.exec<{ digest: string }>("select digest from plan where key = ?", planKey).toArray()[0]
    const checkOn = { headSha: resolved.sha, installationId: installation } as unknown as DeliveryEvent
    if (known === undefined) {
      await this.evaluate(planKey, deliveryId, { repository, installation, sha: resolved.sha, treeSha: commit.treeSha, ci: ci.sha, provenance, headSha: resolved.sha })
      return "waiting"
    }
    const plan = await this.plan(known.digest)
    if (resolved.ref === `refs/heads/${defaultBranch()}` && provenance === "protected") await this.refreshSchedules(plan, known.digest)
    const pipeline = plan.pipelines.find((p) => p.name === d.pipeline)
    if (pipeline === undefined) {
      await this.refuseDispatch(d, `no pipeline named ${JSON.stringify(d.pipeline)}`, { installation, sha: resolved.sha })
      return "done"
    }
    if (!hasManualTrigger(pipeline)) {
      await this.refuseDispatch(d, `pipeline ${JSON.stringify(d.pipeline)} has no Manual trigger`, { installation, sha: resolved.sha })
      return "done"
    }
    let rawInputs: unknown
    try {
      rawInputs = JSON.parse(d.inputs)
    } catch {
      await this.refuseDispatch(d, "stored inputs are not JSON", { installation, sha: resolved.sha })
      return "done"
    }
    const validated = validateInputs(pipeline.inputs, rawInputs)
    if (!validated.ok) {
      await this.refuseDispatch(d, validated.problems.map((p) => `input ${p.field}: ${p.message}`).join("; "), { installation, sha: resolved.sha })
      return "done"
    }
    const oracle = filesOracle({ tree, changed: NO_DIFF })
    const spec: RunSpec = {
      id: d.id, repository, installation, plan: known.digest, pipeline: pipeline.name,
      event: { kind: "manual", sha: resolved.sha, ref: resolved.ref, actor: "operator" },
      inputs: validated.value,
      sha: resolved.sha, ref: resolved.ref, title: `${pipeline.name} (manual)`, actor: "operator",
      provenance, definitionSha: resolved.sha, facts: planFiles(pipeline, oracle), attemptOf: null, reuseOutputs: {},
    }
    await this.enqueue(spec, pipeline)
    this.sql.exec("update dispatch set state = 'started', run = ? where id = ?", spec.id, d.id)
    await this.check(checkOn, "completed", "success", "Manual dispatch started", pipeline.name)
    return "done"
  }

  /** Same `ci/`, same declared reads, same toolchain: same plan. Without a recorded read list, the whole tree is the key. */
  private async planKey(ci: string, treeSha: string, tree: TreeListing, provenance: Provenance): Promise<string> {
    const partition = provenance === "protected" ? "protected" : "untrusted"
    const recorded = this.sql.exec<{ reads: string }>("select reads from reads where ci = ?", `${partition}:${ci}`).toArray()[0]
    const facts = recorded === undefined || tree.truncated ? treeSha
      : (JSON.parse(recorded.reads) as string[]).map((p) => `${p}=${tree.entries.find((e) => e.path === p)?.sha ?? "none"}`).join("\n")
    return sha256(["plan1", partition, ci, facts, assets.runnerDigest, assets.homeDigest].join("\n"))
  }

  private plans = new Map<string, Plan>()
  async plan(digest: string): Promise<Plan> {
    const held = this.plans.get(digest)
    if (held !== undefined) return held
    const bytes = await content.get(this.env.BUCKET, digest)
    if (bytes === null) throw new Error(`plan ${digest} is missing`)
    const { plan } = await Effect.runPromise(decodePlan(bytes))
    if (this.plans.size > 20) this.plans.clear()
    this.plans.set(digest, plan)
    return plan
  }

  // ── Evaluation ─────────────────────────────────────────────────────────────

  private async evaluate(key: string, delivery: string, what: EvalSpec): Promise<void> {
    const id = `${key.slice(0, 24)}`
    this.sql.exec("insert or ignore into waiting values(?,?)", id, delivery)
    const row = this.sql.exec<{ state: string; tries: number; at: number }>("select state, tries, at from eval where id = ?", id).toArray()[0]
    if (row !== undefined && row.state === "running" && Date.now() - row.at < EVALUATE_MILLIS) return
    const tries = (row?.tries ?? 0) + 1
    this.sql.exec("insert or replace into eval(id, key, json, state, at, tries) values(?,?,?,'running',?,?)", id, key, JSON.stringify(what), Date.now(), tries)
    const toolchain = await this.installHub().toolchain("standard-2")
    if (toolchain === null) { // retried by the alarm
      this.sql.exec("update eval set state = 'queued', tries = ? where id = ?", tries - 1, id)
      await this.sooner(Date.now() + 5_000)
      return
    }
    // An attempt runs once. The same evaluation asked for again, after a failure, is a new one.
    const name = `eval.${this.repository}.${id}.${tries}.${Date.now().toString(36)}`
    const stub = this.attempt(name)
    const git: GitGrant = { repository: this.repository, installationId: what.installation, contents: "read" }
    await stub.prepare({
      git, cacheObjects: {}, diskObjects: {},
      evaluate: { checkout: { url: `http://cf-ci.internal/git/${this.repository}`, sha: what.sha, depth: 1 }, commitMillis: FROZEN_MILLIS, seed: FROZEN_SEED },
    })
    const started = await stub.start({ attempt: name, owner: this.owner("evaluate", id), mode: "evaluate", size: "standard-2", snapshot: toolchain, internet: false, hosts: ["registry.npmjs.org"], deadlineMillis: EVALUATE_MILLIS })
    if (!started.ok && (started.kind === "full" || started.kind === "capacity" || started.kind === "rate-limited")) {
      // No machine now says nothing about the pipeline: it waits for one.
      this.sql.exec("update eval set state = 'queued', tries = ? where id = ?", tries - 1, id)
      await this.sooner(Date.now() + 2_000)
    } else if (!started.ok) await this.evalFailed(id, started.message)
  }
  private owner(kind: "base" | "evaluate", id: string): Owner { return { _tag: "Hub", hub: this.repository.toLowerCase(), kind, id } }

  private async evalFailed(id: string, reason: string): Promise<void> {
    const row = this.sql.exec<{ tries: number; json: string }>("select tries, json from eval where id = ?", id).toArray()[0]
    if (row === undefined) return
    if (row.tries < ATTEMPTS) { this.sql.exec("update eval set state = 'queued' where id = ?", id); await this.sooner(Date.now() + 3_000); return }
    await this.evalProblems(id, [{ file: "ci/index.ts", line: 1, message: `could not be evaluated: ${reason}` }])
  }
  private async evalProblems(id: string, problems: ReadonlyArray<{ file: string; line: number; message: string }>): Promise<void> {
    this.sql.exec("update eval set state = 'failed' where id = ?", id)
    for (const d of this.waiting(id)) {
      await this.check(d.event, "completed", "failure", "The pipeline is invalid", problems.map((p) => `- \`${p.file}:${p.line}\` ${p.message}`).join("\n").slice(0, 60_000), problems)
      // A dispatch whose evaluation failed is refused, not left pending: its
      // synthetic event carries no sha, so the check above is a no-op for it.
      const synthetic = d.event as unknown as { kind?: string; dispatch?: string }
      if (synthetic.kind === "manual" && typeof synthetic.dispatch === "string") {
        const row = this.sql.exec<DispatchRow>("select * from dispatch where id = ?", synthetic.dispatch).toArray()[0]
        if (row !== undefined && row.state === "pending") {
          await this.refuseDispatch(row, problems.map((p) => `${p.file}:${p.line} ${p.message}`).join("; "))
        }
      }
      this.sql.exec("update delivery set state = 'done' where id = ?", d.id)
    }
    this.sql.exec("delete from waiting where eval = ?", id)
    this.sql.exec("delete from eval where id = ?", id) // a re-run may try again
  }
  private waiting(id: string): ReadonlyArray<{ id: string; event: DeliveryEvent }> {
    return this.sql.exec<{ id: string; json: string }>("select d.id, d.json from waiting w join delivery d on d.id = w.delivery where w.eval = ?", id).toArray().map((r) => ({ id: r.id, event: JSON.parse(r.json) as DeliveryEvent }))
  }

  private async evaluated(id: string, result: { planBase64?: string; bundleBase64?: string; problems?: ReadonlyArray<{ file: string; line: number; message: string }>; reads?: ReadonlyArray<string> }): Promise<void> {
    const row = this.sql.exec<{ key: string; json: string }>("select key, json from eval where id = ?", id).toArray()[0]
    if (row === undefined) return
    const what = JSON.parse(row.json) as EvalSpec
    if (result.planBase64 === undefined || result.bundleBase64 === undefined) return this.evalProblems(id, result.problems ?? [{ file: "ci/index.ts", line: 1, message: "no plan" }])
    const bytes = Uint8Array.from(atob(result.planBase64), (c) => c.charCodeAt(0))
    const bundle = Uint8Array.from(atob(result.bundleBase64), (c) => c.charCodeAt(0))
    const decoded = await Effect.runPromiseExit(decodePlan(bytes))
    if (Exit.isFailure(decoded)) {
      const found = decoded.cause.reasons.flatMap((r) => (r._tag === "Fail" ? r.error.problems : []))
      return this.evalProblems(id, found.length > 0 ? found : [{ file: "ci/index.ts", line: 1, message: "the plan could not be read" }])
    }
    const { plan, digest } = decoded.value
    if ((await sha256(bundle)) !== plan.bundle) return this.evalProblems(id, [{ file: "ci/index.ts", line: 1, message: "bundle digest mismatch" }])
    const bad = globProblems(plan)
    if (bad.length > 0) return this.evalProblems(id, bad)
    await Promise.all([content.put(this.env.BUCKET, digest, bytes), content.put(this.env.BUCKET, plan.bundle, bundle)])
    const partition = what.provenance === "protected" ? "protected" : "untrusted"
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("insert or replace into plan values(?,?,?,?)", row.key, digest, JSON.stringify(result.reads ?? null), Date.now())
      if (result.reads !== undefined) this.sql.exec("insert or replace into reads values(?,?)", `${partition}:${what.ci}`, JSON.stringify(result.reads))
      this.sql.exec("update eval set state = 'done' where id = ?", id)
      for (const d of this.waiting(id)) this.sql.exec("update delivery set state = 'new' where id = ?", d.id)
      this.sql.exec("delete from waiting where eval = ?", id)
    })
    // The reads are known only now, so the plan is also stored under the key the next delivery will compute.
    if (result.reads !== undefined) {
      const tree = await this.github((gh) => gh.getTree(repoRef(this.repository, what.installation), what.sha))
      this.sql.exec("insert or replace into plan values(?,?,?,?)", await this.planKey(what.ci, what.treeSha, tree, what.provenance), digest, JSON.stringify(result.reads), Date.now())
    }
    await this.pump()
  }

  private async check(event: DeliveryEvent, status: "queued" | "in_progress" | "completed", conclusion: "success" | "failure" | undefined, title: string, summary: string, problems: ReadonlyArray<{ file: string; line: number; message: string }> = []): Promise<void> {
    const installation = this.installationFor(event.installationId)
    if (event.headSha === undefined || installation === undefined) return
    const input: CheckRunInput = {
      name: "cf-ci", headSha: event.headSha, externalId: `plan:${event.headSha}`, status, ...(conclusion === undefined ? {} : { conclusion }),
      output: { title, summary, annotations: problems.filter((p) => p.line > 0).slice(0, 50).map((p) => ({ path: p.file, startLine: p.line, endLine: p.line, level: "failure" as const, message: p.message })) },
    }
    const repo = repoRef(this.repository, installation)
    if (this.tokenMode) { await this.postCommitStatus(repo, input); return }
    await this.github((gh) => gh.ensureCheckRun(repo, input))
  }

  /** Every GitHub write a run makes goes through here, so one object holds one token for the repository. */
  async checkRun(installation: number, input: CheckRunInput): Promise<number> {
    const repo = repoRef(this.repository, installation)
    if (this.tokenMode) {
      await this.postCommitStatus(repo, input)
      return 0
    }
    return (await this.github((gh) => gh.ensureCheckRun(repo, input))).id
  }
  /** For the git proxy only. Never sent to a sandbox. */
  async gitToken(repository: string, installation: number, contents: "read" | "write"): Promise<string> {
    const { repo } = repoRef(repository, installation)
    return Redacted.value(await this.github((gh) => gh.installationToken({ installationId: installation, repositories: [repo], permissions: { contents } })))
  }

  // ── Runs ───────────────────────────────────────────────────────────────────

  /**
   * The RunSpec the event path and the early start share: same event fields,
   * ref, title, actor, provenance and facts. The callers differ only in the
   * id: pull_request runs hash the run key, everything else hashes the delivery.
   */
  private buildSpec(event: DeliveryEvent, a: { plan: string; provenance: Provenance; tree: TreeListing; changed: ChangedListing; installation: number; definition: string; deliveredAt?: number }, pipeline: Plan["pipelines"][number], id: string): RunSpec {
    const oracle = filesOracle({ tree: a.tree, changed: a.changed })
    const pr = event.pullRequest
    const mg = event.mergeGroup
    const fields: Record<string, Schema.Json> = {
      kind: event.kind, sha: event.headSha!, ref: event.ref ?? "", actor: event.actor.login,
      ...(event.baseSha === undefined ? {} : { baseSha: event.baseSha }),
      ...(pr === undefined ? {} : { pullRequest: { number: pr.number, title: pr.title, draft: pr.draft, labels: [...pr.labels] } }),
      ...(mg === undefined ? {} : { mergeGroup: { ...mg } }),
    }
    const defaults = validateInputs(pipeline.inputs, {}) // nobody gives a push any; a required one is Absent
    return {
      id, repository: this.repository, installation: a.installation, plan: a.plan, pipeline: pipeline.name, event: fields, inputs: defaults.ok ? defaults.value : {},
      sha: event.headSha!, ref: event.ref ?? "", title: pr?.title ?? (mg !== undefined ? `merge-queue: ${mg.baseRef.replace(/^refs\/heads\//, "")}` : event.ref ?? ""), actor: event.actor.login, provenance: a.provenance,
      definitionSha: a.definition, facts: planFiles(pipeline, oracle), attemptOf: null, reuseOutputs: {},
      ...(a.deliveredAt === undefined ? {} : { deliveredAt: a.deliveredAt }),
    }
  }

  private async startRuns(event: DeliveryEvent, a: { plan: Plan; digest: string; provenance: Provenance; tree: TreeListing; changed: ChangedListing; installation: number; definition: string }): Promise<void> {
    const oracle = filesOracle({ tree: a.tree, changed: a.changed })
    const deliveredAt = this.sql.exec<{ at: number }>("select at from delivery where id = ?", event.deliveryId).toArray()[0]?.at
    let started = 0
    for (const pipeline of a.plan.pipelines) {
      if (!triggered(pipeline, event, a.changed)) continue
      const id = event.kind === "pull_request" && config().earlyStart
        ? await pullRequestRunId(this.repository, pullRequestRunKey(event, pipeline.name, factsDigestInput(pipeline, event, planFiles(pipeline, oracle))))
        : (await sha256(`${this.repository}\n${event.deliveryId}\n${pipeline.name}`)).slice(0, 20)
      await this.enqueue(this.buildSpec(event, { plan: a.digest, provenance: a.provenance, tree: a.tree, changed: a.changed, installation: a.installation, definition: a.definition, ...(deliveredAt === undefined ? {} : { deliveredAt }) }, pipeline, id), pipeline)
      if (event.kind === "merge_group" && event.headSha !== undefined) {
        this.sql.exec(
          "insert or replace into merge_queue(head_sha, base_ref, base_sha, queue_ref, run_id, status, created_at) values(?,?,?,?,?,?,?)",
          event.headSha, event.mergeGroup?.baseRef ?? "", event.baseSha ?? "", event.ref ?? "", id, "running", Date.now(),
        )
      }
      started++
    }
    await this.check(event, "completed", "success", started === 1 ? "1 pipeline started" : `${started} pipelines started`, a.plan.pipelines.map((p) => `- ${p.name}`).join("\n"))
  }

  /**
   * Starts the harmless pipelines before their synchronize arrives. Only
   * pipelines reading nothing the stored row could get wrong (earlyAllowed);
   * the event adopts them by id and replaces or drops the rest. Keys are
   * recorded for every triggered pipeline, started only for the enqueued ones.
   */
  private async startEarly(push: DeliveryEvent, row: PullRequestRow, plan: Plan, digest: string, a: { tree: TreeListing; changed: ChangedListing; installation: number }): Promise<void> {
    if (push.headSha === undefined) return
    const event = synthesize(push, row)
    const oracle = filesOracle({ tree: a.tree, changed: a.changed })
    const keys: Record<string, string> = {}
    const started: Record<string, string> = {}
    const runs: Array<{ readonly spec: RunSpec; readonly pipeline: Plan["pipelines"][number] }> = []
    for (const pipeline of plan.pipelines) {
      if (!triggered(pipeline, event, a.changed)) continue
      const key = pullRequestRunKey(event, pipeline.name, factsDigestInput(pipeline, event, planFiles(pipeline, oracle)))
      keys[pipeline.name] = key
      if (!earlyAllowed(pipeline)) continue
      const spec = this.buildSpec(event, { plan: digest, provenance: "member", tree: a.tree, changed: a.changed, installation: a.installation, definition: push.headSha }, pipeline, await pullRequestRunId(this.repository, key))
      runs.push({ spec, pipeline })
      started[pipeline.name] = spec.id
    }
    // Written first: a run the event would replace must be known by name, whatever happens in between.
    const at = this.sql.exec<{ at: number }>("select at from delivery where id = ?", push.deliveryId).toArray()[0]?.at ?? Date.now()
    this.sql.exec("insert or replace into early(sha, number, at, reason, keys, confirmed, confirmedAt, started) values(?,?,?,?,?,null,null,?)", push.headSha, row.number, at, "early", JSON.stringify(keys), JSON.stringify(started))
    for (const r of runs) await this.enqueue(r.spec, r.pipeline)
  }

  /**
   * Records what the early start would have done for this push, without
   * starting anything. Runs in waitUntil and never throws, so a failure here
   * can never affect the delivery. The hot path pays no extra GitHub reads:
   * the tree is already in hand and only one compare call goes out. Only runs
   * with the early start switched off.
   */
  private async shadowEarly(push: DeliveryEvent, a: { plan: Plan; planKey: string; provenance: Provenance; tree: TreeListing; treeSha: string; ciSha: string; installation: number }): Promise<void> {
    try {
      if (push.ref === undefined || !push.ref.startsWith("refs/heads/") || push.headSha === undefined) return
      const sha = push.headSha
      const rows = this.sql.exec<{ json: string }>("select json from pr where headRef = ? and open = 1", push.ref).toArray().map((r) => JSON.parse(r.json) as PullRequestRow)
      const said = standIn(push, rows, { protectedBranches: config().protectedBranches, memberDefinition: config().policy.definition(a.provenance) })
      const at = this.sql.exec<{ at: number }>("select at from delivery where id = ?", push.deliveryId).toArray()[0]?.at ?? Date.now()
      if (said._tag === "No") {
        // No pull request to confirm, a protected branch, or a tag: nothing a synchronize could confirm.
        if (said.reason === "no-open-pr" || said.reason === "protected" || said.reason === "not-a-branch") return
        for (const row of rows) {
          this.sql.exec("insert or ignore into early(sha, number, at, reason, keys, confirmed, confirmedAt) values(?,?,?,?,?,null,null)", sha, row.number, at, said.reason, "{}")
        }
        return
      }
      const row = said.row
      // The plan must be the one the pull_request event would use. A member
      // push and its synchronize share the key: same head commit, tree and
      // partition. Anything else means the event would evaluate another plan.
      const eventKey = await this.planKey(a.ciSha, a.treeSha, a.tree, "member")
      let plan = a.plan
      if (eventKey !== a.planKey) {
        const other = this.sql.exec<{ digest: string }>("select digest from plan where key = ?", eventKey).toArray()[0]
        if (other === undefined) {
          this.sql.exec("insert or ignore into early(sha, number, at, reason, keys, confirmed, confirmedAt) values(?,?,?,?,?,null,null)", sha, row.number, at, "plan-unknown", "{}")
          return
        }
        plan = await this.plan(other.digest)
      }
      const event = synthesize(push, row)
      let changed: ChangedListing
      try {
        // compareFiles, not pullRequestFiles: the pulls list is measured stale right after a push.
        changed = await this.github((gh) => gh.compareFiles(repoRef(this.repository, a.installation), row.baseRef, sha))
      } catch {
        this.sql.exec("insert or ignore into early(sha, number, at, reason, keys, confirmed, confirmedAt) values(?,?,?,?,?,null,null)", sha, row.number, at, "compare-failed", "{}")
        return
      }
      const oracle = filesOracle({ tree: a.tree, changed })
      const keys: Record<string, string> = {}
      for (const pipeline of plan.pipelines) {
        if (!triggered(pipeline, event, changed)) continue
        keys[pipeline.name] = pullRequestRunKey(event, pipeline.name, factsDigestInput(pipeline, event, planFiles(pipeline, oracle)))
      }
      this.sql.exec("insert or ignore into early(sha, number, at, reason, keys, confirmed, confirmedAt) values(?,?,?,?,?,null,null)", sha, row.number, at, "yes", JSON.stringify(keys))
    } catch (e) {
      console.error("early shadow failed", message(e))
    }
  }

  /**
   * What the synchronize event says about the early keys: same keys adopt,
   * changed keys replace, the rest drop or start — plus, for every replace,
   * which fact values differed. DB-only: the event already ran. Returns the
   * decision, so the caller can cancel the replaced and dropped early runs
   * after its own runs are enqueued.
   */
  private confirmEarly(event: DeliveryEvent, plan: Plan, tree: TreeListing, changed: ChangedListing): ReturnType<typeof confirm> {
    const pr = event.pullRequest
    const sha = event.headSha
    if (pr === undefined || sha === undefined) return { adopt: [], replace: [], drop: [], start: [] }
    const oracle = filesOracle({ tree, changed })
    const eventKeys: Record<string, string> = {}
    for (const pipeline of plan.pipelines) {
      if (!triggered(pipeline, event, changed)) continue
      eventKeys[pipeline.name] = pullRequestRunKey(event, pipeline.name, factsDigestInput(pipeline, event, planFiles(pipeline, oracle)))
    }
    const stored = this.sql.exec<{ keys: string }>("select keys from early where sha = ? and number = ?", sha, pr.number).toArray()[0]
    if (stored === undefined) {
      this.sql.exec("insert into early(sha, number, at, reason, keys, confirmed, confirmedAt) values(?,?,?,?,?,?,?)", sha, pr.number, Date.now(), "", "{}", JSON.stringify({ none: true }), Date.now())
      return confirm({}, eventKeys)
    }
    const earlyKeys = JSON.parse(stored.keys) as Record<string, string>
    const decision = confirm(earlyKeys, eventKeys)
    const facts: Record<string, Record<string, readonly [unknown, unknown]>> = {}
    for (const pipeline of decision.replace) facts[pipeline] = factDiff(earlyKeys[pipeline] ?? "", eventKeys[pipeline] ?? "")
    const confirmed: EarlyConfirmation = { ...decision, facts }
    this.sql.exec("update early set confirmed = ?, confirmedAt = ? where sha = ? and number = ?", JSON.stringify(confirmed), Date.now(), sha, pr.number)
    return decision
  }

  /** One in-memory chain per concurrency group: enqueues and promotions of a
   *  group run one at a time. A rejection never breaks the chain, and the entry
   *  is removed once nobody waits, so idle groups hold nothing. */
  private groupChains = new Map<string, Promise<void>>()
  private async withGroup<T>(group: string, fn: () => Promise<T> | T): Promise<T> {
    const prev = this.groupChains.get(group) ?? Promise.resolve()
    let release: () => void = () => {}
    const mine = new Promise<void>((resolve) => { release = resolve })
    const tail = prev.catch(() => {}).then(() => mine)
    this.groupChains.set(group, tail)
    await prev.catch(() => {})
    try {
      return await fn()
    } finally {
      release()
      if (this.groupChains.get(group) === tail) this.groupChains.delete(group)
    }
  }

  /** The concurrency group a spec belongs to. Computed before any chain is
   *  taken: it reads only the spec, never the database. */
  private groupFor(pipeline: Plan["pipelines"][number], spec: RunSpec): string {
    const c = pipeline.concurrency
    if (c === undefined) return `${pipeline.name}\n${spec.id}`
    const value = evaluate(c.group, { event: spec.event, inputs: spec.inputs, outputs: () => undefined, statuses: () => undefined, files: spec.facts === undefined ? noFiles : factsOracle(spec.facts), timings: () => ({}) })
    return value._tag === "Value" ? `${pipeline.name}\n${JSON.stringify(value.value)}` : `${pipeline.name}\n${spec.id}`
  }

  private async enqueue(spec: RunSpec, pipeline: Plan["pipelines"][number]): Promise<void> {
    const group = this.groupFor(pipeline, spec)
    const asked = new Set<string>()
    for (;;) {
      const cancels = await this.withGroup(group, async () => {
        // Said again after a lost reply. It must not cancel the runs of its group that came after it.
        const known = this.sql.exec<{ state: string; spec: string }>("select state, spec from run where id = ?", spec.id).toArray()[0]
        if (known !== undefined) {
          if (known.state === "active") await this.runStub(spec.id).begin(JSON.parse(known.spec) as RunSpec)
          return []
        }
        const c = pipeline.concurrency
        const busy = c === undefined ? [] : this.sql.exec<{ id: string; state: string }>("select id, state from run where grp = ? and state in ('queued','active') and id != ?", group, spec.id).toArray()
        const over = c?.whenBusy === "cancel-running" ? busy : c?.whenBusy === "replace-queued" ? busy.filter((b) => b.state === "queued") : []
        const cancels = over.filter((b) => !asked.has(b.id)).map((b) => b.id)
        if (cancels.length > 0) return cancels
        // A run that was asked to stop still reads as busy until it says so. It does not hold up the one that replaces it.
        const start = c?.whenBusy === "cancel-running" || !busy.some((b) => b.state === "active")
        this.sql.exec("insert or ignore into run(id, at, pipeline, grp, state, summary, spec) values(?,?,?,?,?,?,?)", spec.id, Date.now(), pipeline.name, group, start ? "active" : "queued", JSON.stringify({ status: "queued" }), JSON.stringify(spec))
        if (start) await this.runStub(spec.id).begin(spec)
        else await this.runStub(spec.id).hold(spec)
        return []
      })
      if (cancels.length === 0) return
      // Outside the chain: a run that never began answers its cancel only after runChanged, which takes this same chain.
      // Then look again: another run of the group may have come in meanwhile, and the newest wins.
      for (const id of cancels) { asked.add(id); await this.cancel(id, spec.actor) }
    }
  }

  /** Called by a run as it changes. Frees the next queued run of its group when this one ends. */
  async runChanged(id: string, summary: Schema.Json, done: boolean): Promise<void> {
    this.sql.exec("update run set summary = ?, state = case when ? then 'done' else state end where id = ?", JSON.stringify(summary), done ? 1 : 0, id)
    if (!done) return
    const runStatus = typeof summary === "object" && summary !== null && !Array.isArray(summary) ? (summary as { status?: string }).status : undefined
    if (runStatus !== undefined) {
      const mqStatus: MergeQueueEntryStatus =
        runStatus === "success" ? "passed" : runStatus === "cancelled" ? "cancelled" : "failed"
      this.sql.exec("update merge_queue set status = ? where run_id = ? and status != 'destroyed'", mqStatus, id)
    }
    const group = this.sql.exec<{ grp: string }>("select grp from run where id = ?", id).toArray()[0]?.grp
    if (group !== undefined) {
      // The same chain enqueue uses, so a promotion and an enqueue of one
      // group cannot interleave. Held only across begin(), which never waits
      // for runChanged (run.ts begin returns after setAlarm; admit and publish
      // run in waitUntil), so this cannot deadlock with it.
      await this.withGroup(group, async () => {
        const busy = this.sql.exec<{ n: number }>("select count(*) as n from run where grp = ? and state = 'active'", group).one().n
        if (busy === 0) {
          const next = this.sql.exec<{ id: string; spec: string }>("select id, spec from run where grp = ? and state = 'queued' order by at limit 1", group).toArray()[0]
          if (next !== undefined) {
            this.sql.exec("update run set state = 'active' where id = ?", next.id)
            await this.runStub(next.id).begin(JSON.parse(next.spec) as RunSpec)
          }
        }
      })
    }
    // Awaited, not fire-and-forget, and after the chain is released: a
    // subscriber can hash to this same group. subscriber ids are deterministic, so a Run
    // that republishes after a hub crash replays this idempotently instead of
    // starting subscribers twice.
    await this.fireSubscribers(id)
  }

  /**
   * Pipeline triggers: when a run ends, start every subscriber that listed its
   * pipeline with this conclusion. Subscribers run at the same sha and ref with
   * the same provenance, definition and plan; loops stop at depth 5, recorded
   * in the event. A rejected or still-running parent fires nothing.
   */
  private async fireSubscribers(parentId: string): Promise<void> {
    const row = this.sql.exec<{ spec: string; summary: string }>("select spec, summary from run where id = ?", parentId).toArray()[0]
    if (row === undefined) return
    const parent = JSON.parse(row.spec) as RunSpec
    const status = (JSON.parse(row.summary) as { status?: string }).status
    if (status !== "success" && status !== "failure" && status !== "cancelled") return
    const plan = await this.plan(parent.plan)
    const subscribers = pipelineSubscriptions(plan, parent.pipeline).filter((s) => conclusionFires(s.conclusions, status) && pipelineDepth(parent.event) < 5)
    if (subscribers.length === 0) return
    const oracle = filesOracle({ tree: await this.github((gh) => gh.getTree(repoRef(this.repository, parent.installation), parent.sha)), changed: NO_DIFF })
    for (const sub of subscribers) {
      const depth = pipelineDepth(parent.event) + 1
      const child = plan.pipelines.find((p) => p.name === sub.pipeline)
      if (child === undefined) continue
      const inputs = validateInputs(child.inputs, {})
      if (!inputs.ok) { console.error("subscriber skipped", sub.pipeline, inputs.problems.map((p) => p.field).join()); continue }
      const id = (await sha256(`pipeline\n${parentId}\n${sub.pipeline}`)).slice(0, 20)
      const spec: RunSpec = {
        ...parent,
        id, pipeline: sub.pipeline,
        inputs: inputs.value, facts: planFiles(child, oracle),
        event: { ...parent.event, kind: "pipeline", pipeline: { parent: parentId, depth, conclusion: status } },
        attemptOf: null, reuseOutputs: {},
      }
      await this.enqueue(spec, child)
    }
  }

  // ── Schedules and webhooks ───────────────────────────────────────────────────

  /**
   * Replaces the repository's schedules with the default branch plan's. Called
   * whenever a push to the default branch evaluates, so removing a schedule
   * from the plan stops it. Invalid entries are skipped: evaluation already
   * refused the plan, so they cannot happen, and a refresh must not fail a push.
   */
  private async refreshSchedules(plan: Plan, digest: string): Promise<void> {
    const now = Date.now()
    const rows: Array<{ pipeline: string; cron: string; zone: string; next: number }> = []
    // An unchanged schedule keeps its time, so a push cannot swallow a fire that is due.
    const held = new Map(this.sql.exec<ScheduleRow>("select * from schedule").toArray().map((r) => [JSON.stringify([r.pipeline, r.cron, r.zone]), r.next]))
    for (const entry of scheduleEntries(plan)) {
      try {
        rows.push({ pipeline: entry.pipeline, cron: entry.cron, zone: entry.timeZone, next: held.get(JSON.stringify([entry.pipeline, entry.cron, entry.timeZone])) ?? nextCron(entry.cron, entry.timeZone, now) })
      } catch (e) {
        console.error("schedule skipped", entry.pipeline, entry.cron, message(e))
      }
    }
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("delete from schedule")
      for (const r of rows) {
        this.sql.exec("insert or replace into schedule(pipeline, cron, zone, next, digest, failures) values(?,?,?,?,?,0)", r.pipeline, r.cron, r.zone, r.next, digest)
      }
    })
    this.ctx.storage.kv.put("defaultPlan", { digest })
    await this.arm()
  }

  /** The schedules the console lists. */
  schedules(): ReadonlyArray<{ readonly repository: string; readonly pipeline: string; readonly cron: string; readonly timeZone: string; readonly next: number }> {
    return this.sql.exec<ScheduleRow>("select * from schedule order by next").toArray().map((r) => ({
      repository: this.repository, pipeline: r.pipeline, cron: r.cron, timeZone: r.zone, next: r.next,
    }))
  }

  /** Fires every due schedule once. A missed fire while the control plane was
   *  down runs once, not many: the run is idempotent by (pipeline, cron,
   *  scheduled time), and the next fire is computed from now. */
  private async fireDueSchedules(): Promise<void> {
    const now = Date.now()
    const due = this.sql.exec<ScheduleRow>("select * from schedule order by next").toArray().filter((s) => retryAt(s) <= now)
    for (const row of due) {
      try {
        await this.fireSchedule(row)
        this.sql.exec("update schedule set next = ?, failures = 0 where pipeline = ? and cron = ? and zone = ?", nextCron(row.cron, row.zone, now), row.pipeline, row.cron, row.zone)
      } catch (e) {
        this.sql.exec("update schedule set failures = failures + 1 where pipeline = ? and cron = ? and zone = ?", row.pipeline, row.cron, row.zone)
        console.error("schedule fire failed", row.pipeline, row.cron, message(e))
      }
    }
  }

  private async fireSchedule(row: ScheduleRow): Promise<void> {
    const repository = this.repository
    const installation = this.storedInstallation()
    if (installation === undefined) throw new Error("no GitHub installation recorded yet")
    const repo = repoRef(repository, installation)
    const ref = `refs/heads/${defaultBranch()}`
    const head = await this.github((gh) => gh.getRef(repo, `heads/${defaultBranch()}`))
    const tree = await this.github((gh) => gh.getTree(repo, head.sha))
    const plan = await this.plan(row.digest)
    const pipeline = plan.pipelines.find((p) => p.name === row.pipeline)
    if (pipeline === undefined) {
      // The pipeline is gone without a refresh noticing: stop this schedule.
      this.sql.exec("delete from schedule where pipeline = ? and cron = ? and zone = ?", row.pipeline, row.cron, row.zone)
      return
    }
    const validated = validateInputs(pipeline.inputs, {})
    if (!validated.ok) throw new Error(validated.problems.map((p) => `input ${p.field}: ${p.message}`).join("; "))
    const id = (await sha256(`schedule\n${repository}\n${row.pipeline}\n${row.cron}\n${row.zone}\n${row.next}`)).slice(0, 20)
    const oracle = filesOracle({ tree, changed: NO_DIFF })
    const spec: RunSpec = {
      id, repository, installation, plan: row.digest, pipeline: pipeline.name,
      event: { kind: "schedule", sha: head.sha, ref, actor: "schedule", schedule: { pipeline: row.pipeline, cron: row.cron, timeZone: row.zone, at: row.next } },
      inputs: validated.value,
      sha: head.sha, ref, title: `${pipeline.name} (schedule ${row.cron})`, actor: "schedule",
      provenance: provenanceFor(ref), definitionSha: head.sha, facts: planFiles(pipeline, oracle), attemptOf: null, reuseOutputs: {},
    }
    await this.enqueue(spec, pipeline)
  }

  /** The operator-readable secret for one hook. Bound to the repository and hook. */
  async hookSecret(repository: string, hook: string): Promise<string> {
    return hookSecret(this.env.SIGNING_KEY, repository.toLowerCase(), hook)
  }

  /**
   * Runs the pipelines listening for `hook`, on the default branch head. A
   * repeated signature returns the same run without starting anything new. The
   * body is data for `inputs`: it can never name a ref, an image or a secret.
   */
  async webhook(o: { readonly repository: string; readonly hook: string; readonly inputs: Record<string, unknown>; readonly signature: string }): Promise<{ readonly ok: true; readonly id: string } | { readonly ok: false; readonly status: number; readonly message: string }> {
    const repository = this.repository !== "" ? this.repository : o.repository
    if (o.repository.toLowerCase() !== repository.toLowerCase()) return { ok: false, status: 404, message: "repository not configured" }
    const held = this.sql.exec<HookRow>("select * from hook where id = ?", o.signature).toArray()[0]
    if (held !== undefined) {
      return held.state === "done" && held.run !== null
        ? { ok: true, id: held.run }
        : { ok: false, status: held.state === "refused" ? 400 : 503, message: held.reason ?? "hook replayed" }
    }
    const refuse = (status: number, messageText: string): { readonly ok: false; readonly status: number; readonly message: string } => {
      if (status < 500) this.sql.exec("insert or replace into hook values(?,?,'refused',null,?)", o.signature, Date.now(), messageText.slice(0, 500))
      return { ok: false, status, message: messageText }
    }
    const installation = this.storedInstallation()
    if (installation === undefined) return refuse(503, "no GitHub installation recorded yet; retry after a push or pull request delivery")
    const stored = this.ctx.storage.kv.get<{ digest: string }>("defaultPlan")
    if (stored === undefined) return refuse(503, "the default branch has no evaluated plan yet; push to it first")
    let plan: Plan
    try {
      plan = await this.plan(stored.digest)
    } catch {
      return refuse(503, "the default branch plan is not available; push to it first")
    }
    const pipelines = plan.pipelines.filter((p) => webhookNames(p).includes(o.hook))
    if (pipelines.length === 0) return refuse(404, `no pipeline listens for webhook ${JSON.stringify(o.hook)}`)
    const validated = new Map<string, Record<string, Schema.Json>>()
    for (const pipeline of pipelines) {
      const result = validateInputs(pipeline.inputs, o.inputs)
      if (!result.ok) {
        return refuse(400, result.problems.map((p) => `input ${p.field}: ${p.message}`).join("; "))
      }
      validated.set(pipeline.name, result.value)
    }
    const repo = repoRef(repository, installation)
    const ref = `refs/heads/${defaultBranch()}`
    let head: { sha: string }
    let tree: TreeListing
    try {
      head = await this.github((gh) => gh.getRef(repo, `heads/${defaultBranch()}`))
      tree = await this.github((gh) => gh.getTree(repo, head.sha))
    } catch (e) {
      return refuse(503, `the default branch head could not be read: ${message(e)}`)
    }
    const oracle = filesOracle({ tree, changed: NO_DIFF })
    let first = ""
    for (const pipeline of pipelines) {
      const id = (await sha256(`webhook\n${repository}\n${o.hook}\n${o.signature}\n${pipeline.name}`)).slice(0, 20)
      if (first === "") first = id
      const spec: RunSpec = {
        id, repository, installation, plan: stored.digest, pipeline: pipeline.name,
        event: { kind: "webhook", sha: head.sha, ref, actor: o.hook },
        inputs: validated.get(pipeline.name) ?? {},
        sha: head.sha, ref, title: `${pipeline.name} (webhook ${o.hook})`, actor: o.hook,
        provenance: provenanceFor(ref), definitionSha: head.sha, facts: planFiles(pipeline, oracle), attemptOf: null, reuseOutputs: {},
      }
      await this.enqueue(spec, pipeline)
    }
    this.sql.exec("insert or replace into hook values(?,?,'done',?,null)", o.signature, Date.now(), first)
    this.sql.exec("insert or ignore into delivery(id, at, state, json) values(?,?,'done',?)", `hook:${o.signature.slice(0, 32)}`, Date.now(), JSON.stringify({ kind: "webhook", hook: o.hook, run: first }))
    return { ok: true, id: first }
  }

  private async cancelGroup(match: (s: RunSpec) => boolean): Promise<void> {
    for (const r of this.sql.exec<{ id: string; spec: string }>("select id, spec from run where state in ('queued','active')").toArray()) {
      if (match(JSON.parse(r.spec) as RunSpec)) await this.cancel(r.id, "github")
    }
  }
  async cancel(id: string, by: string): Promise<void> {
    const row = this.sql.exec<{ state: string }>("select state from run where id = ?", id).toArray()[0]
    if (row === undefined || row.state === "done") return
    await this.runStub(id).cancel(by)
  }

  async rerun(id: string, only: "failed" | "all", by: string): Promise<string | null> {
    const row = this.sql.exec<{ spec: string; state: string }>("select spec, state from run where id = ?", id).toArray()[0]
    if (row === undefined) return null
    const old = JSON.parse(row.spec) as RunSpec
    const keep = only === "failed" ? await this.runStub(id).succeeded() : {}
    const next: RunSpec = { ...old, id: (await sha256(`${id}\nrerun\n${Date.now()}`)).slice(0, 20), actor: by, attemptOf: id, reuseOutputs: keep }
    const plan = await this.plan(old.plan)
    const pipeline = plan.pipelines.find((p) => p.name === old.pipeline)
    if (pipeline === undefined) return null
    if (row.state !== "done") await this.cancel(id, by)
    await this.enqueue(next, pipeline)
    return next.id
  }

  /** The last 50 early-start rows, newest first, for the operator console. */
  earlyList(): ReadonlyArray<{ readonly sha: string; readonly number: number; readonly at: number; readonly reason: string; readonly keys: unknown; readonly started: unknown; readonly confirmed: unknown; readonly confirmedAt: number | null }> {
    return this.sql.exec<{ sha: string; number: number; at: number; reason: string; keys: string; started: string | null; confirmed: string | null; confirmedAt: number | null }>("select sha, number, at, reason, keys, started, confirmed, confirmedAt from early order by at desc, rowid desc limit 50").toArray().map((r) => ({
      sha: r.sha, number: r.number, at: r.at, reason: r.reason,
      keys: JSON.parse(r.keys) as unknown,
      started: r.started === null ? null : JSON.parse(r.started) as unknown,
      confirmed: r.confirmed === null ? null : JSON.parse(r.confirmed) as unknown,
      confirmedAt: r.confirmedAt,
    }))
  }

  list(limit: number, before: string | null): ReadonlyArray<{ readonly at: number; readonly summary: Schema.Json }> {
    const at = before === null ? Number.MAX_SAFE_INTEGER : (this.sql.exec<{ at: number }>("select at from run where id = ?", before).toArray()[0]?.at ?? 0)
    return this.sql.exec<{ at: number; summary: string }>("select at, summary from run where at < ? order by at desc limit ?", at, Math.min(limit, 100)).toArray().map((r) => ({ at: r.at, summary: JSON.parse(r.summary) as Schema.Json }))
  }

  // ── Locks of run-once jobs ─────────────────────────────────────────────────
  // One holder, then a queue. A grant is recorded before its Run hears of it, and is told until the Run answers: a Run
  // that did not answer may have heard, so its grant is never given to another.

  async acquireLock(name: string, holder: string, run: string, instance: InstanceKey): Promise<boolean> {
    const held = this.sql.exec<{ holder: string }>("select holder from held where name = ?", name).toArray()[0]
    if (held !== undefined) {
      if (held.holder !== holder) this.sql.exec("insert or ignore into lockwait values(?,?,?,?,?)", name, holder, run, JSON.stringify(instance), Date.now())
      return held.holder === holder
    }
    this.sql.exec("insert into held values(?,?,?,?,1)", name, holder, run, JSON.stringify(instance))
    return true
  }
  async releaseLock(name: string, holder: string): Promise<void> {
    const now = Date.now()
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("delete from lockwait where name = ? and holder = ?", name, holder)
      this.sql.exec("delete from held where name = ? and holder = ?", name, holder)
      const nextWaiter = this.sql.exec<{ holder: string; at: number }>("select holder, at from lockwait where name = ? order by at, rowid limit 1", name).toArray()[0]
      this.sql.exec("insert or ignore into held select name, holder, run, instance, 0 from lockwait where name = ? order by at, rowid limit 1", name)
      this.sql.exec("delete from lockwait where name = ? and holder = (select holder from held where name = ?)", name, name)
      if (nextWaiter !== undefined) {
        this.sql.exec("insert into wait_history(reason, wait_ms, at) values('lock',?,?)", Math.max(0, now - nextWaiter.at), now)
      }
    })
    await this.tellLocks()
  }
  private async tellLocks(): Promise<void> {
    for (const g of this.sql.exec<{ name: string; holder: string; run: string; instance: string }>("select name, holder, run, instance from held where told = 0").toArray()) {
      try {
        const wanted = await this.runStub(g.run).lockGranted(JSON.parse(g.instance) as InstanceKey)
        this.sql.exec("update held set told = 1 where name = ? and holder = ?", g.name, g.holder)
        // Cancelled while it waited: nobody else will ever give this grant back.
        if (!wanted) await this.releaseLock(g.name, g.holder)
      } catch (e) {
        console.error("lock not told", g.name, message(e))
        await this.sooner(Date.now() + 5_000)
      }
    }
  }

  // ── What a deploy asks GitHub. Every answer is fresh; what is not known is thrown and asked again. ─────────────

  private repo(repository?: string) {
    if (this.repository === "" && repository !== undefined && repository !== "") {
      this.ctx.storage.kv.put("repository", repository)
    }
    const installation = this.storedInstallation()
    if (installation === undefined) throw new Error("no GitHub delivery has come from this repository yet")
    return repoRef(this.repository || repository || "", installation)
  }
  /** Whether GitHub says a protected branch of this install contains the commit. */
  async protectedCommit(sha: string): Promise<boolean> {
    for (const branch of config().protectedBranches) {
      const head = await this.github((gh) => gh.getRef(this.repo(), `heads/${branch}`)).catch((e: unknown) => { if (tagOf(e) === "NotFound") return undefined; throw e })
      if (head !== undefined && (head.sha === sha || await this.github((gh) => gh.contains(this.repo(), head.sha, sha)))) return true
    }
    return false
  }
  /** Null when there is no such commit, branch or tag. */
  async commitOf(ref: string): Promise<string | null> {
    return this.github((gh) => gh.commitOf(this.repo(), ref)).catch((e: unknown) => { if (["NotFound", "ScopeInvalid", "Rejected"].includes(tagOf(e))) return null; throw e })
  }
  async environment(name: string, ref: string): Promise<EnvironmentFacts> {
    try {
      const branch = /^refs\/heads\/(.+)$/.exec(ref)?.[1]
      const [environment, branchProtected] = await Promise.all([
        this.github((gh) => gh.getEnvironment(this.repo(), name)),
        branch === undefined ? false : this.github((gh) => gh.protection(this.repo(), branch)).then((p) => p.protected, (e: unknown) => { if (["NotFound", "UnknownRuleKind", "Forbidden"].includes(tagOf(e))) return false; throw e }),
      ])
      return { _tag: "Found", environment, branchProtected }
    } catch (e) {
      if (tagOf(e) === "NotFound") return { _tag: "Missing" }
      if (tagOf(e) === "Forbidden" || tagOf(e) === "Rejected") return { _tag: "Forbidden", message: `${message(e)} (it needs Environments and Actions: read)` }
      throw e
    }
  }
  /** The reviewers among `teams` that this person is in. Asked when they press the button. */
  async teamsOf(login: string, teams: ReadonlyArray<string>): Promise<ReadonlyArray<string>> {
    const org = this.repository.split("/")[0] ?? ""
    const found = await Promise.all(teams.map(async (t) => ((await this.github((gh) => gh.teamMembership(this.repo(), org, t, login))).member ? [t] : [])))
    return found.flat()
  }
  async mayWrite(login: string): Promise<boolean> {
    const p = await this.github((gh) => gh.collaboratorPermission(this.repo(), login)).catch((e: unknown) => { if (tagOf(e) === "NotFound") return undefined; throw e })
    return p !== undefined && ["admin", "maintain", "write"].includes(p.permission)
  }
  /** The deployment of this instance, made once. A lost reply is found again by what it carries. */
  async deployment(o: { readonly sha: string; readonly environment: string; readonly requires: ReadonlyArray<string>; readonly key: DeploymentKey }): Promise<{ readonly ok: true; readonly id: number } | { readonly ok: false; readonly reason: string }> {
    try {
      const own = findOwnDeployment(await this.github((gh) => gh.listDeployments(this.repo(), { sha: o.sha, environment: o.environment })), o.key)
      if (own !== undefined) return { ok: true, id: own.id }
      return { ok: true, id: (await this.github((gh) => gh.createDeployment(this.repo(), { ref: o.sha, environment: o.environment, requiredContexts: o.requires, key: o.key }))).id }
    } catch (e) {
      if (["DeploymentConflict", "DeploymentUnprocessable", "Forbidden", "Rejected", "NotFound"].includes(tagOf(e))) return { ok: false, reason: `GitHub refused the deployment: ${message(e)}` }
      throw e
    }
  }
  async environmentSecretNames(environment: string, repository?: string): Promise<ReadonlyArray<{ readonly name: string; readonly updatedAt: string }>> {
    return (await this.github((gh) => gh.listEnvironmentSecretNames(this.repo(repository), environment))).secrets
  }
  async deploymentStatus(id: number, status: DeploymentStatusInput): Promise<void> {
    await this.github((gh) => gh.createDeploymentStatus(this.repo(), id, status))
  }

  // ── Bases ──────────────────────────────────────────────────────────────────

  private readonly toolchains = new Map<Size, { readonly at: number; readonly snapshot: string }>()
  private async knownToolchain(size: Size): Promise<string | null> {
    const held = this.toolchains.get(size)
    if (held !== undefined && Date.now() - held.at < 300_000) return held.snapshot
    const snapshot = await this.installHub().toolchain(size)
    if (snapshot !== null) this.toolchains.set(size, { at: Date.now(), snapshot })
    return snapshot
  }
  async base(q: BaseQuery): Promise<BaseAnswer> {
    const now = Date.now()
    const restRow = this.sql.exec<{ until: number; failures: number }>("select until, failures from rest where size = ?", q.size).toArray()[0]
    const restExtra = { ...(restRow !== undefined && restRow.until > now ? { restingUntil: restRow.until } : {}), ...(restRow !== undefined && restRow.failures > 0 ? { restFailures: restRow.failures } : {}) }
    const toolchain = await this.knownToolchain(q.size)
    if (toolchain === null) return { snapshot: null, ready: false, restored: false, build: null, ...restExtra }
    if (q.name === "") return { snapshot: toolchain, ready: true, restored: false, build: null, ...restExtra }
    const fresh = Date.now() - BASE_IDLE_MILLIS
    const key = await this.baseKey(q.key)
    for (const scope of q.read) {
      const hit = this.sql.exec<BaseRow>("select * from base where name = ? and key = ? and scope = ? and size = ? and state = 'ready' and coalesce(used, created) > ? order by created desc limit 1", q.name, key, scope, q.size, fresh).toArray()[0]
      if (hit !== undefined) { this.used(hit.id, "hit"); return { snapshot: hit.snapshot, ready: true, restored: true, build: null, ...restExtra } }
    }
    let build: string | null = null
    if (q.write !== null) {
      const id = (await sha256([q.name, key, q.write, q.size].join("\n"))).slice(0, 24)
      const row = this.sql.exec<BaseRow>("select * from base where id = ?", id).toArray()[0]
      const stale = row !== undefined && (row.state === "building" || row.state === "priming") && Date.now() - row.created > BUILD_MILLIS + 10 * 60_000
      const rested = row !== undefined && Date.now() - row.created > 3_600_000 // what made it fail may be over
      if (row === undefined || ((row.state === "failed" || row.state === "ready" || row.state === "expired" || stale) && (row.tries < ATTEMPTS || rested))) {
        this.sql.exec("insert or replace into base(id, name, key, scope, size, state, created, tries) values(?,?,?,?,?,'building',?,?)", id, q.name, key, q.write, q.size, Date.now(), rested ? 1 : (row?.tries ?? 0) + 1)
        build = id
      }
    }
    for (const scope of q.read) {
      const near = this.sql.exec<BaseRow>("select * from base where name = ? and scope = ? and size = ? and state = 'ready' and coalesce(used, created) > ? order by created desc limit 1", q.name, scope, q.size, fresh).toArray()[0]
      if (near !== undefined) { this.used(near.id, "stale"); return { snapshot: near.snapshot, ready: true, restored: false, build, ...restExtra } }
    }
    this.stat("miss", null)
    return { snapshot: toolchain, ready: true, restored: false, build, ...restExtra }
  }

  /** A Cloudflare refusal rests the size, doubling to a minute. The next successful start clears it. */
  rest(size: Size): void {
    const failures = (this.sql.exec<{ failures: number }>("select failures from rest where size = ?", size).toArray()[0]?.failures ?? 0) + 1
    this.sql.exec("insert or replace into rest(size, until, failures) values(?,?,?)", size, Date.now() + restAfter(failures), failures)
  }
  /** A successful start ends the rest. Only called when the size rested or had failures. */
  started(size: Size): void {
    this.sql.exec("delete from rest where size = ?", size)
  }

  // ── Waiting for capacity ───────────────────────────────────────────────────

  private waitRows(): ReadonlyArray<WaitRow> {
    return this.sql.exec<WaitRow>("select * from wait where seen > ?", Date.now() - WAIT_TTL_MILLIS).toArray()
  }

  /**
   * A run's job found no machine: our own cap (`full`) or Cloudflare's (`capacity`). The hub keeps its place and
   * offers it when capacity comes back. A repeated message renews the row; it never duplicates it or loses its wait.
   */
  async queueWait(q: WaitRequest): Promise<{ readonly position: number; readonly count: number }> {
    const now = Date.now()
    this.sql.exec("delete from wait where seen < ?", now - WAIT_TTL_MILLIS)
    const decided = decideWaitRegister(this.waitRows(), q, now)
    if (decided.insert) {
      this.sql.exec("insert into wait(id, run, instance, attempt, size, queued, seen, offered, priority) values(?,?,?,?,?,?,?,?,?)",
        decided.row.id, decided.row.run, decided.row.instance, decided.row.attempt, decided.row.size, decided.row.queued, decided.row.seen, decided.row.offered, decided.row.priority)
    } else {
      this.sql.exec("update wait set attempt = ?, size = ?, seen = ? where id = ?", decided.row.attempt, decided.row.size, decided.row.seen, decided.row.id)
    }
    if (this.repository !== "" && this.repository !== INSTALL) {
      this.ctx.waitUntil(this.installHub().globalWaitEnter(this.repository, decided.row.queued).catch(() => undefined))
    }
    await this.sooner(now + WAIT_POLL_MILLIS)
    return { position: decided.position, count: decided.count }
  }

  /** The job no longer waits: it started, or its run cancelled it. */
  leaveWait(run: string, instance?: InstanceKey): void {
    const now = Date.now()
    const rows = this.sql.exec<WaitRow>("select * from wait").toArray()
    const gone = decideWaitGone(rows, run, instance)
    for (const id of gone) {
      const row = rows.find((r) => r.id === id)
      if (row !== undefined) {
        const resting = this.sql.exec<{ until: number }>("select until from rest where size = ?", row.size).toArray()[0]
        const reason: WaitReason = resting !== undefined && resting.until > now ? "rest" : "capacity"
        this.sql.exec("insert into wait_history(reason, wait_ms, at) values(?,?,?)", reason, Math.max(0, now - row.queued), now)
      }
      this.sql.exec("delete from wait where id = ?", id)
    }
    if (this.repository !== "" && this.repository !== INSTALL) {
      const remaining = this.sql.exec<{ n: number }>("select count(*) as n from wait").one().n
      if (remaining === 0) this.ctx.waitUntil(this.installHub().globalWaitLeave(this.repository).catch(() => undefined))
    }
  }

  /** Called by the `@install` hub when a machine slot opens for this repository. */
  async wakeWaiters(): Promise<void> {
    await this.offerWaits()
    await this.arm()
  }

  /** A machine slot or a size may be back (a job ended, a launch went through). Let the front of the queue try. */
  async machineFree(): Promise<void> {
    await this.offerWaits()
    await this.arm()
  }

  /** The first waiters by order hear from the hub and try now; a resting size is skipped until it ends. */
  private async offerWaits(): Promise<void> {
    const now = Date.now()
    const resting = new Map(this.sql.exec<{ size: string; until: number }>("select size, until from rest").toArray().map((r) => [r.size, r.until] as const))
    const rows = this.waitRows().filter((w) =>
      (resting.get(w.size) ?? 0) <= now &&
      now - w.offered >= WAIT_POLL_MILLIS)
    const offers = waitOffers(rows, now, WAIT_OFFER_LIMIT)
    if (offers.length > 0) console.log(`capacity wait: offered ${offers.length} of ${rows.length} waiting`)
    for (const w of offers) {
      this.sql.exec("update wait set offered = ? where id = ?", now, w.id)
      // Not awaited: a run's launch calls this hub again, and the hub must not wait on itself. A run that is gone drops
      // its waiter here; any other failure leaves the run's fallback timer to ask again.
      this.ctx.waitUntil(this.runStub(w.run).capacityReady(JSON.parse(w.instance) as InstanceKey).catch(() => {
        this.sql.exec("delete from wait where id = ?", w.id)
      }))
    }
  }
  /**
   * A start snapshot with the job's disks already unpacked. Bakes are rows of
   * the base table, so build, prime, expiry, snapshotGone and the console work
   * unchanged. Never waits: an exact fresh bake is returned at once, otherwise
   * a build is requested and the newest older bake answers, if there is one.
   */
  async bake(q: { snapshot: string | null; size: Size; disks: ReadonlyArray<{ name: string; gen: number }>; body: ClaimBody; git: GitGrant; internet: boolean; hosts: ReadonlyArray<string> }): Promise<{ snapshot: string; gens: Record<string, number> } | null> {
    if (q.snapshot === null || q.disks.length === 0) return null
    const sorted = [...q.disks].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    const name = `disks:${(await sha256(`${q.snapshot}\n${sorted.map((d) => d.name).join(",")}`)).slice(0, 24)}`
    const key = sorted.map((d) => `${d.name}:${d.gen}`).join(",")
    const fresh = Date.now() - BASE_IDLE_MILLIS
    const exact = this.sql.exec<BaseRow>("select * from base where name = ? and key = ? and scope = 'trusted' and size = ? and state = 'ready' and coalesce(used, created) > ? order by created desc limit 1", name, key, q.size, fresh).toArray()[0]
    if (exact !== undefined && exact.snapshot !== null) { this.used(exact.id, "hit"); return { snapshot: exact.snapshot, gens: bakeGens(exact.key) } }
    const id = (await sha256([name, key, q.size].join("\n"))).slice(0, 24)
    const row = this.sql.exec<BaseRow>("select * from base where id = ?", id).toArray()[0]
    const flying = this.sql.exec<BaseRow>("select * from base where name = ? and size = ? and state in ('building','priming') and created > ? limit 1", name, q.size, Date.now() - BUILD_MILLIS - 10 * 60_000).toArray()[0]
    // Snapshots cannot be deleted, and a disk such as Docker's changes on every run: at most one new bake per 3 minutes.
    const recent = this.sql.exec<BaseRow>("select * from base where name = ? and size = ? and state = 'ready' and created > ? limit 1", name, q.size, Date.now() - BAKE_EVERY_MILLIS).toArray()[0]
    const rested = row !== undefined && Date.now() - row.created > 3_600_000 // what made it fail may be over
    if (flying === undefined && recent === undefined && (row === undefined || row.tries < ATTEMPTS || rested)) {
      this.sql.exec("insert or replace into base(id, name, key, scope, size, state, created, tries) values(?,?,?,?,?,'building',?,?)", id, name, key, "trusted", q.size, Date.now(), rested ? 1 : (row?.tries ?? 0) + 1)
      this.ctx.waitUntil(this.build(id, q.body, q.git, q.internet, q.hosts, q.snapshot, q.size))
    }
    const near = this.sql.exec<BaseRow>("select * from base where name = ? and scope = 'trusted' and size = ? and state = 'ready' and coalesce(used, created) > ? order by created desc limit 1", name, q.size, fresh).toArray()[0]
    if (near === undefined || near.snapshot === null) return null
    this.used(near.id, "stale")
    return { snapshot: near.snapshot, gens: bakeGens(near.key) }
  }
  /** The toolchain is part of the key: a base from another toolchain has other tools on its disk. */
  private baseKey(key: string): Promise<string> { return toolchainDigest().then((t) => sha256(`${t}\n${key}`)) }
  private used(id: string, kind: string): void { this.sql.exec("update base set used = ? where id = ?", Date.now(), id); this.stat(kind, null) }
  stat(kind: string, overhead: number | null): void {
    this.sql.exec("insert into stat values(?,?,?)", Date.now(), kind, overhead)
    this.sql.exec("delete from stat where at < ?", Date.now() - 30 * 24 * 3_600_000)
  }

  async build(id: string, claim: ClaimBody, git: GitGrant, internet: boolean, hosts: ReadonlyArray<string>, snapshot: string | null, size: Size): Promise<void> {
    const row = this.sql.exec<BaseRow>("select * from base where id = ?", id).toArray()[0]
    if (row === undefined || row.state !== "building") return
    const name = `base.${this.repository}.${id}.${row.created.toString(36)}`
    const stub = this.attempt(name)
    await stub.prepare({ job: claim, git, cacheObjects: {}, diskObjects: {} })
    const r = await stub.start({ attempt: name, owner: this.owner("base", id), mode: "job", size, snapshot, internet, hosts, deadlineMillis: BUILD_MILLIS })
    if (!r.ok) this.baseFailed(id, r.message)
  }
  private baseFailed(id: string, reason: string): void { this.sql.exec("update base set state = 'failed', note = ? where id = ? and state != 'ready'", reason.slice(0, 400), id) }

  /** A snapshot that would not start is never offered again. */
  snapshotGone(snapshot: string): void {
    this.sql.exec("update base set state = 'expired', note = 'would not restore' where snapshot = ?", snapshot)
  }

  private async prime(id: string, snapshot: string, size: Size, hub: string): Promise<void> {
    const name = `prime.${hub}.${id}.${snapshot.slice(0, 8)}`
    const spec: StartSpec = { attempt: name, owner: { _tag: "Hub", hub, kind: "prime", id }, mode: "prime", size, snapshot, internet: false, hosts: [], deadlineMillis: 10 * 60_000 }
    const r = await this.attempt(name).start(spec)
    if (!r.ok) this.baseFailed(id, r.message)
  }

  // ── Disks ──────────────────────────────────────────────────────────────────

  /** The newest generation of each disk, by name. Missing names are simply absent. */
  async disks(names: ReadonlyArray<string>): Promise<Record<string, { readonly gen: number; readonly object: string; readonly sha256: string; readonly bytes: number }>> {
    const out: Record<string, { gen: number; object: string; sha256: string; bytes: number }> = {}
    for (const name of names) {
      const row = this.sql.exec<DiskRow>("select * from disk where name = ?", name).toArray()[0]
      if (row !== undefined) out[name] = { gen: row.gen, object: row.object, sha256: row.sha256, bytes: row.bytes }
    }
    return out
  }

  /**
   * Compare-and-set on the generation: the save is kept only while its
   * `fromGen` is still newest, otherwise dropped. The read and the write
   * below are synchronous with no await between, so on one Durable Object
   * they are atomic. Deleting R2 objects can wait.
   */
  async diskSaved(o: DiskSave): Promise<{ readonly kept: boolean; readonly gen: number }> {
    const current = this.sql.exec<DiskRow>("select * from disk where name = ?", o.name).toArray()[0]
    const decided = decideDiskSave(current, o, Date.now())
    if (decided.row !== null) {
      this.sql.exec("insert or replace into disk values(?,?,?,?,?,?,?,?)", decided.row.name, decided.row.gen, decided.row.object, decided.row.sha256, decided.row.bytes, decided.row.at, decided.row.run, decided.row.prev)
    }
    for (const object of decided.deleteObjects) await this.env.BUCKET.delete(object)
    return { kept: decided.kept, gen: decided.gen }
  }

  /** Records a file-cache read, so the sweep keeps what jobs still use. Fire-and-forget from runs, never on their launch path. */
  cacheUsed(object: string): void {
    this.sql.exec("insert into cacheuse(object, at) values(?,?) on conflict(object) do update set at=excluded.at", object, Date.now())
  }

  // ── Test times and flaky tests ─────────────────────────────────────────────

  /**
   * Records one attempt's test times. File timings blend into a moving average
   * (see `blendTiming`); per-case counts accumulate under (suite, test, sha),
   * and a test with both a failure and a pass on one sha is flaky. Old testrun
   * rows go in the same call, so the table cannot grow without bound.
   */
  testTimes(o: { readonly suite: string; readonly sha: string; readonly files: Readonly<Record<string, number>>; readonly cases: ReadonlyArray<{ readonly id: string; readonly file?: string | undefined; readonly status: "passed" | "failed" | "skipped"; readonly ms: number }> }): void {
    const now = Date.now()
    const known = new Map(this.sql.exec<TimingRow>("select * from timing where suite = ?", o.suite).toArray().map((r) => [r.file, r.ms] as const))
    for (const [file, ms] of Object.entries(o.files)) {
      if (typeof ms !== "number" || !Number.isFinite(ms)) continue
      this.sql.exec("insert or replace into timing values(?,?,?,?)", o.suite, file, blendTiming(known.get(file), ms), now)
    }
    const counts = new Map<string, { failed: number; passed: number }>()
    for (const c of o.cases) {
      if (c.status !== "passed" && c.status !== "failed") continue
      const e = counts.get(c.id) ?? { failed: 0, passed: 0 }
      if (c.status === "failed") e.failed++
      else e.passed++
      counts.set(c.id, e)
    }
    for (const [test, add] of counts) {
      const row = this.sql.exec<TestrunRow>("select * from testrun where suite = ? and test = ? and sha = ?", o.suite, test, o.sha).toArray()[0]
      const failed = (row?.failed ?? 0) + add.failed
      const passed = (row?.passed ?? 0) + add.passed
      this.sql.exec("insert or replace into testrun values(?,?,?,?,?,?)", o.suite, test, o.sha, failed, passed, now)
      if (isFlaky(failed, passed)) this.sql.exec("insert or replace into flaky values(?,?,?)", o.suite, test, now)
    }
    this.sql.exec("delete from testrun where at < ?", now - FLAKY_MILLIS)
  }

  /** Earlier timings of a suite (ms per file); unknown suites read as empty. */
  timings(suite: string): Record<string, number> {
    return Object.fromEntries(this.sql.exec<TimingRow>("select * from timing where suite = ?", suite).toArray().map((r) => [r.file, r.ms] as const))
  }

  /** The subset of `tests` seen flaky within the last 14 days. */
  flakyOf(suite: string, tests: ReadonlyArray<string>): string[] {
    if (tests.length === 0) return []
    const rows = this.sql.exec<FlakyRow>(`select * from flaky where suite = ? and at > ? and test in (${tests.map(() => "?").join(",")})`, suite, Date.now() - FLAKY_MILLIS, ...tests).toArray()
    return tests.filter((t) => rows.some((r) => r.test === t))
  }

  /**
   * The daily sweep: past the per-repository cap, delete oldest-touched first.
   * The timestamp advances before the sweep, so a failure retries tomorrow
   * instead of on every alarm; the alarm wraps the call, so a failure here
   * never blocks deliveries, schedules or locks.
   */
  private async maybeEvict(): Promise<void> {
    const repository = this.repository
    if (repository === "" || repository === INSTALL) return
    const now = Date.now()
    if (now - (this.ctx.storage.kv.get<number>("lastEvict") ?? 0) < EVICT_EVERY_MILLIS) return
    this.ctx.storage.kv.put("lastEvict", now)
    // The repo segment exactly as the blobs key functions encode it: raw `owner/name`, never normalized.
    const [cached, deltas, turbos] = await Promise.all([
      listAll(this.env.BUCKET, `cache/${repository}/`),
      listAll(this.env.BUCKET, `cache-delta/${repository}/`),
      listAll(this.env.BUCKET, `turbo/${repository}/`),
    ])
    const bucket = asBucket(this.env.BUCKET)
    const manifests = cached.filter((h) => metaOf(h)["kind"] === "manifest")
    const manifestDepsEntries = await Promise.all(
      manifests.map(async (m) => [m.key, await manifestLayerObjects(bucket, m.key)] as const),
    )
    const manifestDeps = new Map<string, ReadonlyArray<string>>(manifestDepsEntries)
    const used = new Map(this.sql.exec<{ object: string; at: number }>("select object, at from cacheuse").toArray().map((r) => [r.object, r.at] as const))
    const allListed = [...cached, ...deltas, ...turbos]
    const objects: Array<{ key: string; bytes: number; uploaded: number; used?: number }> = allListed.map((h) => {
      const at = used.get(h.key)
      return { key: h.key, bytes: h.size, uploaded: h.uploaded.getTime(), ...(at === undefined ? {} : { used: at }) }
    })
    const total = objects.reduce((n, o) => n + o.bytes, 0)
    const victims = chooseEvictions(objects, cacheLimitBytes(this.env), now, manifestDeps)
    for (let i = 0; i < victims.length; i += EVICT_BATCH) {
      await Promise.all(victims.slice(i, i + EVICT_BATCH).map((key) => this.env.BUCKET.delete(key)))
    }
    for (let i = 0; i < victims.length; i += EVICT_BATCH) {
      const chunk = victims.slice(i, i + EVICT_BATCH)
      this.sql.exec(`delete from cacheuse where object in (${chunk.map(() => "?").join(",")})`, ...chunk)
    }
    // Use records outlive their objects by 60 days, then go: a lost R2 object must not pin its row forever.
    const alive = new Set(allListed.map((h) => h.key))
    const stale = this.sql.exec<{ object: string }>("select object from cacheuse where at < ?", now - EVICT_STALE_MILLIS).toArray().map((r) => r.object).filter((o) => !alive.has(o))
    for (let i = 0; i < stale.length; i += EVICT_BATCH) {
      const chunk = stale.slice(i, i + EVICT_BATCH)
      this.sql.exec(`delete from cacheuse where object in (${chunk.map(() => "?").join(",")})`, ...chunk)
    }
    const sizes = new Map(objects.map((o) => [o.key, o.bytes] as const))
    this.ctx.storage.kv.put("evict", { bytes: total, deleted: victims.reduce((n, k) => n + (sizes.get(k) ?? 0), 0), objects: victims.length })
  }

  async caches(): Promise<{ bases: ReadonlyArray<BaseRow>; disks: ReadonlyArray<DiskRow>; stats: Record<string, number>; lastEvict: number | null; cacheBytes: number; evictedBytes: number; evictedObjects: number }> {
    const since = Date.now() - 7 * 24 * 3_600_000
    const count = (kind: string) => this.sql.exec<{ n: number }>("select count(*) as n from stat where kind = ? and at > ?", kind, since).one().n
    const overheads = this.sql.exec<{ overhead: number }>("select overhead from stat where kind = 'job' and overhead is not null and at > ? order by overhead", since).toArray()
    const lastEvict = this.ctx.storage.kv.get<number>("lastEvict") ?? null
    const swept = this.ctx.storage.kv.get<{ bytes: number; deleted: number; objects: number }>("evict")
    return {
      bases: this.sql.exec<BaseRow>("select * from base order by created desc limit 100").toArray(),
      disks: this.sql.exec<DiskRow>("select * from disk order by name").toArray(),
      stats: { jobs: count("job"), baseHits: count("hit"), baseStale: count("stale"), baseMisses: count("miss"), reused: count("reused"), medianOverheadMs: overheads[Math.floor(overheads.length / 2)]?.overhead ?? 0 },
      lastEvict, cacheBytes: swept?.bytes ?? 0, evictedBytes: swept?.deleted ?? 0, evictedObjects: swept?.objects ?? 0,
    }
  }

  // ── Machines (only on the "@install" hub) ──────────────────────────────────

  /** A slot for one machine, or false at the cap. A slot outlives a lost release by its deadline at most. */
  admit(attempt: string, millis: number): boolean {
    const now = Date.now()
    this.sql.exec("delete from machine where until < ?", now)
    const n = this.sql.exec<{ n: number }>("select count(*) as n from machine where attempt != ?", attempt).one().n
    if (n >= config().maxMachines) return false
    this.sql.exec("insert or replace into machine values(?,?)", attempt, now + millis)
    return true
  }
  leave(attempt: string): void {
    this.sql.exec("delete from machine where attempt = ?", attempt)
    this.ctx.waitUntil(this.machineReleased())
  }

  /** Registers a repository waiting on capacity (`@install` hub). */
  globalWaitEnter(repo: string, since: number): void {
    const key = repo.toLowerCase()
    this.sql.exec(
      "insert into install_wait(repo, since) values(?,?) on conflict(repo) do update set since = min(install_wait.since, excluded.since)",
      key, since,
    )
  }

  /** Removes a repository from the install-wide wait registry (`@install` hub). */
  globalWaitLeave(repo: string): void {
    this.sql.exec("delete from install_wait where repo = ?", repo.toLowerCase())
  }

  /** Picks the next waiting repository fairly and wakes its waiters (`@install` hub). */
  async machineReleased(): Promise<void> {
    const now = Date.now()
    const waiters = this.sql.exec<{ repo: string; since: number }>("select repo, since from install_wait").toArray()
    if (waiters.length === 0) return
    const servedRows = this.sql.exec<{ repo: string; at: number }>("select repo, at from install_served").toArray()
    const lastServed = new Map(servedRows.map((r) => [r.repo, r.at] as const))
    const winner = chooseNextInstallWaiter(waiters, lastServed, now)
    if (winner === null) return
    this.sql.exec("insert or replace into install_served(repo, at) values(?,?)", winner.repo, now)
    this.ctx.waitUntil(this.env.HUB.getByName(winner.repo, { locationHint: config().locationHint }).wakeWaiters().catch(() => undefined))
  }

  // ── Visibility metrics, OIDC & Audit ───────────────────────────────────────

  /** Records finished job resource metrics for size advice and cost summaries. */
  reportMetrics(
    repository: string,
    metrics: ReadonlyArray<{ readonly job: string; readonly size: Size; readonly cpuMs: number; readonly wallMs: number; readonly peakMemoryBytes: number; readonly costUsd: number }>,
  ): void {
    const now = Date.now()
    const repo = repository.toLowerCase()
    for (const m of metrics) {
      this.sql.exec(
        "insert into job_metrics(repository, job, size, cpu_ms, wall_ms, peak_memory_bytes, cost_usd, at) values(?,?,?,?,?,?,?,?)",
        repo, m.job, m.size, Math.round(m.cpuMs), Math.round(m.wallMs), Math.round(m.peakMemoryBytes), m.costUsd, now,
      )
    }
    this.sql.exec("delete from job_metrics where at < ?", now - 30 * 24 * 3_600_000)
  }

  /** Returns wait percentiles, per-job machine size advice, and cost breakdown. */
  statsReport(repository?: string): {
    readonly waits: WaitStatsSummary
    readonly advice: Readonly<Record<string, SizeAdvice>>
    readonly cost: { readonly totalUsd: number; readonly byJob: Readonly<Record<string, number>> }
  } {
    const since = Date.now() - 30 * 24 * 3_600_000
    const waitRows = this.sql.exec<{ reason: string; wait_ms: number; at: number }>(
      "select reason, wait_ms, at from wait_history where at > ?", since,
    ).toArray().map((r) => ({ reason: r.reason as WaitReason, waitMs: r.wait_ms, at: r.at }))
    const waits = summarizeWaitStats(waitRows)

    const metricRows = repository === undefined
      ? this.sql.exec<{ job: string; size: string; cpu_ms: number; wall_ms: number; peak_memory_bytes: number; cost_usd: number }>(
        "select job, size, cpu_ms, wall_ms, peak_memory_bytes, cost_usd from job_metrics where at > ? order by at desc limit 5000", since,
      ).toArray()
      : this.sql.exec<{ job: string; size: string; cpu_ms: number; wall_ms: number; peak_memory_bytes: number; cost_usd: number }>(
        "select job, size, cpu_ms, wall_ms, peak_memory_bytes, cost_usd from job_metrics where repository = ? and at > ? order by at desc limit 5000", repository.toLowerCase(), since,
      ).toArray()

    const byJobSamples = new Map<string, { size: Size; samples: JobMetricSample[] }>()
    const byJobCost: Record<string, number> = {}
    let totalUsd = 0
    for (const r of metricRows) {
      totalUsd += r.cost_usd
      byJobCost[r.job] = Math.round(((byJobCost[r.job] ?? 0) + r.cost_usd) * 1_000_000) / 1_000_000
      const entry = byJobSamples.get(r.job) ?? { size: r.size as Size, samples: [] }
      entry.samples.push({ cpuMs: r.cpu_ms, wallMs: r.wall_ms, peakMemoryBytes: r.peak_memory_bytes })
      byJobSamples.set(r.job, entry)
    }
    const advice: Record<string, SizeAdvice> = {}
    for (const [job, data] of byJobSamples) {
      const rec = recommendMachineSize(data.samples, data.size)
      if (rec !== undefined) advice[job] = rec
    }
    return {
      waits,
      advice,
      cost: { totalUsd: Math.round(totalUsd * 1_000_000) / 1_000_000, byJob: byJobCost },
    }
  }

  private async ensureOidcKey(): Promise<{ readonly kid: string; readonly publicJwk: OidcPublicJwk; readonly sealed: SealedOidcKey }> {
    const row = this.sql.exec<{ kid: string; public_jwk: string; sealed_private_jwk: string }>(
      "select kid, public_jwk, sealed_private_jwk from oidc_keys where active = 1 order by created_at desc limit 1",
    ).toArray()[0]
    if (row !== undefined) {
      return {
        kid: row.kid,
        publicJwk: JSON.parse(row.public_jwk) as OidcPublicJwk,
        sealed: JSON.parse(row.sealed_private_jwk) as SealedOidcKey,
      }
    }
    const pair = await generateOidcKeyPair()
    const sealed = await sealOidcKey(pair.privateJwk, this.env.SIGNING_KEY, pair.kid)
    this.sql.exec(
      "insert or replace into oidc_keys(kid, created_at, public_jwk, sealed_private_jwk, active) values(?,?,?,?,1)",
      pair.kid, pair.createdAt, JSON.stringify(pair.publicJwk), JSON.stringify(sealed),
    )
    return { kid: pair.kid, publicJwk: pair.publicJwk, sealed }
  }

  /** Returns public JWKs for OIDC token verification, lazily generating a keypair if empty. */
  async oidcJwks(): Promise<ReadonlyArray<OidcPublicJwk>> {
    await this.ensureOidcKey()
    return this.sql.exec<{ public_jwk: string }>("select public_jwk from oidc_keys order by created_at desc")
      .toArray()
      .map((r) => JSON.parse(r.public_jwk) as OidcPublicJwk)
  }

  /** Mints a signed ES256 OIDC JWT and records an `oidc_mint` audit entry. */
  async oidcSign(claims: Omit<OidcClaimsInput, "iss" | "ttlSec"> & { readonly iss?: string }, issuer: string, ttlSec?: number): Promise<string> {
    const key = await this.ensureOidcKey()
    const privateJwk = await unsealOidcKey(key.sealed, this.env.SIGNING_KEY, key.kid)
    const jwt = await signOidcJwt({ ...claims, iss: issuer, ...(ttlSec === undefined ? {} : { ttlSec }) }, privateJwk, key.kid)
    const audit = this.auditSql()
    ensureAuditSchema(audit)
    writeAudit(audit, {
      action: "oidc_mint",
      actor: claims.actor,
      repository: claims.repository,
      target: claims.run_id,
      detail: `aud=${claims.aud} job=${claims.job}`,
    })
    return jwt
  }

  /** Appends an operator/workflow audit entry. */
  recordAudit(entry: AuditEntryInput): AuditEntry {
    const audit = this.auditSql()
    ensureAuditSchema(audit)
    return writeAudit(audit, entry)
  }

  /** Queries audit entries in reverse chronological order. */
  queryAudit(query?: AuditQuery): ReadonlyArray<AuditEntry> {
    const audit = this.auditSql()
    ensureAuditSchema(audit)
    return queryAudit(audit, query)
  }

  // ── Toolchain (only on the "@install" hub) ─────────────────────────────────

  /** Warms all specified toolchain sizes (defaulting to all 4 `WARM_SIZES`). */
  async warm(sizes: ReadonlyArray<Size> = WARM_SIZES): Promise<Record<string, boolean>> {
    const target = sizes.length === 0 ? WARM_SIZES : sizes
    const ready = await Promise.all(target.map(async (s) => [s, (await this.toolchain(s)) !== null] as const))
    return Object.fromEntries(ready)
  }

  /** Forget failed builds, so the next request tries at once. */
  forgetFailed(): void { this.sql.exec("delete from base where state = 'failed'") }

  async toolchain(size: Size): Promise<string | null> {
    const digest = await toolchainDigest()
    const id = `toolchain-${digest.slice(0, 16)}`
    const row = this.sql.exec<BaseRow>("select * from base where id = ?", `${id}-${size}`).toArray()[0]
    const fresh = row !== undefined && (row.used ?? row.created) > Date.now() - BASE_IDLE_MILLIS
    if (row?.state === "ready" && fresh) {
      if (Date.now() - (row.used ?? 0) > 3_600_000) this.sql.exec("update base set used = ? where id = ?", Date.now(), row.id)
      return row.snapshot
    }
    const built = this.sql.exec<BaseRow>("select * from base where id = ?", id).toArray()[0]
    const busy = (r: BaseRow | undefined) => r !== undefined && (r.state === "building" || r.state === "priming") && Date.now() - r.created < 20 * 60_000
    if (built?.state !== "ready" || (built.used ?? built.created) < Date.now() - BASE_IDLE_MILLIS) {
      if (busy(built)) return null
      // A failing toolchain backs off: 10 s, doubling to 10 minutes.
      if (built?.state === "failed" && Date.now() - built.created < Math.min(600_000, 10_000 * 2 ** built.tries)) return null
      this.sql.exec("insert or replace into base(id, name, key, scope, size, state, created, tries) values(?,'toolchain',?,'trusted','standard-2','building',?,?)", id, digest, Date.now(), (built?.tries ?? 0) + 1)
      const name = `${id}.${Date.now().toString(36)}`
      const r = await this.attempt(name).start({ attempt: name, owner: { _tag: "Hub", hub: INSTALL, kind: "toolchain", id }, mode: "toolchain", size: "standard-2", snapshot: null, internet: true, hosts: [], deadlineMillis: 20 * 60_000, script: toolchainScript(this.env.PUBLIC_URL) })
      if (!r.ok) this.baseFailed(id, r.message)
      return null
    }
    if (busy(row)) return null
    this.sql.exec("insert or replace into base(id, name, key, scope, size, state, snapshot, created, tries) values(?,'toolchain',?,'trusted',?,'priming',?,?,1)", `${id}-${size}`, digest, size, built.snapshot, Date.now())
    await this.prime(`${id}-${size}`, built.snapshot!, size, INSTALL)
    return null
  }

  // ── Messages from attempts this hub owns ───────────────────────────────────

  async fromAttempt(kind: "base" | "prime" | "evaluate" | "toolchain", id: string, m: OwnerMessage): Promise<void> {
    // A builder whose steps failed says so as a job does; it made no snapshot, and the next job may try again.
    if (m._tag === "Reported" && kind === "base") {
      this.sql.exec("update base set state = 'failed', note = ? where id = ? and state = 'building'", (m.report.failure?.message ?? `the builder ended: ${m.report.status}`).slice(0, 400), id)
      return
    }
    if (m._tag !== "HubDone" && m._tag !== "HubFailed") return
    if (kind === "evaluate") {
      if (m._tag === "HubFailed") await this.evalFailed(id, m.reason)
      else await this.evaluated(id, m.result as never)
      return
    }
    if (m._tag === "HubFailed") { this.baseFailed(id, m.reason); return }
    const r = m.result as { snapshot?: string; bytes?: number; ms?: number }
    const row = this.sql.exec<BaseRow>("select * from base where id = ?", id).toArray()[0]
    if (row === undefined) return
    if (kind === "prime") { this.sql.exec("update base set state = 'ready', primeMs = ?, used = ? where id = ? and state = 'priming'", r.ms ?? null, Date.now(), id); return }
    if (row.state !== "building" || r.snapshot === undefined) return
    if (kind === "toolchain") {
      this.sql.exec("update base set state = 'ready', snapshot = ?, bytes = ?, buildMs = ?, used = ? where id = ?", r.snapshot, r.bytes ?? null, Date.now() - row.created, Date.now(), id)
      this.ctx.waitUntil(this.warm(WARM_SIZES).catch(() => undefined))
      return
    }
    this.sql.exec("update base set state = 'priming', snapshot = ?, bytes = ?, buildMs = ? where id = ?", r.snapshot, r.bytes ?? null, Date.now() - row.created, id)
    await this.prime(id, r.snapshot, row.size as Size, this.repository.toLowerCase())
  }

  override async alarm(): Promise<void> {
    await this.pump()
    for (const e of this.sql.exec<{ id: string; key: string; json: string; at: number; state: string }>("select * from eval where state = 'queued' or (state = 'running' and at < ?)", Date.now() - EVALUATE_MILLIS).toArray()) {
      const first = this.waiting(e.id)[0]
      if (first === undefined) { this.sql.exec("delete from eval where id = ?", e.id); continue }
      await this.evaluate(e.key, first.id, JSON.parse(e.json) as EvalSpec)
    }
    await this.tellLocks()
    await this.fireDueSchedules()
    this.sql.exec("delete from wait where seen < ?", Date.now() - WAIT_TTL_MILLIS)
    await this.offerWaits()
    this.sql.exec("delete from delivery where state in ('done','dead') and at < ?", Date.now() - 14 * 24 * 3_600_000)
    this.sql.exec("delete from early where at < ?", Date.now() - 7 * 24 * 3_600_000)
    this.sql.exec("delete from pr where open = 0 and at < ?", Date.now() - 30 * 24 * 3_600_000)
    this.sql.exec("delete from hook where at < ?", Date.now() - 24 * 3_600_000) // a signature is good for five minutes
    this.sql.exec("delete from dispatch where state != 'pending' and at < ?", Date.now() - 14 * 24 * 3_600_000)
    try {
      await this.maybeEvict()
    } catch (e) {
      // Best-effort: a failed sweep retries tomorrow and never blocks deliveries, schedules or locks.
      console.error("evict failed", message(e))
    }
    await this.arm()
  }

  /** The next wake-up over everything the hub waits for: open deliveries and
   *  evaluations, and the earliest schedule. One minimum, used everywhere, so
   *  no purpose overwrites another's earlier alarm. */
  private async arm(): Promise<void> {
    const times: Array<number> = []
    // The next sweep gets its own wake-up, so it runs even when nothing else is pending.
    if (this.repository !== "" && this.repository !== INSTALL) times.push((this.ctx.storage.kv.get<number>("lastEvict") ?? 0) + EVICT_EVERY_MILLIS)
    const open = this.sql.exec<{ n: number }>("select (select count(*) from delivery where state = 'new') + (select count(*) from eval where state in ('queued','running')) as n").one().n
    if (open > 0) times.push(Date.now() + 5_000)
    if (this.sql.exec("select name from held where told = 0").toArray().length > 0) times.push(Date.now() + 5_000)
    // While any job waits for a machine its queue is offered on this clock, except a resting size (skipped until its rest ends).
    if (this.sql.exec("select 1 as n from wait limit 1").toArray().length > 0) times.push(Date.now() + WAIT_POLL_MILLIS)
    for (const s of this.sql.exec<ScheduleRow>("select * from schedule").toArray()) times.push(retryAt(s))
    if (times.length > 0) await this.sooner(Math.min(...times))
  }
}

interface EvalSpec { readonly repository: string; readonly installation: number; readonly sha: string; readonly treeSha: string; readonly ci: string; readonly provenance: Provenance; readonly headSha: string }

/** A GitHub failure by its name. The client's errors reach the Hub as themselves. */
const tagOf = (e: unknown): string => (typeof e === "object" && e !== null && "_tag" in e ? String(e._tag) : "")

const noFiles = { hash: () => "", changed: () => true, list: (): ReadonlyArray<string> => [] }

/** The generations a bake row holds, parsed from its key (`name:gen,...`). */
const bakeGens = (key: string): Record<string, number> => {
  const out: Record<string, number> = {}
  for (const part of key.split(",")) {
    const i = part.lastIndexOf(":")
    if (i < 0) continue
    const gen = Number(part.slice(i + 1))
    if (Number.isSafeInteger(gen)) out[part.slice(0, i)] = gen
  }
  return out
}

/** For one replaced pipeline: each fact whose value differed, with both values (early first). Unparsable keys compare as no detail. */
const factDiff = (earlyKey: string, eventKey: string): Record<string, readonly [unknown, unknown]> => {
  try {
    const earlyFacts = (JSON.parse(earlyKey) as ReadonlyArray<unknown>)[4]
    const eventFacts = (JSON.parse(eventKey) as ReadonlyArray<unknown>)[4]
    if (typeof earlyFacts !== "string" || typeof eventFacts !== "string") return {}
    const a = JSON.parse(earlyFacts) as Record<string, unknown>
    const b = JSON.parse(eventFacts) as Record<string, unknown>
    const out: Record<string, [unknown, unknown]> = {}
    for (const name of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const before = a[name] ?? null
      const after = b[name] ?? null
      if (canonicalJson(before) !== canonicalJson(after)) out[name] = [before, after]
    }
    return out
  } catch {
    return {}
  }
}
export const factsOracle = (facts: FileFacts) => ({
  hash: (globs: ReadonlyArray<string>) => facts.hash[JSON.stringify(globs)] ?? "unknown",
  changed: (globs: ReadonlyArray<string>, except: ReadonlyArray<string>) => facts.changed[JSON.stringify([globs, except])] ?? true,
  list: (globs: ReadonlyArray<string>) => facts.list[JSON.stringify(globs)] ?? null,
})

const globProblems = (plan: Plan): ReadonlyArray<{ file: string; line: number; message: string }> => {
  const out: Array<{ file: string; line: number; message: string }> = []
  for (const p of plan.pipelines) for (const j of p.jobs) {
    try { planFiles({ ...p, jobs: [j] }, filesOracle({ tree: { commit: "", truncated: false, entries: [] }, changed: { truncated: false, paths: [] } })) }
    catch (e) { out.push({ file: j.source.file, line: j.source.line, message: message(e) }) }
  }
  // Schedules are validated where the plan is evaluated, against the pipeline
  // that owns them: the trigger carries no source of its own, so its first
  // job's anchors the report.
  for (const p of plan.pipelines) for (const t of p.on) {
    if (t._tag !== "Schedule") continue
    const problem = scheduleProblem(t.cron, t.timeZone)
    if (problem !== null) {
      const anchor = p.jobs[0]?.source ?? { file: "ci/index.ts", line: 1 }
      out.push({ file: anchor.file, line: anchor.line, message: `schedule ${JSON.stringify(t.cron)}: ${problem}` })
    }
  }
  return out
}
