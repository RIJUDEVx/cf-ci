import type { AdmissionRequest, Command, Grant, InstanceKey, Plan, PlanJob, PlanStep } from "@cf-ci/plan"
import { Denied, evaluate, LaunchError } from "@cf-ci/plan"
import { initial, metaKey, step, toEvaluateEnv, verdictOf, type ExtendedRunState, type RunInput } from "@cf-ci/run"
import { cache, reuse, signToken } from "@cf-ci/blobs"
import { DurableObject } from "cloudflare:workers"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import type * as Schema from "effect/Schema"
import type { ClaimBody, GitGrant, OwnerMessage, Size } from "./attempt.ts"
import { config, type Env, type Provenance } from "./config.ts"
import type { FileFacts } from "./facts.ts"
import { FROZEN_MILLIS, FROZEN_SEED } from "./frozen.ts"
import { factsOracle } from "./hub.ts"
import { toolchainDigest } from "./toolchain.ts"
import { message, sha256 } from "./util.ts"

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
}
type Job = PlanJob
interface Times { queuedAt?: number; startedAt?: number; finishedAt?: number; overheadMs?: number; reason?: string }

export const grantAll = async (plan: Plan, spec: RunSpec): Promise<{ readonly ok: true; readonly grants: Record<string, Grant> } | { readonly ok: false; readonly problems: ReadonlyArray<{ file: string; line: number; message: string }> }> => {
  const grants: Record<string, Grant> = {}
  const problems: Array<{ file: string; line: number; message: string }> = []
  const pipeline = plan.pipelines.find((p) => p.name === spec.pipeline)
  for (const job of pipeline?.jobs ?? []) {
    const request: AdmissionRequest = {
      repository: spec.repository, pipeline: spec.pipeline, provenance: spec.provenance,
      code: { provenance: spec.provenance, ref: spec.ref, sha: spec.sha },
      actor: { kind: "github", id: spec.actor }, event: spec.event["kind"] === "push" ? "Push" : "PullRequest", job,
    }
    if (job.checkout._tag === "Commit" && job.checkout.ref !== undefined) { problems.push({ ...job.source, message: `job "${job.id}": checkout.ref is not supported yet` }); continue }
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

export class Run extends DurableObject<Env> {
  private planCache: Plan | undefined
  private publishing: Promise<void> | undefined
  private draining: Promise<void> | undefined

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    ctx.storage.sql.exec("create table if not exists out(id integer primary key autoincrement, due integer, tries integer default 0, json text)")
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
    const granted = await grantAll(plan, spec)
    if (!granted.ok) {
      this.set("problems", granted.problems)
      await this.apply({ _tag: "PlanFailed", error: new Denied({ reason: granted.problems.map((p) => p.message).join("; ") }) })
      return
    }
    await this.apply({ _tag: "Planned", digest: spec.plan as never, grants: granted.grants, keep: spec.reuseOutputs, keptFrom: spec.attemptOf ?? "" })
  }

  // ── The reducer, its state and its outbox, in one transaction ───────────────

  private async apply(event: RunInput): Promise<void> {
    const plan = await this.plan()
    const spec = this.spec
    this.ctx.storage.transactionSync(() => {
      const state = this.get<ExtendedRunState>("state")
      if (state === undefined) return
      const now = Date.now()
      const next = step(plan, state, event, now, { files: factsOracle(spec.facts), evaluate })
      this.set("state", next.state)
      this.trackTimes(state, next.state, now)
      for (const c of next.commands) {
        if (c._tag === "WakeAt") { this.set("wakeAt", c.at); continue }
        if (c._tag === "Publish") { this.set("dirty", true); continue }
        this.ctx.storage.sql.exec("insert into out(due, json) values(?,?)", now, JSON.stringify(c))
      }
    })
    await this.schedule()
    this.ctx.waitUntil(this.drain())
    if (this.get("dirty") === true) this.publishSoon()
  }

  private trackTimes(before: ExtendedRunState, after: ExtendedRunState, now: number): void {
    const times = this.get<Record<string, Times>>("times") ?? {}
    for (const e of after.instances) {
      const key = metaKey(e.key)
      const t: Times = { ...times[key] }
      const old = before.instances.find((b) => metaKey(b.key) === key)?.state
      if (e.state._tag === "Attempting" && old?._tag !== "Attempting") t.queuedAt = now
      if (e.state._tag === "Attempting" && e.state.state._tag === "Claimed" && t.startedAt === undefined) t.startedAt = now
      if (e.state._tag === "Finished" && old?._tag !== "Finished") {
        t.finishedAt = now
        if (e.state.reusedFrom !== undefined) this.ctx.waitUntil(this.hub().stat("reused", null))
      }
      times[key] = t
    }
    this.set("times", times)
  }

  private async schedule(): Promise<void> {
    const wake = this.get<number>("wakeAt")
    const due = this.ctx.storage.sql.exec<{ due: number | null }>("select min(due) as due from out").one().due
    const times = [wake, due === null ? undefined : due + 2_000, this.get("dirty") === true ? Date.now() + 5_000 : undefined].filter((t): t is number => t !== undefined)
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
    if (this.get("dirty") === true) this.publishSoon()
    await this.schedule()
  }

  private async perform(c: Command): Promise<void> {
    switch (c._tag) {
      case "Launch": return this.launch(c.attempt, c.instance)
      case "Cancel": await this.attemptStub(c.attempt).cancel(); return
      case "Destroy": await this.attemptStub(c.attempt).finish(); return
      case "Lookup": {
        const grant = this.get<ExtendedRunState>("state")!.grants[c.instance.job]
        const hit = grant === undefined ? null : await reuse.get(this.env.BUCKET, { repo: this.spec.repository, scopes: grant.cacheRead, key: await this.reuseKey(c.key) })
        const value = hit as { run: string; outputs: Record<string, Schema.Json> } | null
        return this.apply({ _tag: "LookedUp", instance: c.instance, key: c.key, hit: value === null ? Option.none() : Option.some(value) })
      }
      case "Remember": {
        const grant = this.get<ExtendedRunState>("state")!.grants[c.instance.job]
        if (grant === undefined || Option.isNone(grant.cacheWrite)) return
        await reuse.put(this.env.BUCKET, { repo: this.spec.repository, scope: grant.cacheWrite.value, key: await this.reuseKey(c.key) }, { run: this.spec.id, outputs: c.outputs })
        return
      }
      case "AcquireLock": case "ReleaseLock": throw new Error("run-once jobs are not supported yet")
      case "Evaluate": case "WakeAt": case "Publish": return
    }
  }
  /** A pass on another toolchain is not this work's pass. */
  private async reuseKey(key: string): Promise<string> {
    return sha256(`${await toolchainDigest()}\n${key}`)
  }

  // ── Launch ─────────────────────────────────────────────────────────────────

  private find(plan: Plan, id: string): Job | undefined { return plan.pipelines.find((p) => p.name === this.spec.pipeline)?.jobs.find((j) => j.id === id) }

  private async launch(attempt: string, instance: InstanceKey): Promise<void> {
    const plan = await this.plan()
    const state = this.get<ExtendedRunState>("state")!
    const job = this.find(plan, instance.job)
    const grant = state.grants[instance.job]
    const entry = state.instances.find((e) => e.key.job === instance.job && e.key.key === instance.key)
    if (job === undefined || grant === undefined || entry?.state._tag !== "Attempting" || entry.state.attempt !== attempt) return
    const size = sizeOf(job.machine)
    if (size === null) return this.launchFailed(attempt, "rejected", `no machine has ${job.machine.cpu} CPU, ${job.machine.memoryMiB} MiB and ${job.machine.diskMiB} MiB of disk`)
    const env = toEvaluateEnv(plan, state, state.extra.instances[metaKey(instance)]?.element, factsOracle(this.spec.facts))
    const value = (n: Job["when"]): Schema.Json | undefined => { const v = evaluate(n, env); return v._tag === "Value" ? v.value : undefined }
    const write = Option.getOrNull(grant.cacheWrite)
    const baseKey = job.base === undefined ? undefined : value(job.base.key)
    const internet = grant.network._tag === "Open"
    const hosts = grant.network._tag === "Hosts" ? grant.network.hosts : []
    const git: GitGrant = { repository: this.spec.repository, installationId: this.spec.installation, contents: "read" }
    const url = internet ? this.env.PUBLIC_URL : "http://cf-ci.internal"
    const stub = this.attemptStub(attempt)

    const base = await this.hub().base({ name: baseKey === undefined ? "" : job.base!.name, key: this.baseIdentity(job, plan.bundle, baseKey, value), read: grant.cacheRead, write, size })
    if (!base.ready) return this.launchFailed(attempt, "capacity", "the toolchain disk is being built")

    const claim = await this.claimBody(plan, job, grant, value, { url, number: entry.state.number, restored: base.restored, baseKey: baseKey === undefined ? null : String(baseKey), write })
    // The machine boots while the runner's instructions are stored; whichever is second costs nothing.
    const [started] = await Promise.all([
      stub.start({ attempt, owner: { _tag: "Run", run: this.spec.id }, mode: "job", size, snapshot: base.snapshot, internet, hosts, deadlineMillis: Math.min(job.timeoutMillis, grant.maxMillis) }),
      stub.prepare({ job: claim.body, git, cacheObjects: claim.objects }),
    ])
    if (!started.ok) {
      if (started.kind === "snapshot-gone" && base.snapshot !== null) await this.hub().snapshotGone(base.snapshot)
      return this.launchFailed(attempt, started.kind, started.message)
    }
    this.set(`snapshot:${attempt}`, base.snapshot)
    if (base.build !== null) {
      const body: ClaimBody = { ...claim.body, job: { ...job, steps: [], caches: [] }, caches: [], base: { key: claim.body.base?.key ?? "", restored: false, build: true } }
      this.ctx.waitUntil(this.hub().build(base.build, body, git, internet, hosts, base.snapshot, size))
    }
    await this.apply({ _tag: "Launched", attempt: attempt as never, sandbox: attempt })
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
    return JSON.stringify([key ?? null, steps, job.network, Object.entries(job.env).map(([k, n]) => [k, value(n) ?? null])])
  }

  private async launchFailed(attempt: string, kind: "capacity" | "rate-limited" | "rejected" | "ambiguous" | "snapshot-gone", text: string): Promise<void> {
    this.reason(attempt, text)
    await this.apply({ _tag: "LaunchFailed", attempt: attempt as never, error: new LaunchError({ kind, message: text }) })
  }
  private reason(attempt: string, text: string): void {
    const state = this.get<ExtendedRunState>("state")
    const e = state?.instances.find((i) => i.state._tag === "Attempting" && i.state.attempt === attempt)
    if (e === undefined) return
    const times = this.get<Record<string, Times>>("times") ?? {}
    times[metaKey(e.key)] = { ...times[metaKey(e.key)], reason: text }
    this.set("times", times)
  }

  private async claimBody(plan: Plan, job: Job, grant: Grant, value: (n: Job["when"]) => Schema.Json | undefined, o: { url: string; number: number; restored: boolean; baseKey: string | null; write: string | null }): Promise<{ body: ClaimBody; objects: Record<string, string> }> {
    const spec = this.spec
    const values: Record<string, Schema.Json> = {}
    const put = (stepId: string, field: string, n: Job["when"]): void => {
      if (n._tag === "Literal") return
      const v = value(n)
      if (v !== undefined) values[`${stepId}#${field}`] = v
      else if (field === "when") values[`${stepId}#${field}`] = false
    }
    const esc = (s: string) => s.replaceAll("~", "~0").replaceAll("/", "~1")
    for (const s of [...job.steps, ...(job.base?.steps ?? [])] as ReadonlyArray<typeof PlanStep.Type>) {
      if (!(s.when._tag === "Event" && s.when.field === "failed")) put(s.id, "when", s.when)
      if (s._tag === "Exec") s.argv.forEach((n, i) => put(s.id, `argv/${i}`, n))
      if (s._tag === "Shell") s.args.forEach((n, i) => put(s.id, `args/${i}`, n))
      if (s._tag === "Program") for (const [k, n] of Object.entries(s.input)) put(s.id, `input/${esc(k)}`, n)
      if (s._tag === "ArtifactPut") put(s.id, "path", s.path)
      if (s._tag === "ArtifactGet") put(s.id, "from", s.from)
      if (s._tag === "Summary") put(s.id, "markdown", s.markdown)
    }
    const env: Record<string, string> = {}
    for (const [k, n] of Object.entries(job.env)) { const v = value(n); if (v !== undefined && v !== null) env[k] = typeof v === "string" ? v : JSON.stringify(v) }
    const key = Redacted.make(this.env.SIGNING_KEY)
    const exp = Math.floor(Date.now() / 1000) + Math.ceil(Math.min(job.timeoutMillis, grant.maxMillis) / 1000) + 900
    const objects: Record<string, string> = {}
    const caches = await Promise.all(job.caches.map(async (c) => {
      const k = value(c.key)
      const name = c.name
      if (typeof k !== "string") return { name, key: "", paths: c.paths, save: false }
      const found = await cache.lookup(this.env.BUCKET, { repo: spec.repository, scopes: grant.cacheRead, name, key: k, restore: c.restore })
      if (o.write !== null) objects[name] = cache.objectKey({ repo: spec.repository, scope: o.write, name, key: k })
      return {
        name, key: k, paths: c.paths, save: o.write !== null && found?.key !== k,
        ...(found === null ? {} : { hit: { key: found.key, sha256: found.sha256, url: `${o.url}/blob?token=${encodeURIComponent(await signToken(key, { use: "get", object: found.object, exp }))}` } }),
      }
    }))
    const turbo = !job.remoteCache.includes("turbo") ? undefined : {
      api: `${o.url}/turbo`, team: "cf-ci", readOnly: o.write === null,
      token: await signToken(key, { use: "turbo", repo: spec.repository, read: [...grant.cacheRead], write: o.write, exp }),
    }
    return {
      objects,
      body: {
        plan: spec.plan as never, bundle: plan.bundle, job, values, env, redact: turbo === undefined ? [] : [turbo.token],
        ...(job.base === undefined ? {} : { base: { key: o.baseKey ?? "", restored: o.restored, build: false } }),
        ...(job.checkout._tag === "None" ? {} : { checkout: { url: `${o.url}/git/${spec.repository}`, sha: spec.sha, depth: job.checkout.depth } }),
        caches, ...(turbo === undefined ? {} : { turbo }),
        commitMillis: FROZEN_MILLIS, seed: FROZEN_SEED, attempt: o.number, repository: spec.repository,
      },
    }
  }

  // ── From attempts and people ───────────────────────────────────────────────

  /** The point of no return: false means this attempt is no longer wanted, and no user code may start. */
  async claimed(attempt: string, leaseUntil: number): Promise<boolean> {
    await this.apply({ _tag: "Claimed", attempt: attempt as never, leaseUntil })
    const e = this.get<ExtendedRunState>("state")?.instances.find((i) => i.state._tag === "Attempting" && i.state.attempt === attempt)
    return e?.state._tag === "Attempting" && e.state.state._tag === "Claimed"
  }

  async fromAttempt(attempt: string, m: OwnerMessage): Promise<void> {
    switch (m._tag) {
      case "Reported": {
        await this.apply({ _tag: "Reported", attempt: attempt as never, report: m.report })
        this.ctx.waitUntil(this.overhead(attempt))
        return
      }
      case "LeaseExpired": return this.apply({ _tag: "LeaseExpired", attempt: attempt as never, liveness: m.liveness })
      case "LaunchFailed": {
        const snapshot = this.get<string>(`snapshot:${attempt}`)
        if (m.kind === "snapshot-gone" && snapshot !== undefined) await this.hub().snapshotGone(snapshot)
        // The reducer ignores a launch failure once a machine was seen; the unclaimed window relaunches it.
        return this.launchFailed(attempt, m.kind, m.message)
      }
      case "HubDone": case "HubFailed": return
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
  }
  approve(by: string, instance: InstanceKey): Promise<void> { return this.apply({ _tag: "Approved", instance, by, plan: this.spec.plan as never }) }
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
    const jobs = (state?.instances ?? []).map((e) => {
      const s = e.state
      const job = this.find(plan, e.key.job)
      const name = e.key.job.split("/").slice(1).join("/")
      const t = times[metaKey(e.key)] ?? {}
      const attempt = s._tag === "Attempting" || s._tag === "Unknown" ? s.attempt : s._tag === "Finished" ? s.attempt : undefined
      const status = s._tag === "Blocked" ? "blocked" : s._tag === "LookingUp" ? "lookup" : s._tag === "AwaitingApproval" ? "approval" : s._tag === "AwaitingLock" ? "lock" : s._tag === "Unknown" ? "unknown"
        : s._tag === "Finished" ? s.status : s.state._tag === "Claimed" || s.state._tag === "Reported" ? "running" : "starting"
      return {
        job: e.key.job as string, name: e.key.key === "" ? name : `${name} (${e.key.key})`, key: e.key.key, status: status as string,
        ...(t.reason === undefined || s._tag === "Finished" && s.status === "success" ? {} : { reason: t.reason }),
        ...(s._tag === "Finished" && s.reusedFrom !== undefined ? { reusedFrom: s.reusedFrom } : {}),
        needs: (job?.needs ?? []) as ReadonlyArray<string>,
        ...(attempt === undefined ? {} : { attempt: attempt as string, attemptNumber: (state?.extra.instances[metaKey(e.key)]?.nextAttempt ?? 2) - 1 }),
        ...(t.queuedAt === undefined ? {} : { queuedAt: t.queuedAt }), ...(t.startedAt === undefined ? {} : { startedAt: t.startedAt }),
        ...(t.finishedAt === undefined ? {} : { finishedAt: t.finishedAt }), ...(t.overheadMs === undefined ? {} : { overheadMs: t.overheadMs }),
        source: { file: job?.source.file ?? "ci/index.ts", line: job?.source.line ?? 1 },
      }
    })
    return {
      run: {
        id: spec.id, repository: spec.repository, pipeline: spec.pipeline, event: String(spec.event["kind"] ?? ""), sha: spec.sha, ref: spec.ref, title: spec.title, actor: spec.actor, status,
        createdAt: this.get<number>("createdAt") ?? 0, ...(starts.length === 0 ? {} : { startedAt: Math.min(...starts) }), ...(done && ends.length > 0 ? { finishedAt: Math.max(...ends) } : {}),
      },
      problems: this.get<ReadonlyArray<{ file: string; line: number; message: string }>>("problems") ?? [],
      jobs,
    }
  }

  /** One publisher at a time. A change that lands while one is being sent is sent right after it. */
  private publishSoon(): void {
    if (this.publishing !== undefined) return
    this.publishing = (async () => {
      await new Promise((r) => setTimeout(r, 150))
      do { await this.publish() } while (this.get("dirty") === true)
    })().catch((e: unknown) => { console.error("publish", message(e)) }).finally(() => {
      this.publishing = undefined
      if (this.get("dirty") === true) this.ctx.waitUntil(this.schedule())
    })
    this.ctx.waitUntil(this.publishing)
  }
  private async publish(): Promise<void> {
    this.set("dirty", false)
    try {
      const v = await this.view()
      const done = ["success", "failure", "cancelled", "rejected"].includes(v.run.status)
      const listed = this.hub().runChanged(v.run.id, v.run as unknown as Schema.Json, done)
      const checkId = this.get<number>("checkId")
      const mark: Record<string, string> = { success: "passed", failure: "failed", cancelled: "cancelled", skipped: "skipped", running: "running", unknown: "unknown: needs a person", approval: "needs approval" }
      const secs = (j: (typeof v.jobs)[number]) => (j.startedAt !== undefined && j.finishedAt !== undefined ? `${((j.finishedAt - j.startedAt) / 1000).toFixed(1)} s` : "")
      const rows = v.jobs.map((j) => `| ${j.name.replaceAll("|", "\\|")} | ${mark[j.status] ?? j.status}${j.reusedFrom === undefined ? "" : " (reused)"} | ${secs(j)} |`)
      const failures = done && v.run.status !== "success" ? await this.failureText(v.jobs) : ""
      const check = await this.hub().checkRun(this.spec.installation, {
        ...(checkId === undefined ? {} : { id: checkId }),
        name: `cf-ci / ${this.spec.pipeline}`, headSha: this.spec.sha, externalId: `run:${v.run.id}`,
        status: done ? "completed" : v.run.status === "queued" ? "queued" : "in_progress",
        ...(done ? { conclusion: v.run.status === "success" ? "success" as const : v.run.status === "cancelled" ? "cancelled" as const : "failure" as const } : {}),
        detailsUrl: `${this.env.PUBLIC_URL}/#/run/${v.run.id}`,
        output: {
          title: done ? `${v.run.status}` : v.run.status === "waiting" ? "Waiting for approval" : "Running",
          summary: [...(v.problems.length === 0 ? [] : [v.problems.map((p) => `- \`${p.file}:${p.line}\` ${p.message}`).join("\n"), ""]), "| Job | Result | Time |", "| --- | --- | --- |", ...rows].join("\n"),
          ...(failures === "" ? {} : { text: failures }),
          annotations: done ? v.problems.slice(0, 50).map((p) => ({ path: p.file, startLine: Math.max(1, p.line), endLine: Math.max(1, p.line), level: "failure" as const, message: p.message })) : [],
        },
      })
      this.set("checkId", check)
      await listed
    } catch (e) {
      this.set("dirty", true)
      await this.schedule()
      throw e
    }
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
