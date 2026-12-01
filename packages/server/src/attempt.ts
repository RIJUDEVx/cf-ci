import type { ClaimReply, JobReport } from "@cf-ci/plan"
import { SyncRequest } from "@cf-ci/plan"
import { DurableObject } from "cloudflare:workers"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import { signToken } from "@cf-ci/blobs"
import { assets } from "./assets.ts"
import { config, type Env } from "./config.ts"
import { message, randomToken, sameText, sha256, tokenFor } from "./util.ts"

export const LEASE_MILLIS = 15_000
const LEASE_GRACE_MILLIS = 45_000
const BEAT_MILLIS = 15_000
const SAVE_GRACE_MILLIS = 5 * 60_000
const KEEP_MILLIS = 30 * 24 * 3_600_000
const MAX_UPLOAD_BYTES = 5 * 1024 ** 3

/** Who hears about this attempt. A run's job, a base builder, a primer, the toolchain builder, or a plan evaluation. */
export type Owner =
  | { readonly _tag: "Run"; readonly run: string }
  | { readonly _tag: "Hub"; readonly hub: string; readonly kind: "base" | "prime" | "evaluate" | "toolchain"; readonly id: string }

export type Size = "standard-1" | "standard-2" | "standard-3" | "standard-4"
export interface StartSpec {
  readonly attempt: string
  readonly owner: Owner
  readonly mode: "job" | "evaluate" | "prime" | "toolchain"
  readonly size: Size
  readonly snapshot: string | null
  readonly internet: boolean
  readonly hosts: ReadonlyArray<string>
  readonly deadlineMillis: number
  /** For `toolchain`: the script to run. */
  readonly script?: string
}
/** Everything the runner is told, except the lease. Computed once, when the attempt is launched. */
export type ClaimBody = Omit<ClaimReply, "leaseToken" | "leaseMillis"> & { readonly attempt: number; readonly repository: string }
export interface EvaluateBody {
  readonly checkout: { readonly url: string; readonly sha: string; readonly depth: number }
  readonly commitMillis: number
  readonly seed: string
}
export interface GitGrant { readonly repository: string; readonly installationId: number; readonly contents: "read" | "write" }
export interface Prepared { readonly job?: ClaimBody; readonly evaluate?: EvaluateBody; readonly git: GitGrant | null; /** Where each cache this job may save goes, by cache name. */ readonly cacheObjects: Readonly<Record<string, string>> }

type Phase = "started" | "claimed" | "reported" | "ended"
export interface AttemptTimes { readonly startedAt: number; readonly claimedAt?: number; readonly firstStepAt?: number; readonly endedAt?: number }

export class Attempt extends DurableObject<Env> {
  private waiters: Array<() => void> = []
  private snapshotting: Promise<void> | undefined

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    const sql = ctx.storage.sql
    sql.exec("create table if not exists event(seq integer primary key, at integer, json text)")
    sql.exec("create table if not exists out(id integer primary key autoincrement, json text)")
    void ctx.blockConcurrencyWhile(async () => {
      const spec = this.get<StartSpec>("spec")
      if (spec !== undefined && ctx.container?.running === true && this.phase !== "ended") {
        await this.arm(spec).then(() => this.keep(spec)).catch((e: unknown) => this.note(`re-arm failed: ${message(e)}`))
        this.watch()
      }
    })
  }

  private get<T>(key: string): T | undefined { return this.ctx.storage.kv.get<T>(key) }
  private set(key: string, value: unknown): void { this.ctx.storage.kv.put(key, value) }
  private get phase(): Phase | undefined { return this.get<Phase>("phase") }
  private note(text: string): void { this.set("note", [...(this.get<string[]>("note") ?? []).slice(-20), `${new Date().toISOString()} ${text}`]) }

  private install() { return this.env.HUB.getByName("@install", { locationHint: config().locationHint }) }

  // ── Sandbox ────────────────────────────────────────────────────────────────

  private async arm(spec: StartSpec): Promise<void> {
    const c = this.ctx.container
    if (c === undefined) throw new Error("no container binding")
    if (!spec.internet) {
      const egress = (this.ctx as unknown as { exports: { Egress(o: { props: { attempt: string; hosts: ReadonlyArray<string> } }): Fetcher } }).exports.Egress({ props: { attempt: spec.attempt, hosts: spec.hosts } })
      await c.interceptOutboundHttp("cf-ci.internal", egress)
      for (const host of spec.hosts) await c.interceptOutboundHttps(host, egress)
    }
  }
  /** Only a started machine accepts this. Without it the machine stops when its Durable Object goes quiet. */
  private async keep(spec: StartSpec): Promise<void> {
    await this.ctx.container?.setInactivityTimeout(Math.min(spec.deadlineMillis + 10 * 60_000, 24 * 3_600_000))
  }

  /** Idempotent by attempt. Returns once the machine was asked for; a failed start is reported by `monitor`. */
  async start(spec: StartSpec): Promise<{ readonly ok: true } | { readonly ok: false; readonly kind: "capacity" | "rate-limited" | "snapshot-gone" | "rejected"; readonly message: string }> {
    const phase = this.phase
    if (this.get("askedAt") === undefined) this.set("askedAt", Date.now())
    if (phase !== undefined && phase !== "started") return { ok: true }
    const c = this.ctx.container
    if (c === undefined) return { ok: false, kind: "rejected", message: "no container binding" }
    if (c.running) return { ok: true }
    if (!(await this.install().admit(spec.attempt, spec.deadlineMillis + 15 * 60_000))) return { ok: false, kind: "capacity", message: `all ${config().maxMachines} machines are in use` }
    const secret = this.get<string>("claim") ?? tokenFor(spec.attempt, randomToken())
    this.ctx.storage.transactionSync(() => { this.set("claim", secret); this.set("spec", spec); this.set("phase", "started"); this.set("startedAt", Date.now()) })
    const url = spec.internet ? this.env.PUBLIC_URL : "http://cf-ci.internal"
    const boot = `const fs=require("node:fs"),u=process.env.CF_CI_URL+"/runner/${assets.runnerDigest}.mjs",f=(fs.existsSync("/opt/cf-ci")?"/opt/cf-ci":"/tmp")+"/runner-${assets.runnerDigest.slice(0, 16)}.mjs",h=(x)=>require("node:crypto").createHash("sha256").update(x).digest("hex");(async()=>{let b;try{b=fs.readFileSync(f);if(h(b)!=="${assets.runnerDigest}")b=undefined}catch{}if(b===undefined){for(let i=0;;i++){try{const r=await fetch(u);if(!r.ok)throw new Error("http "+r.status);b=Buffer.from(await r.arrayBuffer());break}catch(e){if(i>60)throw e;await new Promise(r=>setTimeout(r,Math.min(2000,100*2**i)))}}if(h(b)!=="${assets.runnerDigest}")throw new Error("runner digest");fs.writeFileSync(f,b)}await import(f)})().catch(e=>{console.error(e);process.exit(70)})`
    try {
      await this.arm(spec)
      c.start({
        ...(spec.snapshot === null ? { image: "cloudflare/debian-trixie" } : { containerSnapshot: { id: spec.snapshot } }),
        instance: spec.size,
        enableInternet: spec.internet,
        entrypoint: spec.mode === "prime" || spec.mode === "toolchain" ? ["sleep", "infinity"] : ["node", "-e", boot],
        env: spec.mode === "prime" || spec.mode === "toolchain" ? {} : {
          CF_CI_URL: url, CF_CI_CLAIM_TOKEN: secret, CF_CI_MODE: spec.mode, CF_CI_WORKDIR: "/workspace", HOME: "/root", LANG: "C.UTF-8",
          ...(spec.internet ? {} : { NODE_EXTRA_CA_CERTS: "/etc/cloudflare/certs/cloudflare-containers-ca.crt" }),
        },
      })
    } catch (e) {
      const text = message(e).toLowerCase()
      this.ctx.waitUntil(this.install().leave(spec.attempt))
      this.note(`start failed: ${text}`)
      return { ok: false, kind: text.includes("too many containers") ? "rate-limited" : text.includes("snapshot") ? "snapshot-gone" : text.includes("no container instance") || text.includes("maximum number") ? "capacity" : "rejected", message: message(e) }
    }
    this.watch()
    await this.ctx.storage.setAlarm(Date.now() + BEAT_MILLIS)
    this.ctx.waitUntil(this.keep(spec).catch((e: unknown) => this.note(`inactivity timeout not set: ${message(e)}`)))
    if (spec.mode === "prime") this.ctx.waitUntil(this.prime())
    if (spec.mode === "toolchain") this.ctx.waitUntil(this.toolchain(spec))
    return { ok: true }
  }

  /** What the runner will be told. Separate from `start` so a machine can boot while this is being computed. */
  prepare(prepared: Prepared): void {
    this.set("prepared", prepared)
    this.wake()
  }

  private watch(): void {
    const c = this.ctx.container
    if (c === undefined) return
    this.ctx.waitUntil(c.monitor().then(() => "exited", (e: unknown) => message(e)).then((why) => this.gone(why)))
  }

  /** The machine stopped. After a report that is normal; before one the owner must hear at once. */
  private async gone(why: string): Promise<void> {
    this.note(`container gone: ${why}`)
    if (this.phase === "ended" || this.phase === undefined || this.get("reported") !== undefined) { this.end(); return }
    const text = why.toLowerCase()
    const owner = this.get<StartSpec>("spec")?.owner
    if (owner === undefined) return
    if (owner._tag === "Hub") await this.tell({ _tag: "HubFailed", reason: why })
    else if (this.phase === "claimed") await this.tell({ _tag: "LeaseExpired", liveness: "stopped" })
    else await this.tell({ _tag: "LaunchFailed", kind: text.includes("too many containers") ? "rate-limited" : text.includes("snapshot") ? "snapshot-gone" : text.includes("no container instance") || text.includes("maximum number") ? "capacity" : "ambiguous", message: why })
  }

  private async prime(): Promise<void> {
    const t0 = Date.now()
    if (await this.ready(10 * 60_000)) await this.tell({ _tag: "HubDone", result: { ms: Date.now() - t0 } })
    else await this.tell({ _tag: "HubFailed", reason: "primer never became ready" })
    await this.destroy()
  }

  private async ready(millis: number): Promise<boolean> {
    const until = Date.now() + millis
    while (Date.now() < until) {
      try { if ((await (await this.ctx.container!.exec(["true"])).exitCode) === 0) return true } catch { /* not up yet */ }
      await new Promise((r) => setTimeout(r, 100))
    }
    return false
  }

  private async toolchain(spec: StartSpec): Promise<void> {
    try {
      if (!(await this.ready(5 * 60_000))) throw new Error("machine never became ready")
      const p = await this.ctx.container!.exec(["bash", "-c", spec.script ?? "true"], { stdout: "pipe", stderr: "combined", env: { HOME: "/root", PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" } })
      const out = await p.output()
      if (out.exitCode !== 0) throw new Error(`toolchain script exit ${out.exitCode}: ${new TextDecoder().decode(out.stdout).slice(-1500)}`)
      const snapshot = await this.ctx.container!.snapshotContainer({})
      await this.tell({ _tag: "HubDone", result: { snapshot: snapshot.id, bytes: snapshot.size } })
    } catch (e) { await this.tell({ _tag: "HubFailed", reason: message(e) }) }
    await this.destroy()
  }

  // ── Runner protocol ────────────────────────────────────────────────────────

  private async until<T>(read: () => T | undefined, millis: number): Promise<T | undefined> {
    const end = Date.now() + millis
    for (;;) {
      const value = read()
      if (value !== undefined) return value
      const left = end - Date.now()
      if (left <= 0) return undefined
      await new Promise<void>((resolve) => { const t = setTimeout(resolve, left); this.waiters.push(() => { clearTimeout(t); resolve() }) })
    }
  }
  private wake(): void { for (const w of this.waiters.splice(0)) w() }

  async claim(token: string, nonce: string, mode: "job" | "evaluate", boot: number): Promise<{ readonly status: number; readonly body?: string }> {
    const heard = Date.now()
    const expected = this.get<string>("claim")
    if (expected === undefined || !sameText(expected, token)) return { status: 401 }
    const phase = this.phase
    if (phase === "ended" || this.get("cancel") === true) return { status: 409 }
    const owner = this.get<string>("nonce")
    if (owner !== undefined && owner !== nonce) return { status: 409 }
    const prepared = await this.until(() => this.get<Prepared>("prepared"), 20_000)
    const body = mode === "job" ? prepared?.job : prepared?.evaluate
    if (body === undefined) return { status: 503 }
    const spec = this.get<StartSpec>("spec")!
    const again = this.get<string>("nonce")
    if (again !== undefined && again !== nonce) return { status: 409 }
    // Claimed is durable here before the run hears of it, and the run hears of it before user code starts.
    const lease = this.get<string>("lease") ?? tokenFor(spec.attempt, randomToken())
    this.ctx.storage.transactionSync(() => {
      this.set("nonce", nonce); this.set("lease", lease)
      if (this.phase === "started") { this.set("phase", "claimed"); this.set("claimedAt", Date.now()) }
      this.set("leaseUntil", Date.now() + LEASE_MILLIS + LEASE_GRACE_MILLIS)
    })
    if (spec.owner._tag === "Run") {
      const current = await this.env.RUN.getByName(spec.owner.run).claimed(spec.attempt, Date.now() + LEASE_MILLIS)
      if (!current) return { status: 409 }
    }
    if (this.get("trace") === undefined) this.set("trace", { asked: this.get("askedAt"), started: this.get("startedAt"), boot, heard, answered: Date.now() })
    return { status: 200, body: JSON.stringify({ ...body, leaseToken: lease, leaseMillis: LEASE_MILLIS }) }
  }

  private leased(token: string): boolean {
    const lease = this.get<string>("lease")
    return lease !== undefined && sameText(lease, token) && this.phase !== "ended"
  }
  /** For the git proxy and the bundle download. */
  authorize(token: string): GitGrant | null { return this.leased(token) ? (this.get<Prepared>("prepared")?.git ?? null) : null }

  async sync(token: string, raw: string): Promise<{ readonly status: number; readonly body?: string }> {
    if (!this.leased(token)) return { status: 410 }
    const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(SyncRequest))(raw)
    if (decoded._tag === "None") return { status: 400 }
    const { seq, events, presign } = decoded.value
    const cacheObjects = this.get<Prepared>("prepared")?.cacheObjects ?? {}
    const before = this.get<number>("acked") ?? 0
    let acked = before
    let ended: Schema.Json | undefined
    let base = false
    this.ctx.storage.transactionSync(() => {
      const outputs = { ...this.get<Record<string, Schema.Json>>("outputs") }
      let failure = this.get<JobReport["failure"]>("failure")
      events.forEach((event, i) => {
        if (seq + i !== acked) return
        this.ctx.storage.sql.exec("insert into event values(?,?,?)", acked, Date.now(), JSON.stringify(event))
        acked++
        if (event._tag === "StepStarted" && !event.step.startsWith("cf-ci/") && this.get("firstStepAt") === undefined) this.set("firstStepAt", Date.now())
        if (event._tag === "StepEnded") {
          const o = event.outcome as { status?: string; outputs?: Schema.Json; tag?: string; message?: string } | null
          if (o?.outputs !== undefined) outputs[event.step] = o.outputs
          if (failure === undefined && o !== null && (o.status === "failure" || o.status === "timeout")) failure = { step: event.step, tag: o.tag ?? "StepFailed", message: (o.message ?? o.status).slice(0, 2000) }
        }
        if (event._tag === "StepEnded" && event.step === "cf-ci/checkout" && (event.outcome as { status?: string } | null)?.status === "failure") this.set("checkoutFailed", true)
        if (event._tag === "BaseReady") base = true
        if (event._tag === "JobEnded") ended = event.report
      })
      this.set("acked", acked)
      this.set("outputs", outputs)
      if (failure !== undefined) this.set("failure", failure)
      this.set("leaseUntil", Date.now() + LEASE_MILLIS + LEASE_GRACE_MILLIS)
      if (ended !== undefined && this.get("reported") === undefined) {
        const r = ended as { status?: string }
        const status: JobReport["status"] = r.status === "success" || r.status === "cancelled" ? r.status : "failure"
        const report: JobReport = { status, outputs, ...(failure === undefined ? {} : { failure }) }
        this.set("reported", Date.now()); this.set("phase", "reported"); this.set("endedAt", Date.now())
        // No user code ran, so this is the platform's failure, not the job's. Only a restartable job may start again.
        const restartable = this.get<Prepared>("prepared")?.job?.job.effect._tag === "Restartable"
        this.queue(this.get("checkoutFailed") === true && status === "failure" && restartable ? { _tag: "LeaseExpired", liveness: "stopped" } : { _tag: "Reported", report })
      }
    })
    if (acked !== before) this.wake()
    if (ended !== undefined) await this.drain()
    if (base && this.snapshotting === undefined && this.get("baseSaved") === undefined) {
      this.snapshotting = this.saveBase()
      this.ctx.waitUntil(this.snapshotting)
    }
    const uploads: Record<string, string> = {}
    for (const p of presign) {
      const object = p.kind === "cache" ? cacheObjects[p.name] : `artifact/${await sha256(this.get<StartSpec>("spec")!.attempt)}/${encodeURIComponent(p.name)}`
      if (object === undefined || p.bytes > MAX_UPLOAD_BYTES) continue
      const put = await signToken(Redacted.make(this.env.SIGNING_KEY), { use: "put", object, maxBytes: p.bytes, exp: Math.floor(Date.now() / 1000) + 3600 })
      uploads[`${p.kind}/${p.name}`] = `${this.get<StartSpec>("spec")!.internet ? this.env.PUBLIC_URL : "http://cf-ci.internal"}/blob?token=${encodeURIComponent(put)}&sha256=${p.sha256}`
    }
    const saved = this.get<boolean>("baseSaved")
    return { status: 200, body: JSON.stringify({ acked, leaseMillis: LEASE_MILLIS, uploads, cancel: this.get("cancel") === true, ...(saved === undefined ? {} : { baseSaved: saved }) }) }
  }

  private async saveBase(): Promise<void> {
    try {
      const snapshot = await this.ctx.container!.snapshotContainer({})
      this.set("baseSaved", true)
      await this.tell({ _tag: "HubDone", result: { snapshot: snapshot.id, bytes: snapshot.size } })
    } catch (e) {
      this.set("baseSaved", false)
      await this.tell({ _tag: "HubFailed", reason: message(e) })
    }
  }

  async evaluated(token: string, result: string): Promise<number> {
    if (!this.leased(token)) return 410
    this.set("reported", Date.now()); this.set("phase", "reported")
    await this.tell({ _tag: "HubDone", result: JSON.parse(result) as Schema.Json })
    return 200
  }

  // ── Owner messages: an outbox, so a crash between here and the owner loses nothing ───────────────

  private queue(m: OwnerMessage): void { this.ctx.storage.sql.exec("insert into out(json) values(?)", JSON.stringify(m)) }
  private async tell(m: OwnerMessage): Promise<void> { this.queue(m); await this.drain() }
  private async drain(): Promise<void> {
    const spec = this.get<StartSpec>("spec")
    if (spec === undefined) return
    for (const row of this.ctx.storage.sql.exec<{ id: number; json: string }>("select id, json from out order by id").toArray()) {
      const m = JSON.parse(row.json) as OwnerMessage
      try {
        if (spec.owner._tag === "Run") await this.env.RUN.getByName(spec.owner.run).fromAttempt(spec.attempt, m)
        else await this.env.HUB.getByName(spec.owner.hub).fromAttempt(spec.owner.kind, spec.owner.id, m)
      } catch (e) {
        this.note(`owner not reached: ${message(e)}`)
        await this.ctx.storage.setAlarm(Date.now() + 2_000)
        return
      }
      this.ctx.storage.sql.exec("delete from out where id = ?", row.id)
    }
  }

  override async alarm(): Promise<void> {
    await this.drain()
    const spec = this.get<StartSpec>("spec")
    const phase = this.phase
    if (spec === undefined || phase === undefined) return
    const now = Date.now()
    if (phase === "ended") {
      if (now - (this.get<number>("endedAt") ?? now) > KEEP_MILLIS) { await this.ctx.storage.deleteAll(); return }
      await this.rest()
      return
    }
    const running = this.ctx.container?.running === true
    if (!running && this.get("reported") === undefined) await this.gone("not running")
    else if (!running) this.end()
    else if (phase === "claimed" && spec.owner._tag === "Run" && now > (this.get<number>("leaseUntil") ?? now)) await this.tell({ _tag: "LeaseExpired", liveness: "running" })
    if (running && now - (this.get<number>("startedAt") ?? now) > spec.deadlineMillis + 10 * 60_000) await this.destroy()
    const grace = this.get<number>("destroyAt")
    if (running && grace !== undefined && now > grace) await this.destroy()
    if (this.phase !== "ended") await this.ctx.storage.setAlarm(now + BEAT_MILLIS)
  }

  async kill(): Promise<void> { await this.ctx.container?.destroy() }
  cancel(): void { this.set("cancel", true); this.wake() }

  /** After a report the runner may still be uploading caches: it exits by itself, and is stopped if it does not. */
  async finish(): Promise<void> {
    if (this.get("reported") !== undefined && this.ctx.container?.running === true) {
      this.set("destroyAt", Date.now() + SAVE_GRACE_MILLIS)
      await this.ctx.storage.setAlarm(Date.now() + BEAT_MILLIS)
      return
    }
    await this.destroy()
  }
  async destroy(): Promise<void> {
    this.end()
    if (this.ctx.container?.running === true) await this.ctx.container.destroy()
    await this.rest()
  }
  /** The last alarm: soon while the owner still has to hear something, otherwise when the record expires. */
  private async rest(): Promise<void> {
    const unsent = this.ctx.storage.sql.exec<{ n: number }>("select count(*) as n from out").one().n
    await this.ctx.storage.setAlarm(Date.now() + (unsent > 0 ? 2_000 : KEEP_MILLIS))
  }
  private end(): void {
    if (this.phase === "ended") return
    this.set("phase", "ended")
    const attempt = this.get<StartSpec>("spec")?.attempt
    if (attempt !== undefined) this.ctx.waitUntil(this.install().leave(attempt))
    if (this.get("endedAt") === undefined) this.set("endedAt", Date.now())
    this.wake()
  }

  // ── Reading ────────────────────────────────────────────────────────────────

  async events(from: number, waitMillis: number): Promise<{ readonly events: ReadonlyArray<{ readonly seq: number; readonly at: number; readonly event: Schema.Json }>; readonly next: number; readonly done: boolean }> {
    const read = () => this.ctx.storage.sql.exec<{ seq: number; at: number; json: string }>("select seq, at, json from event where seq >= ? order by seq limit 2000", from).toArray()
    let rows = read()
    if (rows.length === 0 && this.phase !== "ended" && waitMillis > 0) {
      await this.until(() => (read().length > 0 || this.phase === "ended" ? true : undefined), waitMillis)
      rows = read()
    }
    const next = rows.length === 0 ? from : rows[rows.length - 1]!.seq + 1
    return {
      events: rows.map((r) => ({ seq: r.seq, at: r.at, event: JSON.parse(r.json) as Schema.Json })), next,
      done: (this.phase === "ended" || this.phase === "reported") && next >= (this.get<number>("acked") ?? 0),
    }
  }
  /** The last output lines of the first failed step, or of the job, for the check's text. */
  tail(lines: number): string {
    const failed = this.get<JobReport["failure"]>("failure")?.step
    const rows = this.ctx.storage.sql.exec<{ json: string }>("select json from event where json like '%\"_tag\":\"Log\"%' order by seq desc limit 400").toArray().reverse()
    const text = rows.map((r) => JSON.parse(r.json) as { step: string; data: string }).filter((e) => failed === undefined || e.step === failed).map((e) => e.data).join("")
    // Terminal control sequences are noise on GitHub.
    return text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").split("\n").slice(-lines).join("\n").slice(-8000)
  }
  steps(): ReadonlyArray<{ readonly seq: number; readonly at: number; readonly event: Schema.Json }> {
    return this.ctx.storage.sql.exec<{ seq: number; at: number; json: string }>("select seq, at, json from event where json like '%\"_tag\":\"Step%' or json like '%\"_tag\":\"Annotation%' or json like '%\"_tag\":\"Summary%' order by seq limit 4000").toArray().map((r) => ({ seq: r.seq, at: r.at, event: JSON.parse(r.json) as Schema.Json }))
  }
  times(): AttemptTimes & { readonly note: ReadonlyArray<string>; readonly trace: string } {
    const opt = (k: string) => { const v = this.get<number>(k); return v === undefined ? {} : { [k]: v } }
    return { startedAt: this.get<number>("startedAt") ?? 0, ...opt("claimedAt"), ...opt("firstStepAt"), ...opt("endedAt"), note: this.get<string[]>("note") ?? [], trace: JSON.stringify(this.get("trace") ?? null) }
  }
}

export type OwnerMessage =
  | { readonly _tag: "Reported"; readonly report: JobReport }
  | { readonly _tag: "LeaseExpired"; readonly liveness: "running" | "stopped" | "absent" }
  | { readonly _tag: "LaunchFailed"; readonly kind: "capacity" | "rate-limited" | "ambiguous" | "snapshot-gone"; readonly message: string }
  | { readonly _tag: "HubDone"; readonly result: Schema.Json }
  | { readonly _tag: "HubFailed"; readonly reason: string }
