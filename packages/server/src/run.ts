import type { AdmissionRequest, AttemptId, BatchReply, Command, ExprNode, Grant, InstanceKey, JobReport, Plan, PlanJob } from "@cf-ci/plan"
import { batchFiles, Denied, evaluate, LaunchError, retryElement } from "@cf-ci/plan"
import { initial, metaKey, step, toEvaluateEnv, verdictOf, WAIT_FALLBACK_MILLIS, type ExtendedRunState, type InstanceMeta, type RunInput } from "@cf-ci/run"
import { asBucket, cache, cacheDeltaObjectKey, cacheWriteManifest, content, diskObjectKey, MAX_CACHE_LAYERS, reuse, signToken, type CacheLayer, type Key } from "@cf-ci/blobs"
import { makeCheckoutPack, PACK_WAIT_MILLIS, type StoredPack } from "./checkout-pack.ts"
import { runCompute } from "./compute.ts"
import { DurableObject } from "cloudflare:workers"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import type * as Schema from "effect/Schema"
import type { ClaimBody, GitGrant, OwnerMessage, Size } from "./attempt.ts"
import { resolveArtifactClaim, trustedOutputs } from "./artifacts.ts"
import { config, type Env, type Provenance } from "./config.ts"
import { about, deploymentView, gateOf, httpsUrl, secretMaterial, type EnvironmentFacts, type SecretMaterial } from "./deploy.ts"
import type { GateApproval, GateResult } from "@cf-ci/github"
import type { FileFacts } from "./facts.ts"
import { FROZEN_MILLIS, FROZEN_SEED } from "./frozen.ts"
import { factsOracle, recommendMachineSize, type SizeAdvice } from "./hub.ts"
import { parseNotificationTargets, sendNotifications, type NotificationEvent } from "./notify.ts"
import { changedRows, lost, settled, takeBatch, type Queue } from "./queue.ts"
import { toolchainDigest } from "./toolchain.ts"
import { writeScopeOf } from "./policy.ts"
import { message, randomToken, sha256 } from "./util.ts"

export interface RunSpec {
  readonly id: string
  readonly repository: string
  readonly installation: number
  readonly plan: string
  readonly pipeline: string
  readonly event: Readonly<Record<string, Schema.Json>>
  readonly inputs: Readonly<Record<string, Schema.Json>>
  readonly sha: string
  readonly ref: string
  readonly title: string
  readonly actor: string
  readonly provenance: Provenance
  readonly definitionSha: string
  readonly facts: FileFacts
  /** The run this one repeats, and the outputs of the jobs it keeps. */
  readonly attemptOf: string | null
  readonly reuseOutputs: Readonly<Record<string, Readonly<Record<string, Schema.Json>>>>
  /** Webhook or dispatch receipt timestamp (ms). */
  readonly deliveredAt?: number
}
type Job = PlanJob
interface Times { queuedAt?: number; startedAt?: number; claimedAt?: number; bootMs?: number; finishedAt?: number; overheadMs?: number; reason?: string; failureMessage?: string }

export interface AttemptStats {
  readonly cpuMs?: number
  readonly userMs?: number
  readonly systemMs?: number
  readonly peakMemoryBytes?: number
  readonly wallMs?: number
  readonly steps?: Readonly<Record<string, { readonly cpuMs?: number; readonly peakMemoryBytes?: number; readonly wallMs?: number }>>
}

export interface AttemptTiming {
  readonly claimedAt?: number
  readonly bootMillis?: number
  readonly stats?: AttemptStats
}

const VCPU_USD_PER_SEC = 0.000020
const GIB_RAM_USD_PER_SEC = 0.0000025
const GIB_DISK_USD_PER_SEC = 0.00000007

/** Estimates Cloudflare Container execution cost in USD for a machine over `durationMs`. */
export const estimateCostUsd = (machine: { readonly cpu: number; readonly memoryMiB: number; readonly diskMiB: number }, durationMs: number): number => {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return 0
  const sec = durationMs / 1000
  const raw = sec * (machine.cpu * VCPU_USD_PER_SEC + (machine.memoryMiB / 1024) * GIB_RAM_USD_PER_SEC + (machine.diskMiB / 1024) * GIB_DISK_USD_PER_SEC)
  return Math.round(raw * 1_000_000) / 1_000_000
}

const ASKED: Readonly<Record<string, readonly [AdmissionRequest["event"], AdmissionRequest["actor"]["kind"]]>> = {
  push: ["Push", "github"], pull_request: ["PullRequest", "github"], merge_group: ["Push", "github"], manual: ["Manual", "access"], schedule: ["Schedule", "schedule"], webhook: ["Webhook", "webhook"], pipeline: ["Pipeline", "github"], deployment: ["Deployment", "github"],
}
const askedBy = (spec: RunSpec): Pick<AdmissionRequest, "event" | "actor"> => {
  const [event, kind] = ASKED[String(spec.event["kind"])] ?? ["PullRequest", "github"]
  return { event, actor: { kind, id: spec.actor } }
}

export const grantAll = async (plan: Plan, spec: RunSpec, refs: Readonly<Record<string, string | { readonly problem: string }>> = {}): Promise<{ readonly ok: true; readonly grants: Record<string, Grant> } | { readonly ok: false; readonly problems: ReadonlyArray<{ file: string; line: number; message: string }> }> => {
  const grants: Record<string, Grant> = {}
  const problems: Array<{ file: string; line: number; message: string }> = []
  const pipeline = plan.pipelines.find((p) => p.name === spec.pipeline)
  for (const job of pipeline?.jobs ?? []) {
    const ref = refs[job.id]
    if (typeof ref === "object") { problems.push({ ...job.source, message: `job "${job.id}": ${ref.problem}` }); continue }
    const request: AdmissionRequest = {
      repository: spec.repository, pipeline: spec.pipeline, provenance: spec.provenance,
      // A ref of the job's own choosing was found on a protected branch, or it is in `refs` as a problem.
      code: typeof ref === "string" ? { provenance: "protected", ref: spec.ref, sha: ref } : { provenance: spec.provenance, ref: spec.ref, sha: spec.sha },
      ...askedBy(spec), job,
    }
    const exit = await Effect.runPromiseExit(config().policy.grant(request))
    if (Exit.isSuccess(exit)) grants[job.id] = exit.value
    else {
      const reason = exit.cause.reasons.find((r) => r._tag === "Fail")
      problems.push({ ...job.source, message: `job "${job.id}": ${reason?._tag === "Fail" && reason.error instanceof Denied ? reason.error.reason : "refused by policy"}` })
    }
  }
  return problems.length > 0 ? { ok: false, problems } : { ok: true, grants }
}

const SIZES: ReadonlyArray<readonly [Size, number, number, number]> = [["standard-1", 0.5, 4096, 8_000], ["standard-2", 1, 6144, 12_000], ["standard-3", 2, 8192, 16_000], ["standard-4", 4, 12_288, 20_000]]
export const sizeOf = (m: Job["machine"]): Size | null => SIZES.find(([, cpu, mem, disk]) => cpu >= m.cpu && mem >= m.memoryMiB && disk >= m.diskMiB)?.[0] ?? null

/** A run a person is watching goes first in the machine queue: a manual run, or a pull request labelled urgent. */
const waitPriority = (event: Readonly<Record<string, Schema.Json>>): number => {
  if (event["kind"] === "manual") return 0
  const pr = event["pullRequest"]
  const labels = typeof pr === "object" && pr !== null && !Array.isArray(pr) ? (pr as Record<string, Schema.Json>)["labels"] : undefined
  return Array.isArray(labels) && labels.includes("urgent") ? 0 : 1
}

/** Suites whose timings the run keeps: every `Split` suite under a matrix `over`. */
const splitSuites = (plan: Plan, pipeline: string): string[] => {
  const out = new Set<string>()
  const visit = (n: ExprNode): void => {
    if (n._tag === "Split") { out.add(n.suite); visit(n.files); return }
    if (n._tag === "Get") { visit(n.of); return }
    if (n._tag === "Op") { for (const a of n.args) visit(a); return }
  }
  for (const job of plan.pipelines.find((p) => p.name === pipeline)?.jobs ?? []) {
    if (job.matrix !== undefined) visit(job.matrix.over)
  }
  return [...out]
}

/** The `Split` of a dynamic split job: its shards take the files in batches from the run's queue. */
const dynamicSplit = (job: Job): Extract<ExprNode, { _tag: "Split" }> | undefined => {
  const over = job.matrix?.over
  return over !== undefined && over._tag === "Split" && over.dynamic === true ? over : undefined
}

/** A matrix element with its own file list: a static shard, or the flaky retry of a dynamic one. */
const hasFiles = (element: Schema.Json | undefined): boolean => {
  const files = elementRecord(element)["files"]
  return Array.isArray(files) && files.length > 0
}

const elementRecord = (element: Schema.Json | undefined): Record<string, Schema.Json> =>
  element !== null && typeof element === "object" && !Array.isArray(element) ? { ...(element as Record<string, Schema.Json>) } : {}

/** One pass over a job's steps: every Expr the runner reads from `values`, keyed as the runner reads it. */
const valuesOf = (
  job: Job,
  steps: Job["steps"],
  value: (n: ExprNode) => Schema.Json | undefined,
): Record<string, Schema.Json> => {
  const values: Record<string, Schema.Json> = {}
  const esc = (s: string) => s.replaceAll("~", "~0").replaceAll("/", "~1")
  const put = (stepId: string, field: string, n: ExprNode): void => {
    if (n._tag === "Literal") return
    const v = value(n)
    if (v !== undefined) values[`${stepId}#${field}`] = v
    else if (field === "when") values[`${stepId}#${field}`] = false
  }
  for (const s of steps) {
    if (!(s.when._tag === "Event" && s.when.field === "failed")) put(s.id, "when", s.when)
    if (s._tag === "Exec") s.argv.forEach((n, i) => put(s.id, `argv/${i}`, n))
    if (s._tag === "Shell") s.args.forEach((n, i) => put(s.id, `args/${i}`, n))
    if (s._tag === "Program") for (const [k, n] of Object.entries(s.input)) put(s.id, `input/${esc(k)}`, n)
    if (s._tag === "ArtifactPut") put(s.id, "path", s.path)
    // An ArtifactGet `from` never enters `values`: it resolves to a presigned URL in `artifacts` on the claim,
    // and an unresolvable `from` fails the step instead of fetching anything.
    if (s._tag === "Summary") put(s.id, "markdown", s.markdown)
  }
  return values
}

/** A builder unpacks the images of a job's services (or custom OCI image) into its disk. A job without a base gets one that holds only those. */
const withServiceDisk = (job: Job): Job => {
  if (job.base !== undefined || (job.services.length === 0 && job.image._tag !== "Oci")) return job
  const name = job.services.length > 0 ? "services" : "oci-image"
  return { ...job, base: { name, key: { _tag: "Literal", value: "" }, steps: [] } }
}

/** A launch's matrix element. Only a flaky retry of a split job narrows, and only to this shard's files that failed on
 *  `flakyFrom`: every other retry, a lost record, or a failed file outside the shard runs the whole shard. A dynamic
 *  shard has no list of its own, so its retry narrows to exactly the failed files. */
export const launchElement = (
  meta: InstanceMeta | undefined,
  failed: { readonly files?: ReadonlyArray<string> } | undefined,
  split: boolean,
  dynamic = false,
): Schema.Json | undefined =>
  split && meta?.flakyFrom !== undefined ? retryElement(meta.element, failed?.files, dynamic) : meta?.element

export class Run extends DurableObject<Env> {
  private planCache: Plan | undefined
  private publishing: Promise<void> | undefined
  private publishWaiters: Array<() => void> = []
  private draining: Promise<void> | undefined
  /** Checkout packs by commit, so jobs of one run share one GitHub round trip. Never stored: it is only speed. */
  private packs = new Map<string, Promise<StoredPack | undefined>>()

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    ctx.storage.sql.exec("create table if not exists out(id integer primary key autoincrement, due integer, tries integer default 0, json text)")
    // A dynamic split's queue: one row per batch, and one row per ask ever made, so a repeated ask cannot take a
    // second batch. Written only here, which is what makes the hand-out single.
    ctx.storage.sql.exec("create table if not exists batch(id integer primary key autoincrement, job text, files text, attempt text, done integer default 0)")
    ctx.storage.sql.exec("create table if not exists batchask(request text primary key, batch integer)")
  }
  private get<T>(key: string): T | undefined { return this.ctx.storage.kv.get<T>(key) }
  private set(key: string, value: unknown): void { this.ctx.storage.kv.put(key, value) }
  private get spec(): RunSpec { const s = this.get<RunSpec>("spec"); if (s === undefined) throw new Error("run not started"); return s }
  private hub() { return this.env.HUB.getByName(this.spec.repository.toLowerCase(), { locationHint: config().locationHint }) }
  private attemptStub(id: string) { return this.env.ATTEMPT.getByName(id, { locationHint: config().locationHint }) }
  private async plan(): Promise<Plan> { return (this.planCache ??= await this.hub().plan(this.spec.plan)) }

  hold(spec: RunSpec): void { if (this.get("spec") === undefined) { this.set("spec", spec); this.set("createdAt", Date.now()) } this.publishSoon() }

  async begin(spec: RunSpec): Promise<void> {
    if (this.get("begun") === true || this.get("cancelled") === true) return
    this.ctx.storage.transactionSync(() => {
      this.set("spec", spec)
      if (this.get("createdAt") === undefined) this.set("createdAt", Date.now())
      this.set("state", initial({ run: spec.id as never, pipeline: spec.pipeline, event: spec.event, inputs: spec.inputs }))
      this.set("begun", true)
    })
    await this.ctx.storage.setAlarm(Date.now() + 5_000)
    this.ctx.waitUntil(this.admit())
  }
  private async admit(): Promise<void> {
    if (this.get<ExtendedRunState>("state")?.phase !== "planning") return
    const spec = this.spec
    const plan = await this.plan()
    const refs = await this.refs(plan)
    this.set("refs", refs)
    const granted = await grantAll(plan, spec, refs)
    if (!granted.ok) {
      this.set("problems", granted.problems)
      await this.apply({ _tag: "PlanFailed", error: new Denied({ reason: granted.problems.map((p) => p.message).join("; ") }) })
      return
    }
    // Timings are read once per run and kept, so the matrix never changes inside it.
    const timings: Record<string, Record<string, number>> = {}
    for (const suite of splitSuites(plan, spec.pipeline)) timings[suite] = await this.hub().timings(suite)
    this.set("timings", timings)
    this.seedQueues(plan, spec.pipeline)
    await this.apply({ _tag: "Planned", digest: spec.plan as never, grants: granted.grants, keep: spec.reuseOutputs, keptFrom: spec.attemptOf ?? "" })
  }

  /**
   * The files of each dynamic split become one queue for the run, in batches longest first, so a machine that starts
   * late or runs fast takes work a slow one has not reached. Seeded once: the run re-admits after a restart, and a
   * second seed would hand the same files out twice.
   */
  private seedQueues(plan: Plan, pipeline: string): void {
    const splits = (plan.pipelines.find((p) => p.name === pipeline)?.jobs ?? []).flatMap((job) => {
      const split = dynamicSplit(job)
      return split === undefined ? [] : [{ job, split }]
    })
    if (splits.length === 0) return
    const state = this.get<ExtendedRunState>("state")
    if (state === undefined) return
    const env = toEvaluateEnv(plan, state, undefined, factsOracle(this.spec.facts), undefined, this.timings())
    this.ctx.storage.transactionSync(() => {
      for (const { job, split } of splits) {
        const known = this.ctx.storage.sql.exec<{ n: number }>("select count(*) as n from batch where job = ?", job.id).one().n
        if (known > 0) continue
        const listed = evaluate(split.files, env)
        if (listed._tag !== "Value" || !Array.isArray(listed.value) || !listed.value.every((f): f is string => typeof f === "string")) continue
        for (const files of batchFiles(listed.value, split.shards, this.timings()(split.suite))) {
          this.ctx.storage.sql.exec("insert into batch(job, files) values(?,?)", job.id, JSON.stringify(files))
        }
      }
    })
  }

  /** The commit of every `checkout.ref`, by job. It has to be on a protected branch: nothing else is ever deployed. */
  private async refs(plan: Plan): Promise<Record<string, string | { readonly problem: string }>> {
    const out: Record<string, string | { readonly problem: string }> = {}
    const spec = this.spec
    for (const job of plan.pipelines.find((p) => p.name === spec.pipeline)?.jobs ?? []) {
      if (job.effect._tag !== "Once" || job.checkout._tag !== "Commit" || job.checkout.ref === undefined) continue
      const ref = evaluate(job.checkout.ref, { event: spec.event, inputs: spec.inputs, outputs: () => undefined, statuses: () => undefined, files: factsOracle(spec.facts), timings: () => ({}) })
      if (ref._tag !== "Value" || typeof ref.value !== "string") { out[job.id] = { problem: "checkout.ref has to be known when the run starts: use an input or an event field" }; continue }
      const sha = await this.hub().commitOf(ref.value)
      out[job.id] = sha === null ? { problem: `checkout.ref: there is no ${ref.value}` } : await this.hub().protectedCommit(sha) ? sha : { problem: `checkout.ref: ${ref.value} is not on a protected branch` }
    }
    return out
  }
  private shaOf(job: Job): string {
    const ref = this.get<Record<string, string | object>>("refs")?.[job.id]
    return typeof ref === "string" ? ref : this.spec.sha
  }

  // ── The reducer, its state and its outbox, in one transaction ───────────────

  /** Timings read once at admit, so the matrix evaluates the same all run. */
  private timings(): (suite: string) => Readonly<Record<string, number>> {
    return (suite) => this.get<Record<string, Record<string, number>>>("timings")?.[suite] ?? {}
  }

  private async apply(event: RunInput): Promise<void> {
    const plan = await this.plan()
    const spec = this.spec
    let freed: ReadonlyArray<Size> = []
    let done = false
    this.ctx.storage.transactionSync(() => {
      const state = this.get<ExtendedRunState>("state")
      if (state === undefined) return
      const now = Date.now()
      const next = step(plan, state, event, now, { files: factsOracle(spec.facts), evaluate, timings: this.timings() })
      this.set("state", next.state)
      freed = this.trackTimes(plan, state, next.state, now)
      done = next.state.phase === "done"
      if (event._tag === "Rejected") this.note(event.instance, event.reason)
      for (const c of next.commands) {
        if (c._tag === "WakeAt") { this.set("wakeAt", c.at); continue }
        if (c._tag === "Publish") { this.set("dirty", true); continue }
        this.ctx.storage.sql.exec("insert into out(due, json) values(?,?)", now, JSON.stringify(c))
      }
    })
    await this.schedule()
    this.ctx.waitUntil(this.drain())
    // A finished job frees a machine, and a finished run has no waiter left in the Hub's queue.
    if (freed.length > 0) this.ctx.waitUntil(this.hub().machineFree())
    if (done) {
      this.ctx.waitUntil(this.hub().leaveWait(this.spec.id))
      this.ctx.waitUntil(this.sendJobMetrics())
    }
    if (this.get("dirty") === true) this.publishSoon(this.get<ExtendedRunState>("state")?.phase === "done")
    if (event._tag !== "Tick") for (const g of this.gates()) if (g.at <= Date.now()) this.ctx.waitUntil(this.gate(g.instance))
  }

  /** Returns the machine sizes a job finished on: the Hub's queue hears that its room is back. */
  private trackTimes(plan: Plan, before: ExtendedRunState, after: ExtendedRunState, now: number): ReadonlyArray<Size> {
    const times = this.get<Record<string, Times>>("times") ?? {}
    const freed: Array<Size> = []
    for (const e of after.instances) {
      const key = metaKey(e.key)
      const t: Times = { ...times[key] }
      const old = before.instances.find((b) => metaKey(b.key) === key)?.state
      if (e.state._tag === "Attempting" && old?._tag !== "Attempting") t.queuedAt = now
      if (e.state._tag === "Attempting" && e.state.state._tag === "Claimed" && t.startedAt === undefined) t.startedAt = now
      if (e.state._tag === "Finished" && old?._tag !== "Finished") {
        t.finishedAt = now
        const job = plan.pipelines.find((p) => p.name === after.pipeline)?.jobs.find((j) => j.id === e.key.job)
        const size = job === undefined || job.host === "isolate" ? null : sizeOf(job.machine)
        if (size !== null) freed.push(size)
        if (e.state.reusedFrom !== undefined) this.ctx.waitUntil(this.hub().stat("reused", null))
      }
      if (e.state._tag === "AwaitingApproval" && old?._tag !== "AwaitingApproval") {
        if (this.get(about("ready", e.key)) === undefined) this.set(about("ready", e.key), now)
        this.set(about("gate", e.key), now)
      }
      if (e.state._tag === "Attempting" && e.state.state._tag === "Claimed") this.set(about("claimed", e.key), true)
      times[key] = t
    }
    this.set("times", times)
    return freed
  }

  private async schedule(): Promise<void> {
    const wake = this.get<number>("wakeAt")
    const due = this.ctx.storage.sql.exec<{ due: number | null }>("select min(due) as due from out").one().due
    const gate = Math.min(...this.gates().map((g) => g.at), Infinity)
    const times = [wake, gate === Infinity ? undefined : gate, due === null ? undefined : due + 2_000, this.get("dirty") === true ? Date.now() + 5_000 : undefined].filter((t): t is number => t !== undefined)
    if (times.length > 0) await this.ctx.storage.setAlarm(Math.max(Date.now() + 50, Math.min(...times)))
  }

  private async drain(): Promise<void> {
    while (this.draining !== undefined) await this.draining
    this.draining = this.drainOnce().finally(() => { this.draining = undefined })
    await this.draining
  }
  private async drainOnce(): Promise<void> {
    const rows = this.ctx.storage.sql.exec<{ id: number; tries: number; json: string }>("select id, tries, json from out where due <= ? order by id limit 64", Date.now()).toArray()
    await Promise.all(rows.map(async (row) => {
      try {
        await this.perform(JSON.parse(row.json) as Command)
        this.ctx.storage.sql.exec("delete from out where id = ?", row.id)
      } catch (e) {
        console.error("command failed", row.json.slice(0, 200), message(e))
        this.ctx.storage.sql.exec("update out set tries = tries + 1, due = ? where id = ?", Date.now() + Math.min(30_000, 500 * 2 ** row.tries), row.id)
        await this.schedule()
      }
    }))
  }

  override async alarm(): Promise<void> {
    if (this.get("spec") === undefined || this.get("state") === undefined) return
    await this.admit()
    const wake = this.get<number>("wakeAt")
    if (wake !== undefined && wake <= Date.now() + 50) { this.ctx.storage.kv.delete("wakeAt"); await this.apply({ _tag: "Tick" }) }
    await this.drain()
    for (const g of this.gates()) if (g.at <= Date.now() + 50) await this.gate(g.instance)
    if (this.get("dirty") === true) this.publishSoon()
    await this.schedule()
  }

  private async perform(c: Command): Promise<void> {
    switch (c._tag) {
      case "Launch": return this.launch(c.attempt, c.instance)
      case "Cancel": await this.attemptStub(c.attempt).cancel(); return
      case "Destroy": this.lostBatches(c.attempt); await this.attemptStub(c.attempt).finish(); return
      case "Lookup": {
        const grant = this.get<ExtendedRunState>("state")!.grants[c.instance.job]
        const job = this.find(await this.plan(), c.instance.job)
        const hit = grant === undefined || grant.cacheRead.length === 0 ? null : await reuse.get(this.env.BUCKET, { repo: this.spec.repository, scopes: grant.cacheRead, key: await this.reuseKey(c.key, job?.image) })
        const value = hit as { run: string; outputs: Record<string, Schema.Json> } | null
        return this.apply({ _tag: "LookedUp", instance: c.instance, key: c.key, hit: value === null ? Option.none() : Option.some(value) })
      }
      case "Remember": {
        const grant = this.get<ExtendedRunState>("state")!.grants[c.instance.job]
        const scope = grant === undefined ? null : writeScopeOf(grant)
        if (scope === null) return
        const job = this.find(await this.plan(), c.instance.job)
        await reuse.put(this.env.BUCKET, { repo: this.spec.repository, scope, key: await this.reuseKey(c.key, job?.image) }, { run: this.spec.id, outputs: c.outputs })
        return
      }
      case "AcquireLock": {
        const waiting = this.get<ExtendedRunState>("state")?.instances.some((e) => metaKey(e.key) === metaKey(c.instance) && e.state._tag === "AwaitingLock")
        if (waiting !== true) return
        // Not granted means queued: the Hub tells `lockGranted` when it is this one's turn.
        if (await this.hub().acquireLock(c.lock, c.holder, this.spec.id, c.instance) && !(await this.lockGranted(c.instance))) await this.hub().releaseLock(c.lock, c.holder)
        return
      }
      case "ReleaseLock": return this.hub().releaseLock(c.lock, c.holder)
      case "Evaluate": case "WakeAt": case "Publish": return
    }
  }
  /** A pass on another toolchain or OCI image is not this work's pass. */
  private async reuseKey(key: string, image?: Job["image"]): Promise<string> {
    return sha256(`${await toolchainDigest()}\n${image?._tag === "Oci" ? `${image.ref}\n` : ""}${key}`)
  }

  // ── A dynamic split's queue ────────────────────────────────────────────────

  private queueRows(job: string): Queue {
    return this.ctx.storage.sql.exec<{ id: number; files: string; attempt: string | null; done: number }>(
      "select id, files, attempt, done from batch where job = ? order by id", job,
    ).toArray().map((row) => ({ id: row.id, files: JSON.parse(row.files) as ReadonlyArray<string>, attempt: row.attempt, done: row.done !== 0 }))
  }

  private writeRows(before: Queue, after: Queue): void {
    for (const row of changedRows(before, after)) {
      this.ctx.storage.sql.exec("update batch set attempt = ?, done = ? where id = ?", row.attempt, row.done ? 1 : 0, row.id)
    }
  }

  /** The attempt ended without a report: whatever batch it still held goes back, so another machine runs those files. */
  private lostBatches(attempt: string): void {
    this.ctx.storage.transactionSync(() => {
      for (const row of this.ctx.storage.sql.exec<{ job: string }>("select distinct job from batch where attempt = ? and done = 0", attempt).toArray()) {
        const before = this.queueRows(row.job)
        this.writeRows(before, lost(before, attempt))
      }
    })
  }

  /** The attempt reported: what it held ran, so no later machine repeats it. */
  private settledBatches(attempt: string): void {
    this.ctx.storage.transactionSync(() => {
      for (const row of this.ctx.storage.sql.exec<{ job: string }>("select distinct job from batch where attempt = ? and done = 0", attempt).toArray()) {
        const before = this.queueRows(row.job)
        this.writeRows(before, settled(before, attempt))
      }
    })
  }

  /**
   * The next batch for one machine, or `done`. Called by the attempt over `/sync` with the lease, so a machine that
   * was cancelled, or whose attempt is over, gets nothing and stops. `request` makes the answer idempotent: the same
   * ask again returns the batch it already had, because a machine that asked twice must not strand a batch it cannot
   * hold. `values` are the job's step expressions with this batch's files as the shard's, so `${shard.files}` is the
   * batch and nothing else in the job changes between batches.
   */
  async batch(attempt: string, request: string): Promise<BatchReply> {
    const state = this.get<ExtendedRunState>("state")
    const entry = state?.instances.find((e) => e.state._tag === "Attempting" && e.state.attempt === attempt)
    if (state === undefined || entry === undefined || entry.state._tag !== "Attempting" || entry.state.state._tag !== "Claimed") return { done: true }
    const plan = await this.plan()
    const job = this.find(plan, entry.key.job)
    const split = job === undefined ? undefined : dynamicSplit(job)
    if (job === undefined || split === undefined) return { done: true }
    const answer = this.ctx.storage.transactionSync(() => {
      const saved = this.ctx.storage.sql.exec<{ batch: number | null }>("select batch from batchask where request = ?", request).toArray()[0]
      const before = this.queueRows(job.id)
      // A machine asks only after the batch it ran finished, so its earlier batch is settled here: a machine lost now
      // returns only the batch it was working on, and the retry does not repeat files it already ran.
      const carried = saved === undefined ? settled(before, attempt) : before
      const taken = takeBatch(carried, { attempt, saved: saved === undefined ? undefined : saved.batch })
      if (saved === undefined) {
        const leased = "done" in taken.answer ? null : taken.answer.id
        this.ctx.storage.sql.exec("insert or replace into batchask(request, batch) values(?,?)", request, leased)
        this.writeRows(before, taken.queue)
      }
      return taken.answer
    })
    if ("done" in answer) return answer
    const element = { ...elementRecord(state.extra.instances[metaKey(entry.key)]?.element), files: answer.files }
    const env = toEvaluateEnv(plan, state, element, factsOracle(this.spec.facts), undefined, this.timings())
    const value = (n: ExprNode): Schema.Json | undefined => { const v = evaluate(n, env); return v._tag === "Value" ? v.value : undefined }
    return { ...answer, values: valuesOf(job, job.steps, value) }
  }

  // ── Launch ─────────────────────────────────────────────────────────────────

  private find(plan: Plan, id: string): Job | undefined { return plan.pipelines.find((p) => p.name === this.spec.pipeline)?.jobs.find((j) => j.id === id) }

  /** The pack for a commit, made once per run: every job of a run checks out the same commit, and the R2 object is shared. */
  private packFor(job: Job, git: GitGrant): Promise<StoredPack | undefined> | undefined {
    // A depth-1 checkout is what nearly every job asks for, and the only depth whose pack holds one commit.
    if (job.checkout._tag !== "Commit" || job.checkout.depth !== 1) return undefined
    const sha = this.shaOf(job)
    const known = this.packs.get(sha)
    if (known !== undefined) return known
    const made = makeCheckoutPack({
      bucket: asBucket(this.env.BUCKET), repository: this.spec.repository, sha, depth: 1,
      token: (contents) => Effect.tryPromise(() => this.hub().gitToken(this.spec.repository, git.installationId, contents)).pipe(Effect.map(Redacted.make)),
    })
    this.packs.set(sha, made)
    // A pack slower than the deadline is not wasted: a later job of the run takes it from the map, and one that
    // never comes settles into undefined, so nothing here can reject.
    this.ctx.waitUntil(made)
    return made
  }

  /** The pack if it is ready by `deadline`: later than that, the runner's own fetch would already have finished. */
  private async byDeadline(pack: Promise<StoredPack | undefined> | undefined, deadline: number): Promise<StoredPack | undefined> {
    if (pack === undefined) return undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    const wait = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), Math.max(0, deadline - Date.now())) })
    return Promise.race([pack, wait]).finally(() => { if (timer !== undefined) clearTimeout(timer) })
  }

  private async launch(attempt: string, instance: InstanceKey): Promise<void> {
    const plan = await this.plan()
    const state = this.get<ExtendedRunState>("state")!
    const declared = this.find(plan, instance.job)
    const job = declared === undefined ? undefined : withServiceDisk(declared)
    const grant = state.grants[instance.job]
    const entry = state.instances.find((e) => e.key.job === instance.job && e.key.key === instance.key)
    if (job === undefined || grant === undefined || entry?.state._tag !== "Attempting" || entry.state.attempt !== attempt) return
    // A Job.compute never asks for a machine: the bundle itself runs in a Dynamic Worker. Its launch takes no
    // capacity, waiting and resting from here on.
    if (job.host === "isolate") return this.startCompute(attempt, instance, job, plan, state)
    const size = sizeOf(job.machine)
    if (size === null) return this.launchFailed(attempt, "rejected", `no machine has ${job.machine.cpu} CPU, ${job.machine.memoryMiB} MiB and ${job.machine.diskMiB} MiB of disk`)
    const meta = state.extra.instances[metaKey(instance)]
    const failed = meta?.flakyFrom === undefined ? undefined : this.get<{ readonly files?: ReadonlyArray<string> }>(`tests:${meta.flakyFrom}`)
    const element = launchElement(meta, failed, job.matrix?.over._tag === "Split", dynamicSplit(job) !== undefined)
    const env = toEvaluateEnv(plan, state, element, factsOracle(this.spec.facts), undefined, this.timings())
    const value = (n: Job["when"]): Schema.Json | undefined => { const v = evaluate(n, env); return v._tag === "Value" ? v.value : undefined }
    const write = writeScopeOf(grant)
    const baseKey = job.base === undefined ? undefined : value(job.base.key)
    const internet = grant.network._tag === "Open"
    const hosts = grant.network._tag === "Hosts" ? grant.network.hosts : []
    const git: GitGrant = { repository: this.spec.repository, installationId: this.spec.installation, contents: job.effect._tag === "Once" && grant.github["contents"] === "write" ? "write" : "read" }
    const deploy = await this.beforeDeploy(job, grant, instance)
    if (deploy._tag !== "Go") return this.launchFailed(attempt, deploy._tag === "Refused" ? "rejected" : "capacity", deploy.reason)
    const url = internet ? this.env.PUBLIC_URL : "http://cf-ci.internal"
    const stub = this.attemptStub(attempt)

    // A job with `from` starts on the producer's files: no checkout. A snapshot replaces the base and cannot
    // be baked; an archive starts on the normal base (bake allowed) and is restored into the workspace folder.
    // Until the producer has saved either, the launch waits.
    const from = job.from
    const producer = from === undefined ? undefined : this.get<{ readonly snapshot: string; readonly bytes: number } | { readonly archive: { readonly object: string; readonly sha256: string; readonly bytes: number } } | { readonly failed: string }>(`workspace:${from}`)
    if (from !== undefined && producer === undefined) return this.launchFailed(attempt, "capacity", `waiting for the workspace of ${from}`)
    if (producer !== undefined && "failed" in producer) return this.launchFailed(attempt, "rejected", `the workspace of ${from} was not saved: ${producer.failed}`)
    const workspace = producer !== undefined
    const workspaceSnapshot = producer !== undefined && "snapshot" in producer ? producer.snapshot : undefined
    const fromArchive = producer !== undefined && "archive" in producer ? producer.archive : undefined
    // The pack is made while the machine boots. Ready in time it spares the runner a GitHub round trip it cannot
    // overlap with anything; late or failed, the claim carries none and the runner fetches as it always did.
    const packDeadline = Date.now() + PACK_WAIT_MILLIS
    const packPromise = workspace ? undefined : this.packFor(job, git)

    // The body needs only `restored` from base(): cache lookups, artifact heads and token
    // signing run beside base() with a placeholder, fixed up once base() answers.
    const basePromise = this.hub().base({ name: baseKey === undefined ? "" : job.base!.name, key: this.baseIdentity(job, plan.bundle, baseKey, value), ...(job.effect._tag === "Once" ? { read: ["trusted"], write: "trusted" } : { read: grant.cacheRead, write }), size })
    const claimPromise = this.claimBody(plan, job, grant, value, { url, number: entry.state.number, restored: false, baseKey: baseKey === undefined ? null : String(baseKey), write, deployment: deploy.deployment, attempt, workspace, fromArchive, dynamic: dynamicSplit(job) !== undefined && !hasFiles(element) })
    claimPromise.catch(() => undefined) // it only reads, and may outlive a base() that fails
    const base = await basePromise
    if (base.restingUntil !== undefined) return this.launchFailed(attempt, "capacity", `${size} machines are resting until ${new Date(base.restingUntil).toISOString()}: Cloudflare had none`, true)
    if (!base.ready) return this.launchFailed(attempt, "capacity", "the toolchain disk is being built")
    // A job starting on disks looks at the bake first. The claim is only local
    // reads, but it is awaited before the machine boots, so only jobs naming
    // disks pay that wait; every other job keeps today's parallel start.
    // A snapshot consumer starts from the producer's snapshot: there is nothing to bake.
    let snapshot = workspaceSnapshot ?? base.snapshot
    let baked: Record<string, number> | null = null
    let early: { body: ClaimBody; objects: Record<string, string>; diskObjects: Record<string, string> } | null = null
    if (job.disks.length > 0 && workspaceSnapshot === undefined) {
      early = await claimPromise
      const hits = (early.body.disks ?? []).filter((d) => d.hit !== undefined)
      if (hits.length > 0) {
        const { checkout: _checkout, turbo: _turbo, artifacts: _artifacts, ...kept } = early.body
        const answer = await this.hub().bake({
          snapshot: base.snapshot, size, disks: hits.map((d) => ({ name: d.name, gen: d.gen })),
          body: {
            ...kept, job: { ...job, steps: [], caches: [], services: [], nestedContainers: false, image: { _tag: "Host" } },
            caches: [], env: {}, disks: hits.map((d) => ({ ...d, save: false, baked: false })),
            base: { key: "", restored: true, build: true },
          },
          git, internet, hosts,
        })
        if (answer !== null) { snapshot = answer.snapshot; baked = answer.gens }
      }
    }
    // The machine boots while the runner's instructions are stored; whichever is second costs nothing.
    // `claim` waits for `prepare`, so a claim that beats it only waits.
    const startPromise = stub.start({ attempt, owner: { _tag: "Run", run: this.spec.id }, mode: "job", size, snapshot, internet, hosts, injected: grant.secrets.flatMap((s) => (s._tag === "Injected" ? s.hosts : [])), imageWrites: this.spec.provenance === "protected", deadlineMillis: Math.min(job.timeoutMillis, grant.maxMillis) })
    const preparedPromise = (early === null ? claimPromise : Promise.resolve(early)).then(async (claim) => {
      let body = claim.body.base === undefined ? claim.body : { ...claim.body, base: { ...claim.body.base, restored: workspaceSnapshot !== undefined ? true : base.restored } }
      if (baked !== null) {
        const gens = baked
        body = {
          ...body,
          disks: (body.disks ?? []).map((d) => {
            const gen = gens[d.name]
            if (gen === undefined) return d
            const { hit: _hit, ...kept } = d
            // Started behind the newest generation: the Hub would drop its save, so it makes none.
            return { ...kept, gen, baked: true, save: kept.save && gen === d.gen }
          }),
        }
      }
      const pack = await this.byDeadline(packPromise, packDeadline)
      if (pack !== undefined && body.checkout !== undefined) {
        const exp = Math.floor(Date.now() / 1000) + Math.ceil(Math.min(job.timeoutMillis, grant.maxMillis) / 1000) + 900
        const token = await signToken(Redacted.make(this.env.SIGNING_KEY), { use: "get", object: pack.object, exp })
        body = { ...body, checkout: { ...body.checkout, pack: { url: `${url}/blob?token=${encodeURIComponent(token)}`, sha256: pack.sha256, bytes: pack.bytes } } }
      }
      await stub.prepare({ job: body, git, cacheObjects: claim.objects, diskObjects: claim.diskObjects })
      return { body, objects: claim.objects }
    })
    const [startedSettled, preparedSettled] = await Promise.allSettled([startPromise, preparedPromise])
    if (startedSettled.status === "rejected") throw startedSettled.reason
    const started = startedSettled.value
    if (!started.ok) {
      // A workspace snapshot is not a base: its loss fails the consumer instead of retiring a base snapshot.
      if (workspaceSnapshot !== undefined && started.kind === "snapshot-gone") return this.launchFailed(attempt, "rejected", `the workspace of ${from} is gone`)
      if (started.kind === "snapshot-gone" && base.snapshot !== null) await this.hub().snapshotGone(base.snapshot)
      if (started.kind === "capacity" || started.kind === "rate-limited") this.ctx.waitUntil(this.hub().rest(size))
      return this.launchFailed(attempt, started.kind, started.message, started.kind === "full" || started.kind === "capacity")
    }
    if (base.restingUntil !== undefined || (base.restFailures ?? 0) > 0) this.ctx.waitUntil(this.hub().started(size))
    if (preparedSettled.status === "rejected") throw preparedSettled.reason
    const claim = preparedSettled.value
    const times = this.get<Record<string, Times>>("times") ?? {}
    const { reason: waitedFor, ...rest } = times[metaKey(instance)] ?? {}
    if (waitedFor !== undefined) this.set("times", { ...times, [metaKey(instance)]: rest }) // it waits no longer
    this.set(`snapshot:${attempt}`, snapshot)
    if (base.build !== null) {
      const body: ClaimBody = { ...claim.body, job: { ...job, steps: [], caches: [] }, caches: [], disks: [], base: { key: claim.body.base?.key ?? "", restored: false, build: true } }
      this.ctx.waitUntil(this.hub().build(base.build, body, git, internet, hosts, base.snapshot, size))
    }
    await this.apply({ _tag: "Launched", attempt: attempt as never, sandbox: attempt })
    // A machine started: this instance no longer waits, and the next waiter may take the room it leaves later.
    this.ctx.waitUntil(this.hub().leaveWait(this.spec.id, instance))
    this.ctx.waitUntil(this.hub().machineFree())
  }
  /**
   * A Job.compute: the pipeline bundle already stored at the plan's digest, run in a Dynamic Worker with no
   * bindings, no secrets and no network. The claim is the same point of no return as a machine's; the report
   * (success, a thrown error or a timeout) is the same report the reducer handles for every job.
   */
  private async startCompute(attempt: string, instance: InstanceKey, job: Job, plan: Plan, state: ExtendedRunState): Promise<void> {
    try { await this.startComputeInner(attempt, instance, job, plan, state) } catch (e) { console.error(`compute ${job.id}: ${message(e)}`); throw e }
  }

  private async startComputeInner(attempt: string, instance: InstanceKey, job: Job, plan: Plan, state: ExtendedRunState): Promise<void> {
    const step = job.steps[0]
    if (step === undefined || step._tag !== "Program") return this.launchFailed(attempt, "rejected", `job "${job.id}" has no compute program`)
    if (this.env.LOADER === undefined) return this.launchFailed(attempt, "rejected", "this install has no Worker Loader binding: Job.compute needs the LOADER binding from deploy/alchemy.run.ts")
    let bundle: Uint8Array
    try {
      bundle = await content.get(this.env.BUCKET, plan.bundle)
    } catch (e) {
      return this.launchFailed(attempt, "rejected", `the pipeline bundle could not be read: ${message(e)}`)
    }
    const env = toEvaluateEnv(plan, state, state.extra.instances[metaKey(instance)]?.element, factsOracle(this.spec.facts), job, this.timings())
    const entry = state.instances.find((e) => e.key.job === instance.job && e.key.key === instance.key)
    await runCompute({
      loader: this.env.LOADER, bundle, attempt,
      attemptNumber: entry?.state._tag === "Attempting" ? entry.state.number : 1,
      repository: this.spec.repository, sha: this.shaOf(job), job, step,
      planDigest: this.spec.plan, bundleDigest: plan.bundle,
      evaluate: (node) => evaluate(node, env),
      claim: (leaseUntil) => this.claimed(attempt, leaseUntil),
      report: (report) => {
        // A compute has no step log, so its failure is kept as the job's reason, where the console and API show it.
        if (report.status !== "success") {
          this.note(instance, `compute: ${report.failure?.message ?? report.status}`)
          this.noteFailure(instance, report.failure?.message ?? report.status)
        }
        return this.apply({ _tag: "Reported", attempt: attempt as AttemptId, report })
      },
    })
  }

  /** What a base's disk depends on. Step ids name the job they are in, so they are left out: jobs share a base. */
  private baseIdentity(job: Job, bundle: string, key: Schema.Json | undefined, value: (n: Job["when"]) => Schema.Json | undefined): string {
    if (job.base === undefined) return ""
    const exprs = (ns: ReadonlyArray<Job["when"]>) => ns.map((n) => value(n) ?? null)
    const steps = job.base.steps.map((s) => {
      switch (s._tag) {
        case "Exec": return ["Exec", exprs(s.argv), s.cwd ?? null, value(s.when) ?? null]
        case "Shell": return ["Shell", s.script, exprs(s.args), value(s.when) ?? null]
        case "Program": return ["Program", s.id, bundle, Object.entries(s.input).map(([k, n]) => [k, value(n) ?? null]), value(s.when) ?? null]
        default: return [s._tag]
      }
    })
    return JSON.stringify([
      key ?? null,
      steps,
      job.network,
      Object.entries(job.env).map(([k, n]) => [k, value(n) ?? null]),
      ...(job.services.length === 0 ? [] : [job.services.map((s) => s.ref).sort()]),
      ...(job.image._tag === "Oci" ? [job.image.ref] : []),
    ])
  }

  /** `machine`: the launch found no machine (our cap or Cloudflare's), so the Hub's queue takes the order and this
   *  attempt's fallback is its slow timer, not the 2 s ask every run made before. */
  private async launchFailed(attempt: string, kind: "full" | "capacity" | "rate-limited" | "rejected" | "ambiguous" | "snapshot-gone", text: string, machine = false): Promise<void> {
    this.reason(attempt, text)
    if (kind === "rejected") console.error(`launch rejected ${attempt}: ${text}`)
    await this.apply({ _tag: "LaunchFailed", attempt: attempt as never, error: new LaunchError({ kind, message: text }), ...(machine ? { waitMillis: WAIT_FALLBACK_MILLIS } : {}) })
    if (!machine) return
    const e = this.entryOf(attempt)
    if (e === undefined || e.state._tag !== "Attempting" || e.state.state._tag !== "Lost") return
    const job = this.find(await this.plan(), e.key.job)
    const size = job === undefined ? null : sizeOf(job.machine)
    if (size !== null) await this.waitFor(attempt, e.key, size)
  }
  /** Take (or keep) a place in the Hub's machine queue and say where it is. A Hub failure loses only the place:
   *  the reducer's fallback timer still retries. */
  private async waitFor(attempt: string, instance: InstanceKey, size: Size): Promise<void> {
    try {
      const { position, count } = await this.hub().queueWait({ run: this.spec.id, instance, attempt, size, priority: waitPriority(this.spec.event) })
      this.note(instance, `waiting for capacity: position ${position} of ${count}`)
      this.set("dirty", true)
      this.publishSoon()
    } catch (e) {
      console.error("queue wait", message(e))
    }
  }
  private reason(attempt: string, text: string): void {
    const e = this.entryOf(attempt)
    if (e !== undefined) this.note(e.key, text)
  }
  private note(instance: InstanceKey, text: string): void {
    const times = this.get<Record<string, Times>>("times") ?? {}
    times[metaKey(instance)] = { ...times[metaKey(instance)], reason: text.slice(0, 1000) }
    this.set("times", times)
  }
  private noteFailure(instance: InstanceKey, text: string): void {
    const times = this.get<Record<string, Times>>("times") ?? {}
    times[metaKey(instance)] = { ...times[metaKey(instance)], failureMessage: text.slice(0, 1000) }
    this.set("times", times)
  }
  /** The snapshot is saved after the verdict, so the producer is usually Finished by then, not Attempting. */
  private producerOf(attempt: string) {
    return this.get<ExtendedRunState>("state")?.instances.find((i) => "attempt" in i.state && i.state.attempt === attempt)
  }
  private entryOf(attempt: string) {
    return this.get<ExtendedRunState>("state")?.instances.find((i) => i.state._tag === "Attempting" && i.state.attempt === attempt)
  }

  // ── Deploys ────────────────────────────────────────────────────────────────

  /** Instances whose gate is to be asked, and when. Only while they wait. */
  private gates(): ReadonlyArray<{ readonly instance: InstanceKey; readonly at: number }> {
    return (this.get<ExtendedRunState>("state")?.instances ?? []).flatMap((e) => {
      const at = e.state._tag === "AwaitingApproval" && e.state.environment !== undefined ? this.get<number>(about("gate", e.key)) : undefined
      return at === undefined ? [] : [{ instance: e.key, at }]
    })
  }
  private async ask(environment: string, instance: InstanceKey): Promise<GateResult> {
    const facts = await this.hub().environment(environment, this.spec.ref)
    return gateOf(environment, facts as EnvironmentFacts, {
      ref: this.spec.ref, sha: this.spec.sha, kind: String(this.spec.event["kind"]), actor: this.spec.actor,
      approvals: this.get<ReadonlyArray<GateApproval>>(about("approvals", instance)) ?? [], readyAt: this.get<number>(about("ready", instance)) ?? Date.now(), now: Date.now(),
    })
  }
  private gating = new Set<string>()
  private async gate(instance: InstanceKey): Promise<void> {
    const key = metaKey(instance)
    const job = this.find(await this.plan(), instance.job)
    if (job?.effect._tag !== "Once" || job.effect.environment === undefined || this.gating.has(key)) return
    this.gating.add(key)
    try {
      this.ctx.storage.kv.delete(about("gate", instance))
      const g = await this.ask(job.effect.environment, instance)
      const by = this.get<ReadonlyArray<GateApproval>>(about("approvals", instance))?.at(-1)?.login ?? "rules"
      if (g.tag === "Allowed") return await this.apply({ _tag: "Approved", instance, by, plan: this.spec.plan as never })
      if (g.tag === "Denied") return await this.apply({ _tag: "Rejected", instance, reason: g.reason })
      if (g.tag === "WaitUntil") this.set(about("gate", instance), g.at)
      this.note(instance, g.tag === "WaitUntil" ? `waits until ${new Date(g.at).toISOString()}` : `${g.selfReviewBlocked ? "not by the person who started it; " : ""}needs approval by ${g.reviewers.join(", ")}`)
      this.set("dirty", true)
    } catch (e) {
      this.note(instance, `the environment could not be read: ${message(e)}`)
      this.set(about("gate", instance), Date.now() + 10_000)
    } finally { this.gating.delete(key) }
    await this.schedule()
  }

  /** The last look before a machine starts. Rules may have changed while the lock was waited for. */
  private async beforeDeploy(job: Job, grant: Grant, instance: InstanceKey): Promise<{ readonly _tag: "Go"; readonly deployment: number | undefined } | { readonly _tag: "Refused" | "Later"; readonly reason: string }> {
    if (job.effect._tag !== "Once" || job.effect.environment === undefined) return { _tag: "Go", deployment: undefined }
    const environment = job.effect.environment
    try {
      const g = await this.ask(environment, instance)
      if (g.tag === "Denied") return { _tag: "Refused", reason: g.reason }
      if (g.tag !== "Allowed") return { _tag: "Refused", reason: `the rules of environment ${environment} changed while this waited` }
      const have = await this.vault().list(this.repository(), environment)
      const missing = have.ok ? grant.secrets.filter((s) => !have.value.some((h) => h.name === s.name)).map((s) => s.name) : []
      if (!have.ok) return { _tag: "Later", reason: `the vault did not answer: ${have.reason}` }
      if (missing.length > 0) return { _tag: "Refused", reason: `not set in environment ${environment}: ${missing.join(", ")}` }
      const held = this.get<number>(about("deployment", instance))
      if (held !== undefined) return { _tag: "Go", deployment: held }
      const fired = this.spec.event["deployment"] as { id: number; environment: string } | undefined
      const made = this.spec.event["kind"] === "deployment" && fired?.environment === environment ? { ok: true as const, id: fired.id }
        : await this.hub().deployment({ sha: this.shaOf(job), environment, requires: job.effect.requires, key: { run: this.spec.id, job: instance.job, key: instance.key } })
      if (!made.ok) return { _tag: "Refused", reason: made.reason }
      this.set(about("deployment", instance), made.id)
      return { _tag: "Go", deployment: made.id }
    } catch (e) { return { _tag: "Later", reason: `GitHub could not be asked: ${message(e)}` } }
  }
  private repository(): string { return this.spec.repository.toLowerCase() }
  private vault() { return this.env.VAULT.getByName(this.repository(), { locationHint: config().locationHint }) }

  /** For the Attempt alone, and only while it is this run's. Null: ask again. */
  async secrets(attempt: string): Promise<SecretMaterial | null> {
    const e = this.entryOf(attempt)
    const grant = e === undefined ? undefined : this.get<ExtendedRunState>("state")?.grants[e.key.job]
    const environment = grant?.environments[0]
    if (e === undefined || grant === undefined || environment === undefined || grant.secrets.length === 0) return null
    const opened = await this.vault().open(this.repository(), environment, grant.secrets.map((s) => s.name), { run: this.spec.id, attempt, job: e.key.job, actor: this.spec.actor })
    if (!opened.ok) { this.note(e.key, `secrets: ${opened.reason}`); return null }
    return secretMaterial(grant.secrets, opened.value) ?? null
  }

  /** False: nobody waits for it any more, and the Hub takes it back. */
  async lockGranted(instance: InstanceKey): Promise<boolean> {
    if (this.get("state") === undefined) return false
    await this.apply({ _tag: "LockGranted", instance })
    const state = this.get<ExtendedRunState>("state")
    return state?.extra.instances[metaKey(instance)]?.lockHeld === true
  }

  /** The Approve button. Who may is GitHub's answer: an environment's reviewers, or for a fork's run anyone who may write. */
  async press(login: string): Promise<void> {
    for (const e of this.get<ExtendedRunState>("state")?.instances ?? []) {
      if (e.state._tag !== "AwaitingApproval") continue
      if (e.state.environment === undefined) {
        if (await this.hub().mayWrite(login)) await this.apply({ _tag: "Approved", instance: e.key, by: login, plan: this.spec.plan as never })
        continue
      }
      const facts = await this.hub().environment(e.state.environment, this.spec.ref) as EnvironmentFacts
      const reviewers = facts._tag === "Found" ? facts.environment.rules.flatMap((r) => (r.kind === "required_reviewers" ? r.reviewers : [])) : []
      const teams = await this.hub().teamsOf(login, reviewers.flatMap((r) => (r.type === "Team" ? [r.name] : [])))
      if (teams.length === 0 && !reviewers.some((r) => r.type === "User" && r.name.toLowerCase() === login.toLowerCase())) continue
      const held = this.get<ReadonlyArray<GateApproval>>(about("approvals", e.key)) ?? []
      this.set(about("approvals", e.key), [...held.filter((a) => a.login !== login), { login, at: Date.now(), teams }])
      await this.gate(e.key)
    }
  }

  /** Posts what changed. Called by the publisher, so one at a time, and again until GitHub has it. */
  private async postDeployments(plan: Plan): Promise<void> {
    const state = this.get<ExtendedRunState>("state")
    for (const e of state?.instances ?? []) {
      const id = this.get<number>(about("deployment", e.key))
      const job = this.find(plan, e.key.job)
      if (id === undefined || state === undefined || job?.effect._tag !== "Once") continue
      const view = deploymentView(e.state, this.get(about("claimed", e.key)) === true)
      if (this.get<string>(about("posted", e.key)) === JSON.stringify(view)) continue
      const url = job.effect.url === undefined ? undefined : evaluate(job.effect.url, toEvaluateEnv(plan, state, state.extra.instances[metaKey(e.key)]?.element, factsOracle(this.spec.facts), undefined, this.timings()))
      const environmentUrl = url?._tag === "Value" ? httpsUrl(url.value) : undefined
      await this.hub().deploymentStatus(id, { state: view.state, description: view.description, logUrl: `${this.env.PUBLIC_URL}/#/run/${this.spec.id}`, ...(environmentUrl === undefined ? {} : { environmentUrl }) })
      this.set(about("posted", e.key), JSON.stringify(view))
    }
  }

  private async claimBody(plan: Plan, job: Job, grant: Grant, value: (n: Job["when"]) => Schema.Json | undefined, o: { url: string; number: number; restored: boolean; baseKey: string | null; write: string | null; deployment: number | undefined; attempt: string; workspace: boolean; fromArchive?: { readonly object: string; readonly sha256: string; readonly bytes: number } | undefined; dynamic?: boolean }): Promise<{ body: ClaimBody; objects: Record<string, string>; diskObjects: Record<string, string> }> {
    const spec = this.spec
    const values = valuesOf(job, [...job.steps, ...(job.base?.steps ?? [])], value)
    const env: Record<string, string> = {}
    for (const [k, n] of Object.entries(job.env)) { const v = value(n); if (v !== undefined && v !== null) env[k] = typeof v === "string" ? v : JSON.stringify(v) }
    const key = Redacted.make(this.env.SIGNING_KEY)
    const exp = Math.floor(Date.now() / 1000) + Math.ceil(Math.min(job.timeoutMillis, grant.maxMillis) / 1000) + 900
    const objects: Record<string, string> = {}
    const cacheHits: Record<string, { readonly key: string; readonly object: string; readonly sha256: string; readonly bytes: number; readonly layers: ReadonlyArray<CacheLayer> }> = {}
    const caches = await Promise.all(job.caches.map(async (c) => {
      const k = value(c.key)
      const name = c.name
      if (typeof k !== "string") return { name, key: "", paths: c.paths, save: false }
      // `cache: "write"` and deploys read nothing: a lookup over no scopes throws, so there is none.
      const found = grant.cacheRead.length === 0 ? null : await cache.lookup(this.env.BUCKET, { repo: spec.repository, scopes: grant.cacheRead, name, key: k, restore: c.restore })
      // Fire-and-forget: the sweep reads it tomorrow, and the launch never waits for it.
      if (found !== null) {
        this.ctx.waitUntil(this.hub().cacheUsed(found.object))
        cacheHits[name] = {
          key: found.key,
          object: found.object,
          sha256: found.sha256,
          bytes: found.bytes,
          layers: found.layers ?? [{ object: found.object, sha256: found.sha256, bytes: found.bytes }],
        }
      }
      if (o.write !== null) objects[name] = cache.objectKey({ repo: spec.repository, scope: o.write, name, key: k })
      return {
        name, key: k, paths: c.paths, save: o.write !== null && found?.key !== k,
        ...(found === null ? {} : { hit: { key: found.key, sha256: found.sha256, url: `${o.url}/blob?token=${encodeURIComponent(await signToken(key, { use: "get", object: found.object, exp }))}` } }),
      }
    }))
    this.set(`cacheHits:${o.attempt}`, cacheHits)
    this.set(`cacheObjects:${o.attempt}`, objects)
    const turbo = !job.remoteCache.includes("turbo") ? undefined : {
      api: `${o.url}/turbo`, team: "cf-ci", readOnly: o.write === null,
      token: await signToken(key, { use: "turbo", repo: spec.repository, read: [...grant.cacheRead], write: o.write, exp }),
    }
    // Disks read the trusted scope only, and only protected code past a passing verdict writes: pull requests and forks read.
    const diskObjects: Record<string, string> = {}
    const readable = grant.cacheRead.includes("trusted")
    const writable = o.write === "trusted" && job.effect._tag !== "Once"
    const diskRows: Record<string, { readonly gen: number; readonly object: string; readonly sha256: string; readonly bytes: number }> = job.disks.length > 0 ? await this.hub().disks(job.disks.map((d) => d.name)) : {}
    const disks = await Promise.all(job.disks.map(async (d) => {
      const row = readable ? diskRows[d.name] : undefined
      if (writable) diskObjects[d.name] = diskObjectKey(spec.repository, d.name, o.attempt)
      return {
        name: d.name, path: d.path, gen: row?.gen ?? 0, baked: false, save: writable,
        ...(row === undefined ? {} : { hit: { url: `${o.url}/blob?token=${encodeURIComponent(await signToken(key, { use: "get", object: row.object, exp }))}`, sha256: row.sha256, bytes: row.bytes } }),
      }
    }))
    return {
      objects, diskObjects,
      body: {
        plan: spec.plan as never, bundle: plan.bundle, job, values, env, redact: turbo === undefined ? [] : [turbo.token],
        ...(await this.artifactClaims(plan, job, value, o.url, key, exp)),
        ...(job.base === undefined ? {} : { base: { key: o.baseKey ?? "", restored: o.restored, build: false } }),
        // A consumer starts on the producer's files: no checkout. A job another job names in `from` is snapshotted or archived.
        ...(job.checkout._tag === "None" || o.workspace ? {} : { checkout: { url: `${o.url}/git/${spec.repository}`, sha: this.shaOf(job), depth: job.checkout.depth } }),
        ...(o.fromArchive === undefined ? {} : { fromArchive: { url: `${o.url}/blob?token=${encodeURIComponent(await signToken(key, { use: "get", object: o.fromArchive.object, exp }))}`, sha256: o.fromArchive.sha256, bytes: o.fromArchive.bytes } }),
        ...(plan.pipelines.some((p) => p.jobs.some((j) => j.from === job.id)) ? { workspace: true } : {}),
        ...(o.deployment === undefined ? {} : { deploymentId: o.deployment }),
        caches, disks, ...(turbo === undefined ? {} : { turbo }),
        commitMillis: FROZEN_MILLIS, seed: FROZEN_SEED, attempt: o.number, repository: spec.repository,
        ...(o.dynamic === true ? { dynamic: true } : {}),
      },
    }
  }

  /** A download for every ArtifactGet whose `from` names an upload of this pipeline. The others fail at their step. */
  private async artifactClaims(
    plan: Plan, job: Job, value: (n: Job["when"]) => Schema.Json | undefined, url: string, key: Key, exp: number,
  ): Promise<{ readonly artifacts?: Record<string, { readonly url: string; readonly sha256: string; readonly name: string; readonly bytes: number }> }> {
    const gets = [...job.steps, ...(job.base?.steps ?? [])].filter((s) => s._tag === "ArtifactGet")
    if (gets.length === 0) return {}
    const uploads = new Set(plan.pipelines.find((p) => p.name === this.spec.pipeline)?.jobs.flatMap((j) => j.steps).filter((s) => s._tag === "ArtifactPut").map((s) => s.id as string))
    const found = await Promise.all(gets.map(async (s) => [s.id as string, await resolveArtifactClaim({
      uploads, from: s.from, evaluated: value(s.from),
      head: async (object) => {
        const held = await this.env.BUCKET.head(object)
        const digest = held?.customMetadata?.["sha256"] ?? ""
        return held === null || digest === "" ? null : { size: held.size, sha256: digest }
      },
      signUrl: async (object) => `${url}/blob?token=${encodeURIComponent(await signToken(key, { use: "get", object, exp }))}`,
    })] as const))
    return { artifacts: Object.fromEntries(found.flatMap(([id, a]) => (a === undefined ? [] : [[id, a] as const]))) }
  }

  // ── From attempts and people ───────────────────────────────────────────────

  private async trusted(attempt: string, report: JobReport): Promise<JobReport> {
    const entry = this.get<ExtendedRunState>("state")?.instances.find((e) => e.state._tag === "Attempting" && e.state.attempt === attempt)
    const job = entry === undefined ? undefined : this.find(await this.plan(), entry.key.job)
    if (job === undefined) return report // the reducer ignores an attempt it does not know
    const uploads = job.steps.some((s) => s._tag === "ArtifactPut") ? await this.attemptStub(attempt).artifacts() : []
    const trustedReport = { ...report, outputs: trustedOutputs({ steps: job.steps, attempt, outputs: report.outputs, confirmed: new Set(uploads.map((a) => a.name)) }) }
    // A failure whose failed tests are all known flaky is retried once: tag it so the reducer grants one extra retry.
    if (report.status !== "failure" || report.failure === undefined) return trustedReport
    const tests = this.get<{ readonly suite: string; readonly failed: ReadonlyArray<string>; readonly files?: ReadonlyArray<string> }>(`tests:${attempt}`)
    if (tests === undefined || tests.failed.length === 0) return trustedReport
    // A dynamic shard has no file list of its own to narrow: without the failed files its retry would take whatever the
    // queue has left, and an empty queue would pass it vacuously. There is nothing to retry, so the failure stands.
    if (dynamicSplit(job) !== undefined && (tests.files ?? []).length === 0) return trustedReport
    const known = await this.hub().flakyOf(tests.suite, tests.failed)
    if (!tests.failed.every((id) => known.includes(id))) return trustedReport
    return { ...trustedReport, failure: { step: report.failure.step, tag: "Flaky", message: `flaky: ${tests.failed.slice(0, 5).join(", ")}: ${report.failure.message}` } }
  }

  /** The point of no return: false means this attempt is no longer wanted, and no user code may start. */
  async claimed(attempt: string, leaseUntil: number): Promise<boolean> {
    const now = Date.now()
    const before = this.entryOf(attempt)
    if (before !== undefined) {
      const times = this.get<Record<string, Times>>("times") ?? {}
      const key = metaKey(before.key)
      const cur = times[key] ?? {}
      if (cur.claimedAt === undefined) {
        this.set("times", { ...times, [key]: { ...cur, claimedAt: now } })
      }
    }
    await this.apply({ _tag: "Claimed", attempt: attempt as never, leaseUntil })
    const e = this.get<ExtendedRunState>("state")?.instances.find((i) => i.state._tag === "Attempting" && i.state.attempt === attempt)
    return e?.state._tag === "Attempting" && e.state.state._tag === "Claimed"
  }

  /** Reports an attempt's verdict with optional timing and resource stats. */
  async reported(attempt: string, report: JobReport, timing?: AttemptTiming): Promise<void> {
    if (report.status !== "success" && report.failure?.message !== undefined) {
      const entry = this.entryOf(attempt)
      if (entry !== undefined) this.noteFailure(entry.key, report.failure.message)
    }
    if (timing !== undefined) {
      this.set(`timing:${attempt}`, timing)
      const e = this.entryOf(attempt)
      if (e !== undefined) {
        const times = this.get<Record<string, Times>>("times") ?? {}
        const key = metaKey(e.key)
        const cur = times[key] ?? {}
        this.set("times", {
          ...times,
          [key]: {
            ...cur,
            ...(timing.claimedAt !== undefined ? { claimedAt: timing.claimedAt } : {}),
            ...(timing.bootMillis !== undefined ? { bootMs: timing.bootMillis } : {}),
          },
        })
      }
    }
    this.settledBatches(attempt)
    await this.apply({ _tag: "Reported", attempt: attempt as never, report: await this.trusted(attempt, report) })
    this.ctx.waitUntil(this.overhead(attempt))
  }

  /** Records or clears a held/preview state for an attempt. */
  async attemptHeld(attempt: string, held: { readonly until: number; readonly previewPort?: number } | null): Promise<void> {
    if (held === null) this.ctx.storage.kv.delete(`held:${attempt}`)
    else this.set(`held:${attempt}`, held)
    this.set("dirty", true)
    this.publishSoon()
  }

  /** Signs a PUT URL for an attempt's cache/delta/disk/artifact upload. */
  async presign(
    attempt: string,
    kind: "cache" | "disk" | "artifact" | "workspace",
    name: string,
    digest: string,
    bytes: number,
    delta?: { readonly baseSha256?: string; readonly deleted?: ReadonlyArray<string> },
  ): Promise<string | null> {
    const state = this.get<ExtendedRunState>("state")
    const entry = state?.instances.find((e) => e.state._tag === "Attempting" && e.state.attempt === attempt)
    if (state === undefined || entry === undefined) return null
    const grant = state.grants[entry.key.job]
    if (grant === undefined) return null
    const writeScope = writeScopeOf(grant)
    const baseUrl = grant.network._tag === "Open" ? this.env.PUBLIC_URL : "http://cf-ci.internal"
    if (kind === "cache") {
      if (writeScope === null) return null
      let object: string | undefined
      if (delta?.baseSha256 !== undefined) {
        object = cacheDeltaObjectKey(this.spec.repository, writeScope, name, `${digest.slice(0, 16)}-${randomToken()}`)
        this.set(`cacheDelta:${attempt}:${name}`, { object, baseSha256: delta.baseSha256, sha256: digest, bytes, ...(delta.deleted !== undefined ? { deleted: delta.deleted } : {}) })
      } else {
        object = this.get<Record<string, string>>(`cacheObjects:${attempt}`)?.[name]
      }
      if (object === undefined) return null
      const token = await signToken(Redacted.make(this.env.SIGNING_KEY), { use: "put", object, maxBytes: bytes, exp: Math.floor(Date.now() / 1000) + 3600 })
      return `${baseUrl}/blob?token=${encodeURIComponent(token)}&sha256=${digest}`
    }
    return null
  }

  /** Commits a cache manifest when a delta layer was uploaded for `attempt`. */
  async cacheSaved(
    attempt: string,
    name: string,
    key: string,
    digest: string,
    bytes: number,
    delta?: { readonly baseSha256?: string; readonly deleted?: ReadonlyArray<string> },
  ): Promise<void> {
    if (delta?.baseSha256 === undefined) return
    const state = this.get<ExtendedRunState>("state")
    const entry = state?.instances.find((e) => "attempt" in e.state && e.state.attempt === attempt)
    if (state === undefined || entry === undefined) return
    const grant = state.grants[entry.key.job]
    const writeScope = grant === undefined ? null : writeScopeOf(grant)
    if (writeScope === null) return
    const hit = this.get<Record<string, { readonly layers: ReadonlyArray<CacheLayer> }>>(`cacheHits:${attempt}`)?.[name]
    const pending = this.get<{ readonly object: string }>(`cacheDelta:${attempt}:${name}`)
    if (hit === undefined || pending === undefined) return
    const layers: Array<CacheLayer> = [
      ...hit.layers,
      { object: pending.object, sha256: digest, bytes, ...(delta.deleted !== undefined && delta.deleted.length > 0 ? { deleted: delta.deleted } : {}) },
    ]
    if (layers.length > MAX_CACHE_LAYERS) return
    await cacheWriteManifest(asBucket(this.env.BUCKET), { repo: this.spec.repository, scope: writeScope, name, key, layers })
  }

  /** Writes a zero-byte manifest alias when a cache's contents did not change under a new key. */
  async cacheUnchanged(attempt: string, name: string, key: string): Promise<void> {
    const state = this.get<ExtendedRunState>("state")
    const entry = state?.instances.find((e) => "attempt" in e.state && e.state.attempt === attempt)
    if (state === undefined || entry === undefined) return
    const grant = state.grants[entry.key.job]
    const writeScope = grant === undefined ? null : writeScopeOf(grant)
    if (writeScope === null) return
    const hit = this.get<Record<string, { readonly layers: ReadonlyArray<CacheLayer> }>>(`cacheHits:${attempt}`)?.[name]
    if (hit === undefined || hit.layers.length === 0) return
    await cacheWriteManifest(asBucket(this.env.BUCKET), { repo: this.spec.repository, scope: writeScope, name, key, layers: hit.layers })
  }

  async fromAttempt(attempt: string, m: OwnerMessage): Promise<void> {
    switch (m._tag) {
      case "Reported": {
        // The machine ran to its verdict: whatever batch it held is done, even when the verdict is a failure, so no
        // other machine repeats those files. A batch it never reported goes back through Destroy (`lostBatches`).
        this.settledBatches(attempt)
        await this.apply({ _tag: "Reported", attempt: attempt as never, report: await this.trusted(attempt, m.report) })
        this.ctx.waitUntil(this.overhead(attempt))
        return
      }
      case "LeaseExpired": return this.apply({ _tag: "LeaseExpired", attempt: attempt as never, liveness: m.liveness })
      case "LaunchFailed": {
        const snapshot = this.get<string>(`snapshot:${attempt}`)
        if (m.kind === "snapshot-gone" && snapshot !== undefined) await this.hub().snapshotGone(snapshot)
        // The reducer ignores a launch failure once a machine was seen; the unclaimed window relaunches it.
        return this.launchFailed(attempt, m.kind, m.message, m.kind === "capacity")
      }
      case "TestTimes": {
        // The failed ids (capped) are what a later retry names; the Hub keeps the averages and the flaky set.
        const failed = m.cases.filter((c) => c.status === "failed").map((c) => c.id).slice(0, 1000)
        // Their files, capped alike: a flaky retry reruns these files, not the whole shard. Absent on an older record.
        const files = [...new Set(m.cases.flatMap((c) => (c.status === "failed" && c.file !== undefined ? [c.file] : [])))].slice(0, 1000)
        this.set(`tests:${attempt}`, { suite: m.suite, failed, files })
        await this.hub().testTimes({ suite: m.suite, sha: this.spec.sha, files: m.files, cases: m.cases })
        return
      }
      case "HubDone": case "HubFailed": return
      case "WorkspaceSaved": {
        const e = this.producerOf(attempt)
        if (e !== undefined) this.set(`workspace:${e.key.job}`, "snapshot" in m ? { snapshot: m.snapshot, bytes: m.bytes } : { archive: m.archive })
        return
      }
      case "WorkspaceFailed": {
        const e = this.producerOf(attempt)
        if (e !== undefined) this.set(`workspace:${e.key.job}`, { failed: m.reason })
        return
      }
      case "DiskSaved": await this.hub().diskSaved({ ...m, run: this.spec.id }); return
    }
  }
  private async overhead(attempt: string): Promise<void> {
    const state = this.get<ExtendedRunState>("state")
    const e = state?.instances.find((i) => i.state._tag === "Finished" && i.state.attempt === attempt)
    if (e === undefined) return
    const t = await this.attemptStub(attempt).times()
    if (t.firstStepAt === undefined) return
    const times = this.get<Record<string, Times>>("times") ?? {}
    const overheadMs = t.firstStepAt - t.startedAt
    times[metaKey(e.key)] = { ...times[metaKey(e.key)], overheadMs }
    this.set("times", times)
    await this.hub().stat("job", overheadMs)
  }

  exists(): boolean { return this.get("spec") !== undefined }

  async cancel(by: string, instance?: InstanceKey): Promise<void> {
    if (this.get("state") === undefined) { this.set("cancelled", true); await this.publish(); return }
    await this.apply({ _tag: "CancelRequested", by, ...(instance === undefined ? {} : { instance }) })
    // A cancelled job that is still in the Hub's machine queue must not be offered a machine later.
    this.ctx.waitUntil(this.hub().leaveWait(this.spec.id, instance))
  }
  /** The Hub offered this waiter a machine: try the launch now instead of at the fallback timer. */
  async capacityReady(instance: InstanceKey): Promise<void> {
    if (this.get("state") === undefined) return
    await this.apply({ _tag: "CapacityReady", instance })
  }
  /** The operator's token. It is not a GitHub person, so it cannot stand in for an environment's reviewer. */
  async approve(by: string, instance: InstanceKey): Promise<boolean> {
    const s = this.get<ExtendedRunState>("state")?.instances.find((e) => metaKey(e.key) === metaKey(instance))?.state
    if (s?._tag !== "AwaitingApproval" || s.environment !== undefined) return false
    await this.apply({ _tag: "Approved", instance, by, plan: this.spec.plan as never })
    return true
  }
  resolve(by: string, instance: InstanceKey, as: "success" | "failure"): Promise<void> { return this.apply({ _tag: "Resolved", instance, as, by }) }
  succeeded(): Record<string, Record<string, Schema.Json>> {
    const out: Record<string, Record<string, Schema.Json>> = {}
    for (const e of this.get<ExtendedRunState>("state")?.instances ?? []) if (e.state._tag === "Finished" && e.state.status === "success") out[metaKey(e.key)] = { ...e.state.outputs }
    return out
  }

  // ── Views ──────────────────────────────────────────────────────────────────

  private async status(): Promise<"queued" | "running" | "waiting" | "success" | "failure" | "cancelled" | "rejected"> {
    const state = this.get<ExtendedRunState>("state")
    if (state === undefined) return this.get("cancelled") === true ? "cancelled" : "queued"
    if (state.phase === "rejected") return "rejected"
    if (state.phase === "planning") return "queued"
    if (state.phase !== "done") return state.phase === "waiting-for-person" ? "waiting" : "running"
    const verdict = verdictOf(await this.plan(), state)
    if (verdict === "success") return "success"
    return state.instances.some((e) => e.state._tag === "Finished" && e.state.status === "failure") ? "failure" : state.instances.some((e) => e.state._tag === "Finished" && e.state.status === "cancelled") ? "cancelled" : "failure"
  }

  async view() {
    const spec = this.spec
    const plan = await this.plan()
    const state = this.get<ExtendedRunState>("state")
    const times = this.get<Record<string, Times>>("times") ?? {}
    const status = await this.status()
    const done = status === "success" || status === "failure" || status === "cancelled" || status === "rejected"
    const starts = Object.values(times).flatMap((t) => t.startedAt ?? [])
    const ends = Object.values(times).flatMap((t) => t.finishedAt ?? [])
    const publishedAt = this.get<number>("publishedAt")
    const jobs = (state?.instances ?? []).map((e) => {
      const s = e.state
      const job = this.find(plan, e.key.job)
      const name = e.key.job.split("/").slice(1).join("/")
      const t = times[metaKey(e.key)] ?? {}
      const attempt = s._tag === "Attempting" || s._tag === "Unknown" ? s.attempt : s._tag === "Finished" ? s.attempt : undefined
      const attemptTiming = attempt === undefined ? undefined : this.get<AttemptTiming>(`timing:${attempt}`)
      const stats = attemptTiming?.stats
      const held = attempt === undefined ? undefined : this.get<{ readonly until: number; readonly previewPort?: number }>(`held:${attempt}`)
      const claimedAt = attemptTiming?.claimedAt ?? t.claimedAt
      const bootMs = attemptTiming?.bootMillis ?? t.bootMs
      const durationMs = t.startedAt !== undefined && t.finishedAt !== undefined ? Math.max(0, t.finishedAt - t.startedAt) : stats?.wallMs
      const costUsd = job !== undefined && job.host !== "isolate" && durationMs !== undefined ? estimateCostUsd(job.machine, durationMs) : undefined
      const machineSize = job === undefined || job.host === "isolate" ? null : sizeOf(job.machine)
      const sizeAdvice: SizeAdvice | undefined = machineSize !== null && stats?.cpuMs !== undefined && stats?.peakMemoryBytes !== undefined && durationMs !== undefined
        ? recommendMachineSize([{ cpuMs: stats.cpuMs, wallMs: stats.wallMs ?? durationMs, peakMemoryBytes: stats.peakMemoryBytes }], machineSize)
        : undefined
      const status = s._tag === "Blocked" ? "blocked" : s._tag === "LookingUp" ? "lookup" : s._tag === "AwaitingApproval" ? "approval" : s._tag === "AwaitingLock" ? "lock" : s._tag === "Unknown" ? "unknown"
        : s._tag === "Finished" ? s.status : s.state._tag === "Claimed" || s.state._tag === "Reported" ? "running" : "starting"
      const timeline = {
        ...(spec.deliveredAt === undefined ? {} : { deliveredAt: spec.deliveredAt }),
        ...(t.queuedAt === undefined ? {} : { queuedAt: t.queuedAt }),
        ...(t.startedAt === undefined ? {} : { startedAt: t.startedAt }),
        ...(claimedAt === undefined ? {} : { claimedAt }),
        ...(bootMs === undefined ? {} : { bootMs }),
        ...(t.finishedAt === undefined ? {} : { finishedAt: t.finishedAt }),
        ...(publishedAt === undefined ? {} : { publishedAt }),
      }
      return {
        job: e.key.job as string, name: e.key.key === "" ? name : `${name} (${e.key.key})`, key: e.key.key, status: status as string,
        ...(t.reason === undefined || s._tag === "Finished" && s.status === "success" ? {} : { reason: t.reason }),
        ...(t.failureMessage === undefined || s._tag === "Finished" && s.status === "success" ? {} : { failureMessage: t.failureMessage }),
        ...(s._tag === "Finished" && s.reusedFrom !== undefined ? { reusedFrom: s.reusedFrom } : {}),
        ...(s._tag === "Unknown" || s._tag === "AwaitingApproval" ? { since: s.since } : {}), needs: (job?.needs ?? []) as ReadonlyArray<string>,
        ...(attempt === undefined ? {} : { attempt: attempt as string, attemptNumber: (state?.extra.instances[metaKey(e.key)]?.nextAttempt ?? 2) - 1 }),
        ...(t.queuedAt === undefined ? {} : { queuedAt: t.queuedAt }), ...(t.startedAt === undefined ? {} : { startedAt: t.startedAt }),
        ...(t.finishedAt === undefined ? {} : { finishedAt: t.finishedAt }), ...(t.overheadMs === undefined ? {} : { overheadMs: t.overheadMs }),
        ...(stats?.cpuMs === undefined ? {} : { cpuMs: stats.cpuMs }),
        ...(stats?.userMs === undefined ? {} : { userMs: stats.userMs }),
        ...(stats?.systemMs === undefined ? {} : { systemMs: stats.systemMs }),
        ...(stats?.peakMemoryBytes === undefined ? {} : { peakMemoryBytes: stats.peakMemoryBytes }),
        ...(costUsd === undefined ? {} : { costUsd }),
        ...(sizeAdvice === undefined ? {} : { sizeAdvice }),
        timeline,
        ...(held === undefined ? {} : { heldUntil: held.until, ...(held.previewPort === undefined ? {} : { previewPort: held.previewPort }) }),
        source: { file: job?.source.file ?? "ci/index.ts", line: job?.source.line ?? 1 },
      }
    })
    const totalCostUsd = jobs.reduce((sum, j) => sum + (j.costUsd ?? 0), 0)
    const hasCost = jobs.some((j) => j.costUsd !== undefined)
    return {
      run: {
        id: spec.id, repository: spec.repository, pipeline: spec.pipeline, event: String(spec.event["kind"] ?? ""), sha: spec.sha, ref: spec.ref, title: spec.title, actor: spec.actor, status,
        createdAt: this.get<number>("createdAt") ?? 0, ...(starts.length === 0 ? {} : { startedAt: Math.min(...starts) }), ...(done && ends.length > 0 ? { finishedAt: Math.max(...ends) } : {}),
        ...(spec.deliveredAt === undefined ? {} : { deliveredAt: spec.deliveredAt }),
        ...(publishedAt === undefined ? {} : { publishedAt }),
        ...(hasCost ? { costUsd: Math.round(totalCostUsd * 1_000_000) / 1_000_000 } : {}),
      },
      problems: this.get<ReadonlyArray<{ file: string; line: number; message: string }>>("problems") ?? [],
      jobs,
    }
  }

  private async sendJobMetrics(): Promise<void> {
    try {
      const plan = await this.plan()
      const state = this.get<ExtendedRunState>("state")
      const times = this.get<Record<string, Times>>("times") ?? {}
      if (state === undefined) return
      const metrics: Array<{ readonly job: string; readonly size: Size; readonly cpuMs: number; readonly wallMs: number; readonly peakMemoryBytes: number; readonly costUsd: number }> = []
      for (const e of state.instances) {
        if (e.state._tag !== "Finished" || e.state.attempt === undefined) continue
        const job = this.find(plan, e.key.job)
        const size = job === undefined || job.host === "isolate" ? null : sizeOf(job.machine)
        if (job === undefined || size === null) continue
        const t = times[metaKey(e.key)] ?? {}
        const timing = this.get<AttemptTiming>(`timing:${e.state.attempt}`)
        const stats = timing?.stats
        const wallMs = stats?.wallMs ?? (t.startedAt !== undefined && t.finishedAt !== undefined ? Math.max(0, t.finishedAt - t.startedAt) : 0)
        const costUsd = estimateCostUsd(job.machine, wallMs)
        metrics.push({
          job: e.key.job as string,
          size,
          cpuMs: stats?.cpuMs ?? 0,
          wallMs,
          peakMemoryBytes: stats?.peakMemoryBytes ?? 0,
          costUsd,
        })
      }
      if (metrics.length > 0) await this.hub().reportMetrics(this.spec.repository, metrics)
    } catch (e) {
      console.error("reportMetrics", message(e))
    }
  }

  /** One publisher at a time. A change that lands while one is being sent is sent right after it. */
  private publishSoon(immediate = false): void {
    if (this.publishing !== undefined) {
      // The run's last publish skips the debounce: cut short a sleep already under way. A publish in
      // flight still runs to completion, and the loop below sends the final state right after it.
      if (immediate) for (const wake of this.publishWaiters.splice(0)) wake()
      return
    }
    this.publishing = (async () => {
      if (!immediate) await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          const index = this.publishWaiters.indexOf(done)
          if (index >= 0) this.publishWaiters.splice(index, 1)
          resolve()
        }, 150)
        const done = (): void => {
          clearTimeout(timer)
          resolve()
        }
        this.publishWaiters.push(done)
      })
      do { await this.publish() } while (this.get("dirty") === true)
    })().catch((e: unknown) => { console.error("publish", message(e)) }).finally(() => {
      this.publishing = undefined
      if (this.get("dirty") === true) this.ctx.waitUntil(this.schedule())
    })
    this.ctx.waitUntil(this.publishing)
  }
  private async publish(): Promise<void> {
    this.set("dirty", false)
    let again = false
    try {
      const v = await this.view()
      const plan = await this.plan()
      const pipeline = plan.pipelines.find((p) => p.name === this.spec.pipeline)
      const done = ["success", "failure", "cancelled", "rejected"].includes(v.run.status)
      if (this.get("state") !== undefined) await this.postDeployments(plan).catch((e: unknown) => { console.error("deployment status", message(e)); again = true })
      const listed = this.hub().runChanged(v.run.id, v.run as unknown as Schema.Json, done)
      const checkId = this.get<number>("checkId")
      const mark: Record<string, string> = { success: "passed", failure: "failed", cancelled: "cancelled", skipped: "skipped", running: "running", unknown: "unknown: needs a person", approval: "needs approval" }
      const secs = (j: (typeof v.jobs)[number]) => (j.startedAt !== undefined && j.finishedAt !== undefined ? `${((j.finishedAt - j.startedAt) / 1000).toFixed(1)} s` : "")
      const rows = v.jobs.map((j) => `| ${j.name.replaceAll("|", "\\|")} | ${mark[j.status] ?? j.status}${j.reusedFrom === undefined ? "" : " (reused)"}${j.reason === undefined || (j.status !== "failure" && j.status !== "approval") ? "" : `: ${j.reason.replaceAll("|", "\\|").replaceAll("\n", " ")}`} | ${secs(j)} |`)
      const failures = done && v.run.status !== "success" ? await this.failureText(v.jobs) : ""
      const title = done
        ? v.run.status === "success"
          ? pipeline?.statusDescriptions?.success ?? "success"
          : v.run.status === "cancelled"
            ? "cancelled"
            : pipeline?.statusDescriptions?.failure ?? "failure"
        : pipeline?.statusDescriptions?.pending ?? (v.run.status === "waiting" ? "Waiting for approval" : "Running")
      const check = await this.hub().checkRun(this.spec.installation, {
        ...(checkId === undefined ? {} : { id: checkId }),
        name: pipeline?.statusContext ?? `cf-ci / ${this.spec.pipeline}`, headSha: this.spec.sha, externalId: `run:${v.run.id}`,
        status: done ? "completed" : v.run.status === "queued" ? "queued" : "in_progress",
        ...(done ? { conclusion: v.run.status === "success" ? "success" as const : v.run.status === "cancelled" ? "cancelled" as const : "failure" as const } : {}),
        detailsUrl: `${this.env.PUBLIC_URL}/#/run/${v.run.id}`,
        actions: done ? [] : [
          ...(v.jobs.some((j) => j.status === "approval") ? [{ label: "Approve", description: "Let the waiting jobs start", identifier: "approve" }] : []),
          { label: "Cancel", description: "Cancel this run", identifier: "cancel" },
        ],
        output: {
          title,
          summary: [...(v.problems.length === 0 ? [] : [v.problems.map((p) => `- \`${p.file}:${p.line}\` ${p.message}`).join("\n"), ""]), "| Job | Result | Time |", "| --- | --- | --- |", ...rows].join("\n"),
          ...(failures === "" ? {} : { text: failures }),
          annotations: done ? v.problems.slice(0, 50).map((p) => ({ path: p.file, startLine: Math.max(1, p.line), endLine: Math.max(1, p.line), level: "failure" as const, message: p.message })) : [],
        },
      })
      if (check > 0) this.set("checkId", check)
      const finished = new Set(["success", "failure", "cancelled", "skipped"])
      for (const job of pipeline?.jobs ?? []) {
        const status = job.commitStatus
        if (status === undefined) continue
        if (this.get<boolean>(`jobStatus:${job.id}`) === true) continue
        const entries = v.jobs.filter((j) => j.job === job.id)
        if (entries.length === 0 || entries.some((j) => !finished.has(j.status))) continue
        if (entries.every((j) => j.status === "skipped")) continue
        const hasFailure = entries.some((j) => j.status === "failure")
        const hasCancelled = entries.some((j) => j.status === "cancelled")
        const failure = entries.find((j) => j.status === "failure" && j.failureMessage !== undefined)?.failureMessage
        const description = hasFailure
          ? failure ?? status.failureDescription ?? "Failed"
          : hasCancelled
            ? status.failureDescription ?? "Cancelled"
            : status.successDescription ?? "All checks passed"
        const conclusion = hasFailure ? "failure" as const : hasCancelled ? "cancelled" as const : "success" as const
        await this.hub().checkRun(this.spec.installation, {
          name: status.context, headSha: this.spec.sha, externalId: `run:${v.run.id}:${job.id}`,
          status: "completed", conclusion,
          detailsUrl: `${this.env.PUBLIC_URL}/#/run/${v.run.id}`,
          output: { title: description, summary: description },
        })
        this.set(`jobStatus:${job.id}`, true)
      }
      this.set("publishedAt", Date.now())
      await listed
      this.notifyRun(v)
      if (again && this.get<number>("statusTries") !== 20) { this.set("statusTries", (this.get<number>("statusTries") ?? 0) + 1); throw new Error("a deployment status was not posted") }
    } catch (e) {
      this.set("dirty", true)
      await this.schedule()
      throw e
    }
  }
  private notifyRun(v: { readonly run: { readonly id: string; readonly repository: string; readonly pipeline: string; readonly status: string; readonly sha: string; readonly ref: string; readonly actor: string }; readonly jobs: ReadonlyArray<{ readonly status: string }> }): void {
    const targets = parseNotificationTargets(this.env.NOTIFY_WEBHOOKS)
    if (targets.length === 0) return
    const payload = {
      repository: v.run.repository,
      runId: v.run.id,
      pipeline: v.run.pipeline,
      status: v.run.status,
      sha: v.run.sha,
      ref: v.run.ref,
      actor: v.run.actor,
      url: `${this.env.PUBLIC_URL}/#/run/${v.run.id}`,
    }
    const sendOnce = (dedupKey: string, event: NotificationEvent) => {
      if (this.get(dedupKey) === true) return
      this.set(dedupKey, true)
      this.ctx.waitUntil(sendNotifications(targets, event, payload).catch((e: unknown) => console.error("notify", message(e))))
    }
    if (v.run.status === "success") sendOnce(`notified:${v.run.status}`, "run.completed")
    else if (v.run.status === "failure" || v.run.status === "cancelled" || v.run.status === "rejected") sendOnce(`notified:${v.run.status}`, "run.failed")
    else if (v.run.status === "waiting") sendOnce(`notified:${v.run.status}`, "run.approval_required")
    if (v.jobs.some((j) => j.status === "unknown")) sendOnce("notified:unknown", "run.unknown")
  }
  private async failureText(jobs: ReadonlyArray<{ readonly name: string; readonly status: string; readonly attempt?: string }>): Promise<string> {
    const out: string[] = []
    for (const j of jobs.filter((x) => x.status === "failure" && x.attempt !== undefined).slice(0, 5)) {
      const tail = await this.attemptStub(j.attempt!).tail(60)
      out.push(`### ${j.name}`, "```text", tail.replaceAll("```", "'''"), "```")
    }
    return out.join("\n").slice(0, 60_000)
  }
}
