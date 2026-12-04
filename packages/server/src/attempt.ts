import type { BatchReply, ClaimReply, JobReport } from "@cf-ci/plan"
import { SyncRequest } from "@cf-ci/plan"
import { DurableObject } from "cloudflare:workers"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import { signToken } from "@cf-ci/blobs"
import { artifactHead, artifactObjectKey, asBucket, assertArtifactName } from "@cf-ci/blobs"
import { NO_SECRETS, scrub, type SecretMaterial } from "./deploy.ts"
import { assets } from "./assets.ts"
import { config, type Env } from "./config.ts"
import { OidcError, type OidcClaimsInput } from "./oidc.ts"
import { message, randomToken, sameText, sha256, tokenFor } from "./util.ts"

export const LEASE_MILLIS = 15_000
const LEASE_GRACE_MILLIS = 45_000
const BEAT_MILLIS = 15_000
const SAVE_GRACE_MILLIS = 5 * 60_000
const KEEP_MILLIS = 30 * 24 * 3_600_000
const MAX_UPLOAD_BYTES = 5 * 1024 ** 3
const DISK_MAX_UPLOAD_BYTES = 20 * 1024 ** 3
/** Cloudflare refuses setInactivityTimeout above 6 h: above it the call throws and the machine gets no timeout. */
const MAX_INACTIVITY_MILLIS = 6 * 3_600_000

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
  /** Hosts whose requests get a secret header on the way out. */
  readonly injected?: ReadonlyArray<string>
  /** Protected code may push to an image registry it lists. Everyone else only reads from one. */
  readonly imageWrites?: boolean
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
export interface Prepared {
  readonly job?: ClaimBody
  readonly evaluate?: EvaluateBody
  readonly git: GitGrant | null
  /** Where each cache this job may save goes, by cache name. */
  readonly cacheObjects: Readonly<Record<string, string>>
  /** Where each writable disk's new generation goes, by disk name. */
  readonly diskObjects: Readonly<Record<string, string>>
  /** Optional `Authorization` header value per registry hostname for private OCI pulls. */
  readonly registryAuth?: Readonly<Record<string, string>>
  /** Optional OIDC metadata from the Run for minting workload identity tokens. */
  readonly oidc?: {
    readonly ref?: string
    readonly sha: string
    readonly pipeline: string
    readonly provenance: string
    readonly actor: string
    readonly environment?: string
  }
}

export interface CacheDelta {
  readonly baseSha256?: string
  readonly chainDepth?: number
  readonly deleted?: ReadonlyArray<string>
}

export interface JobStatsPayload {
  readonly cpuMs: number
  readonly userMs: number
  readonly systemMs: number
  readonly peakMemoryBytes: number
  readonly wallMs: number
}

export interface AttemptTimingPayload {
  readonly bootMillis?: number
  readonly claimedAt?: number
  readonly firstStepAt?: number
  readonly reportedAt?: number
  readonly stats?: JobStatsPayload
}

interface RunRpcStub {
  presign(attempt: string, kind: "cache" | "artifact" | "workspace" | "disk", name: string, sha256: string, bytes: number, delta?: CacheDelta): Promise<void>
  cacheSaved(attempt: string, name: string, key: string, sha256: string, bytes: number, delta?: CacheDelta): Promise<void>
  cacheUnchanged(attempt: string, name: string, key: string): Promise<void>
  attemptHeld(attempt: string, held: { readonly until: number; readonly previewPort?: number } | null): Promise<void>
  reported(attempt: string, report: JobReport, timing?: AttemptTimingPayload): Promise<void>
  fromAttempt(attempt: string, message: OwnerMessage): Promise<void>
}

interface OidcHubStub {
  oidcSign(claims: Omit<OidcClaimsInput, "iss" | "jti">, issuer: string, ttlSec?: number): Promise<string>
}

type Phase = "started" | "claimed" | "held" | "saving" | "reported" | "ended"
export interface AttemptTimes { readonly startedAt: number; readonly claimedAt?: number; readonly firstStepAt?: number; readonly endedAt?: number }

export class Attempt extends DurableObject<Env> {
  private waiters: Array<() => void> = []
  private snapshotting: Promise<void> | undefined
  /** Never stored. After a restart the Run opens them again, which the vault's audit shows. */
  private opened: SecretMaterial | undefined

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    const sql = ctx.storage.sql
    sql.exec("create table if not exists event(seq integer primary key, at integer, json text)")
    sql.exec("create table if not exists out(id integer primary key autoincrement, json text)")
    void ctx.blockConcurrencyWhile(async () => {
      const spec = this.get<StartSpec>("spec")
      if (spec !== undefined && ctx.container?.running === true && this.phase !== "ended") {
        await this.arm(spec)
          .then((ok) => {
            this.set("internalOk", ok)
            return this.keep(spec)
          })
          .catch((e: unknown) => this.note(`re-arm failed: ${message(e)}`))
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

  private async arm(spec: StartSpec): Promise<boolean> {
    const c = this.ctx.container
    if (c === undefined) throw new Error("no container binding")
    const egress = (this.ctx as unknown as { exports: { Egress(o: { props: { attempt: string; hosts: ReadonlyArray<string>; injected: ReadonlyArray<string>; imageWrites: boolean } }): Fetcher } }).exports.Egress({ props: { attempt: spec.attempt, hosts: spec.hosts, injected: spec.injected ?? [], imageWrites: spec.imageWrites === true } })
    if (spec.internet) {
      try {
        await c.interceptOutboundHttp("cf-ci.internal", egress)
        return true
      } catch (e) {
        this.note(`internal intercept skipped: ${message(e)}`)
        return false
      }
    }
    await c.interceptOutboundHttp("cf-ci.internal", egress)
    // Everything, not only the allowed hosts: what is not allowed is refused at once and says so, instead of hanging.
    await c.interceptAllOutboundHttp(egress)
    await c.interceptOutboundHttps("*", egress)
    return true
  }
  /** Only a started machine accepts this. Without it the machine stops when its Durable Object goes quiet. */
  private async keep(spec: StartSpec, now = Date.now()): Promise<void> {
    const startedAt = this.get<number>("startedAt") ?? now
    const deadlineAt = this.get<number>("deadlineAt") ?? (startedAt + spec.deadlineMillis + 10 * 60_000)
    const holdUntil = this.get<number>("holdUntil") ?? 0
    const targetAt = Math.max(deadlineAt, holdUntil)
    const remaining = Math.max(BEAT_MILLIS * 2, targetAt - now)
    await this.ctx.container?.setInactivityTimeout(Math.min(remaining, MAX_INACTIVITY_MILLIS))
    this.set("timeoutRenewedAt", now)
  }

  /** Idempotent by attempt. Returns once the machine was asked for; a failed start is reported by `monitor`. */
  async start(spec: StartSpec): Promise<{ readonly ok: true } | { readonly ok: false; readonly kind: "full" | "capacity" | "rate-limited" | "snapshot-gone" | "rejected"; readonly message: string }> {
    const phase = this.phase
    if (this.get("askedAt") === undefined) this.set("askedAt", Date.now())
    if (phase !== undefined && phase !== "started") return { ok: true }
    const c = this.ctx.container
    if (c === undefined) return { ok: false, kind: "rejected", message: "no container binding" }
    if (c.running) return { ok: true }
    if (!(await this.install().admit(spec.attempt, spec.deadlineMillis + 15 * 60_000))) return { ok: false, kind: "full", message: `all ${config().maxMachines} machines are in use` }
    const secret = this.get<string>("claim") ?? tokenFor(spec.attempt, randomToken())
    const startedAt = Date.now()
    this.ctx.storage.transactionSync(() => {
      this.set("claim", secret)
      this.set("spec", spec)
      this.set("phase", "started")
      this.set("startedAt", startedAt)
      this.set("deadlineAt", startedAt + spec.deadlineMillis + 10 * 60_000)
    })
    let internalOk = !spec.internet
    try {
      internalOk = await this.arm(spec)
      this.set("internalOk", internalOk)
      const url = internalOk ? "http://cf-ci.internal" : this.env.PUBLIC_URL
      const boot = `const fs=require("node:fs"),u=process.env.CF_CI_URL+"/runner/${assets.runnerDigest}.mjs",f=(fs.existsSync("/opt/cf-ci")?"/opt/cf-ci":"/tmp")+"/runner-${assets.runnerDigest.slice(0, 16)}.mjs",h=(x)=>require("node:crypto").createHash("sha256").update(x).digest("hex");(async()=>{let b;try{b=fs.readFileSync(f);if(h(b)!=="${assets.runnerDigest}")b=undefined}catch{}if(b===undefined){for(let i=0;;i++){try{const r=await fetch(u);if(!r.ok)throw new Error("http "+r.status);b=Buffer.from(await r.arrayBuffer());break}catch(e){if(i>60)throw e;await new Promise(r=>setTimeout(r,Math.min(2000,100*2**i)))}}if(h(b)!=="${assets.runnerDigest}")throw new Error("runner digest");fs.writeFileSync(f,b)}await import(f)})().catch(e=>{console.error(e);process.exit(70)})`
      c.start({
        ...(spec.snapshot === null ? { image: "cloudflare/debian-trixie" } : { containerSnapshot: { id: spec.snapshot } }),
        instance: spec.size,
        enableInternet: spec.internet,
        entrypoint: spec.mode === "prime" || spec.mode === "toolchain" ? ["sleep", "infinity"] : ["node", "-e", boot],
        env: spec.mode === "prime" || spec.mode === "toolchain" ? {} : {
          CF_CI_URL: url, CF_CI_CLAIM_TOKEN: secret, CF_CI_MODE: spec.mode, CF_CI_WORKDIR: "/workspace", HOME: "/root", LANG: "C.UTF-8",
          // The machine is thrown away after its job, so the runner may trade durability for speed (runner fastdisk.ts).
          ...(spec.mode === "job" ? { CF_CI_TUNE_DISK: "1" } : {}),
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
    // From here on this nonce owns the attempt. A claim repeated after a lost reply is answered the same way.
    this.set("nonce", nonce)
    // Opened before the claim counts: if they cannot be, nothing has run, and the runner asks again.
    if (spec.owner._tag === "Run" && !(await this.open())) return { status: 503 }
    if (this.phase === "ended" || this.get("cancel") === true) return { status: 409 }
    // Claimed is durable here before the run hears of it, and the run hears of it before user code starts.
    const lease = this.get<string>("lease") ?? tokenFor(spec.attempt, randomToken())
    this.ctx.storage.transactionSync(() => {
      this.set("lease", lease)
      const startedAt = this.get<number>("startedAt") ?? heard
      const elapsedBoot = boot > 1_000_000_000_000 ? Math.max(0, boot - startedAt) : boot
      if (this.get("bootMillis") === undefined) this.set("bootMillis", elapsedBoot)
      if (this.phase === "started") { this.set("phase", "claimed"); this.set("claimedAt", Date.now()) }
      this.set("leaseUntil", Date.now() + LEASE_MILLIS + LEASE_GRACE_MILLIS)
    })
    if (spec.owner._tag === "Run") {
      const current = await this.env.RUN.getByName(spec.owner.run).claimed(spec.attempt, Date.now() + LEASE_MILLIS)
      if (!current) return { status: 409 }
    }
    if (this.get("trace") === undefined) this.set("trace", { asked: this.get("askedAt"), started: this.get("startedAt"), boot, heard, answered: Date.now() })
    const job = mode === "job" ? prepared?.job : undefined
    const baseUrl = (this.get<boolean>("internalOk") ?? !spec.internet) ? "http://cf-ci.internal" : this.env.PUBLIC_URL
    const oidc = job !== undefined && job.job.host !== "isolate" ? { oidc: { url: `${baseUrl}/oidc` } } : {}
    const secrets = job === undefined || this.opened === undefined ? {} : { env: { ...job.env, ...this.opened.env }, redact: [...job.redact, ...this.opened.redact] }
    return { status: 200, body: JSON.stringify({ ...body, ...oidc, ...secrets, leaseToken: lease, leaseMillis: LEASE_MILLIS }) }
  }

  /** False: they cannot be had now. The Run says which secrets, and whether this attempt may still have them. */
  private async open(): Promise<boolean> {
    const spec = this.get<StartSpec>("spec")
    const job = this.get<Prepared>("prepared")?.job?.job
    if (this.opened !== undefined) return true
    if (job === undefined || spec === undefined || spec.owner._tag !== "Run" || job.secrets.length === 0) { this.opened = NO_SECRETS; return true }
    const answer = await this.env.RUN.getByName(spec.owner.run).secrets(spec.attempt).catch(() => null)
    if (answer !== null) this.opened = answer
    return answer !== null
  }
  /** The headers added to this sandbox's requests to `host`. Null: not now, so the request must not go out without them. */
  async headersFor(host: string): Promise<ReadonlyArray<{ readonly header: string; readonly value: string }> | null> {
    const job = this.get<Prepared>("prepared")?.job?.job
    if (job === undefined || !job.secrets.some((s) => s._tag === "Injected" && s.hosts.includes(host))) return []
    if ((this.phase !== "claimed" && this.phase !== "held" && this.phase !== "saving") || !(await this.open())) return null
    return this.opened?.headers.filter((h) => h.host === host) ?? null
  }

  private leased(token: string): boolean {
    const lease = this.get<string>("lease")
    return lease !== undefined && sameText(lease, token) && this.phase !== "ended"
  }
  /** For the git proxy and the bundle download. */
  authorize(token: string): GitGrant | null { return this.leased(token) ? (this.get<Prepared>("prepared")?.git ?? null) : null }

  /** The service images (and OCI job image, if any) this attempt's job declared, for the registry proxy. */
  images(token: string): ReadonlyArray<string> | null {
    return this.ociRefs(token)?.refs ?? null
  }

  /** OCI image refs and optional private registry auth for the `/oci/` pull-through cache. */
  ociRefs(token: string): { readonly refs: ReadonlyArray<string>; readonly registryAuth?: Readonly<Record<string, string>> } | null {
    if (!this.leased(token)) return null
    const prepared = this.get<Prepared>("prepared")
    const job = prepared?.job?.job
    if (job === undefined) return null
    const refs = [...job.services.map((s) => s.ref), ...(job.image._tag === "Oci" ? [job.image.ref] : [])]
    return prepared?.registryAuth === undefined ? { refs } : { refs, registryAuth: prepared.registryAuth }
  }

  /** Mints a short-lived ES256 OIDC workload identity token for a leased non-isolate job. */
  async mintOidc(
    token: string,
    audience: string,
    ttlSec?: number,
  ): Promise<{ readonly ok: true; readonly token: string } | { readonly ok: false; readonly status: 400 | 401 | 403; readonly reason: string }> {
    if (!this.leased(token)) return { ok: false, status: 401, reason: "invalid or expired lease" }
    const spec = this.get<StartSpec>("spec")
    const prepared = this.get<Prepared>("prepared")
    const claim = prepared?.job
    if (spec === undefined || claim === undefined || spec.owner._tag !== "Run") {
      return { ok: false, status: 403, reason: "OIDC tokens are only available for run jobs" }
    }
    if (claim.job.host === "isolate") {
      return { ok: false, status: 403, reason: "OIDC tokens are not available for isolate jobs" }
    }
    const environment =
      prepared?.oidc?.environment ??
      (claim.job.effect._tag === "Once" ? claim.job.effect.environment : undefined)
    const claims: Omit<OidcClaimsInput, "iss" | "jti"> = {
      aud: audience,
      ...(ttlSec === undefined ? {} : { ttlSec }),
      repository: claim.repository,
      ...(prepared?.oidc?.ref !== undefined ? { ref: prepared.oidc.ref } : {}),
      sha: prepared?.oidc?.sha ?? claim.checkout?.sha ?? "unknown",
      pipeline: prepared?.oidc?.pipeline ?? "unknown",
      job: claim.job.id,
      run_id: spec.owner.run,
      attempt: claim.attempt,
      provenance: prepared?.oidc?.provenance ?? "unknown",
      actor: prepared?.oidc?.actor ?? "cf-ci",
      ...(environment === undefined ? {} : { environment }),
    }
    try {
      const jwt = await (this.install() as unknown as OidcHubStub).oidcSign(claims, this.env.PUBLIC_URL, ttlSec)
      return { ok: true, token: jwt }
    } catch (e) {
      if (e instanceof OidcError && (e.code === "invalid_audience" || e.code === "invalid_ttl")) {
        return { ok: false, status: 400, reason: e.message }
      }
      const msg = message(e)
      const status = msg.includes("invalid_audience") || msg.includes("invalid_ttl") || msg.includes("audience") || msg.includes("TTL") ? 400 : 403
      return { ok: false, status, reason: msg }
    }
  }

  async sync(token: string, raw: string): Promise<{ readonly status: number; readonly body?: string }> {
    if (!this.leased(token)) return { status: 410 }
    const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(SyncRequest))(raw)
    if (decoded._tag === "None") return { status: 400 }
    const { seq, events, presign, batch: asked } = decoded.value
    // After a restart nothing is stored before it is known what may not be.
    if (!(await this.open())) return { status: 503 }
    const hidden = this.opened?.redact ?? []
    const safe = (text: string): string => (hidden.length === 0 ? text : scrub(text, hidden))
    const cacheObjects = this.get<Prepared>("prepared")?.cacheObjects ?? {}
    const diskObjects = this.get<Prepared>("prepared")?.diskObjects ?? {}
    const before = this.get<number>("acked") ?? 0
    let acked = before
    let ended: Schema.Json | undefined
    let base = false
    let workspace = false
    let archived: { readonly sha256: string; readonly bytes: number } | undefined
    const savedDisks: Array<{ readonly name: string; readonly fromGen: number; readonly sha256: string; readonly bytes: number }> = []
    const timed: Array<Extract<typeof SyncRequest.Type["events"][number], { readonly _tag: "TestTimes" }>> = []
    this.ctx.storage.transactionSync(() => {
      const outputs = { ...this.get<Record<string, Schema.Json>>("outputs") }
      let failure = this.get<JobReport["failure"]>("failure")
      events.forEach((event, i) => {
        if (seq + i !== acked) return
        this.ctx.storage.sql.exec("insert into event values(?,?,?)", acked, Date.now(), JSON.stringify(event._tag === "Log" ? { ...event, data: safe(event.data) } : event))
        acked++
        if (event._tag === "StepStarted" && !event.step.startsWith("cf-ci/") && this.get("firstStepAt") === undefined) this.set("firstStepAt", Date.now())
        if (event._tag === "StepEnded") {
          const o = event.outcome as { status?: string; outputs?: Schema.Json; tag?: string; message?: string } | null
          if (o?.outputs !== undefined) outputs[event.step] = o.outputs
          if (failure === undefined && o !== null && (o.status === "failure" || o.status === "timeout")) failure = { step: event.step, tag: o.tag ?? "StepFailed", message: safe(o.message ?? o.status).slice(0, 2000) }
        }
        if (event._tag === "StepEnded" && event.step === "cf-ci/checkout" && (event.outcome as { status?: string } | null)?.status === "failure") this.set("checkoutFailed", true)
        if (event._tag === "BaseReady") base = true
        if (event._tag === "WorkspaceReady") workspace = true
        if (event._tag === "WorkspaceArchived" && this.get("workspaceArchived") === undefined) { this.set("workspaceArchived", true); archived = { sha256: event.sha256, bytes: event.bytes } }
        if (event._tag === "DiskSaved") savedDisks.push(event)
        if (event._tag === "TestTimes") timed.push(event)
        if (event._tag === "JobStats") {
          this.set("jobStats", { cpuMs: event.cpuMs, userMs: event.userMs, systemMs: event.systemMs, peakMemoryBytes: event.peakMemoryBytes, wallMs: event.wallMs })
        }
        if (event._tag === "CacheSaved") {
          this.queue({
            _tag: "CacheSaved",
            name: event.name,
            key: event.key,
            sha256: event.sha256,
            bytes: event.bytes,
            ...(event.baseSha256 === undefined ? {} : { baseSha256: event.baseSha256 }),
            ...(event.chainDepth === undefined ? {} : { chainDepth: event.chainDepth }),
            ...(event.deleted === undefined ? {} : { deleted: event.deleted }),
          })
        }
        if (event._tag === "CacheUnchanged") {
          this.queue({ _tag: "CacheUnchanged", name: event.name, key: event.key })
        }
        if (event._tag === "JobHeld") {
          const held = { until: event.until, ...(event.previewPort === undefined ? {} : { previewPort: event.previewPort }) }
          this.set("holdUntil", event.until)
          this.set("held", held)
          if (this.phase === "claimed") this.set("phase", "held")
          this.queue({ _tag: "AttemptHeld", held })
        }
        if (event._tag === "JobEnded") ended = event.report
      })
      this.set("acked", acked)
      this.set("outputs", outputs)
      if (failure !== undefined) this.set("failure", failure)
      this.set("leaseUntil", Date.now() + LEASE_MILLIS + LEASE_GRACE_MILLIS)
      // Test results go into the outbox before the report: the Run judges a failure (flaky or not) by them.
      for (const t of timed) {
        // Bounded before the outbox: a junit glob matching a huge tree must not grow the row without limit.
        const files: Record<string, number> = {}
        for (const [k, v] of Object.entries(t.files).slice(0, 10_000)) files[k] = v
        this.queue({ _tag: "TestTimes", suite: t.suite, files, cases: t.cases.slice(0, 5000) })
      }
      if (ended !== undefined && this.get("reported") === undefined) {
        const r = ended as { status?: string }
        const status: JobReport["status"] = r.status === "success" || r.status === "cancelled" ? r.status : "failure"
        const report: JobReport = { status, outputs, ...(failure === undefined ? {} : { failure }) }
        const reportedAt = Date.now()
        this.set("reported", reportedAt); this.set("phase", "reported"); this.set("endedAt", reportedAt)
        const stats = this.get<JobStatsPayload>("jobStats")
        const rawBootMillis = this.get<number>("bootMillis")
        const startedAt = this.get<number>("startedAt")
        const bootMillis =
          rawBootMillis !== undefined && startedAt !== undefined && rawBootMillis > 1_000_000_000_000
            ? Math.max(0, rawBootMillis - startedAt)
            : rawBootMillis
        const claimedAt = this.get<number>("claimedAt")
        const firstStepAt = this.get<number>("firstStepAt")
        const timing: AttemptTimingPayload = {
          ...(bootMillis === undefined ? {} : { bootMillis }),
          ...(claimedAt === undefined ? {} : { claimedAt }),
          ...(firstStepAt === undefined ? {} : { firstStepAt }),
          reportedAt,
          ...(stats === undefined ? {} : { stats }),
        }
        // No user code ran, so this is the platform's failure, not the job's. Only a restartable job may start again.
        const restartable = this.get<Prepared>("prepared")?.job?.job.effect._tag === "Restartable"
        this.queue(this.get("checkoutFailed") === true && status === "failure" && restartable ? { _tag: "LeaseExpired", liveness: "stopped" } : { _tag: "Reported", report, timing })
      }
    })
    const spec = this.get<StartSpec>("spec")!
    const attemptHash = await sha256(spec.attempt)
    if (timed.length > 0) await this.drain()
    if (archived !== undefined) await this.tell({ _tag: "WorkspaceSaved", archive: { object: artifactObjectKey(attemptHash, "workspace"), ...archived } })
    if (acked !== before) this.wake()
    await this.drain()
    // A save the Hub ignores (no diskObject: the job may not write) is dropped here, not told.
    for (const s of savedDisks) {
      const object = diskObjects[s.name]
      if (object === undefined) continue
      await this.tell({ _tag: "DiskSaved", name: s.name, fromGen: s.fromGen, object, sha256: s.sha256, bytes: s.bytes })
    }
    if (base && this.snapshotting === undefined && this.get("baseSaved") === undefined) {
      this.snapshotting = this.saveBase()
      this.ctx.waitUntil(this.snapshotting)
    }
    if (workspace && this.snapshotting === undefined && this.get("workspaceSaved") === undefined) {
      this.snapshotting = this.saveWorkspace()
      this.ctx.waitUntil(this.snapshotting)
    }
    const uploads: Record<string, string> = {}
    for (const p of presign) {
      if (p.kind === "artifact") {
        // A bad name gets no URL: the runner already fails the step, and nothing is recorded.
        try {
          assertArtifactName(p.name)
        } catch {
          continue
        }
        // Read and written without a wait between, so two syncs at once cannot lose each other's record.
        const held = this.get<Record<string, { sha256: string; bytes: number }>>("artifacts") ?? {}
        if (held[p.name] === undefined) this.set("artifacts", { ...held, [p.name]: { sha256: p.sha256, bytes: p.bytes } })
      }
      let object: string | undefined
      try {
        object = p.kind === "cache" ? cacheObjects[p.name] : p.kind === "disk" ? diskObjects[p.name] : artifactObjectKey(attemptHash, p.kind === "workspace" ? "workspace" : p.name)
      } catch {
        continue
      }
      if (object === undefined || p.bytes > (p.kind === "disk" || p.kind === "workspace" ? DISK_MAX_UPLOAD_BYTES : MAX_UPLOAD_BYTES)) continue
      if (spec.owner._tag === "Run") {
        const delta: CacheDelta | undefined =
          p.baseSha256 !== undefined || p.chainDepth !== undefined || p.deleted !== undefined
            ? {
                ...(p.baseSha256 === undefined ? {} : { baseSha256: p.baseSha256 }),
                ...(p.chainDepth === undefined ? {} : { chainDepth: p.chainDepth }),
                ...(p.deleted === undefined ? {} : { deleted: p.deleted }),
              }
            : undefined
        await (this.env.RUN.getByName(spec.owner.run) as unknown as RunRpcStub)
          .presign(spec.attempt, p.kind, p.name, p.sha256, p.bytes, delta)
          .catch(() => undefined)
      }
      const put = await signToken(Redacted.make(this.env.SIGNING_KEY), { use: "put", object, maxBytes: p.bytes, exp: Math.floor(Date.now() / 1000) + 3600 })
      const baseUrl = (this.get<boolean>("internalOk") ?? !spec.internet) ? "http://cf-ci.internal" : this.env.PUBLIC_URL
      uploads[`${p.kind}/${p.name}`] = `${baseUrl}/blob?token=${encodeURIComponent(put)}&sha256=${p.sha256}`
    }
    const saved = this.get<boolean>("baseSaved")
    const workspaceSaved = this.get<boolean>("workspaceSaved")
    const released = this.get<boolean>("released") === true
    // A dynamic split's machine asks the Run for its next batch over this same lease: the same request id always
    // answers the same batch, so a reply lost in flight is retried without taking a second one. Anything else (an
    // owner that is not a run, a Run that does not know the attempt) leaves the field out and the runner asks again.
    const batch = asked === undefined ? undefined : await this.nextBatch(this.get<StartSpec>("spec")?.owner, asked.request)
    return { status: 200, body: JSON.stringify({ acked, leaseMillis: LEASE_MILLIS, uploads, cancel: this.get("cancel") === true, ...(saved === undefined ? {} : { baseSaved: saved }), ...(workspaceSaved === undefined ? {} : { workspaceSaved }), ...(batch === undefined ? {} : { batch }), ...(released ? { release: true } : {}) }) }
  }

  private async nextBatch(owner: Owner | undefined, request: string): Promise<BatchReply | undefined> {
    if (owner === undefined || owner._tag !== "Run") return undefined
    const spec = this.get<StartSpec>("spec")
    if (spec === undefined) return undefined
    return this.env.RUN.getByName(owner.run).batch(spec.attempt, request).catch(() => undefined)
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

  private async saveWorkspace(): Promise<void> {
    try {
      const snapshot = await this.ctx.container!.snapshotContainer({})
      this.set("workspaceSaved", true)
      await this.tell({ _tag: "WorkspaceSaved", snapshot: snapshot.id, bytes: snapshot.size })
    } catch (e) {
      this.set("workspaceSaved", false)
      await this.tell({ _tag: "WorkspaceFailed", reason: message(e) })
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
    const runStub = spec.owner._tag === "Run" ? (this.env.RUN.getByName(spec.owner.run) as unknown as RunRpcStub) : undefined
    for (const row of this.ctx.storage.sql.exec<{ id: number; json: string }>("select id, json from out order by id").toArray()) {
      const m = JSON.parse(row.json) as OwnerMessage
      try {
        if (runStub !== undefined) {
          if (m._tag === "CacheSaved") {
            const delta: CacheDelta | undefined =
              m.baseSha256 !== undefined || m.chainDepth !== undefined || m.deleted !== undefined
                ? {
                    ...(m.baseSha256 === undefined ? {} : { baseSha256: m.baseSha256 }),
                    ...(m.chainDepth === undefined ? {} : { chainDepth: m.chainDepth }),
                    ...(m.deleted === undefined ? {} : { deleted: m.deleted }),
                  }
                : undefined
            await runStub.cacheSaved(spec.attempt, m.name, m.key, m.sha256, m.bytes, delta)
          } else if (m._tag === "CacheUnchanged") {
            await runStub.cacheUnchanged(spec.attempt, m.name, m.key)
          } else if (m._tag === "AttemptHeld") {
            await runStub.attemptHeld(spec.attempt, m.held)
          } else if (m._tag === "Reported") {
            await runStub.reported(spec.attempt, m.report, m.timing)
          } else {
            await runStub.fromAttempt(spec.attempt, m)
          }
        } else if (spec.owner._tag === "Hub") {
          await this.env.HUB.getByName(spec.owner.hub).fromAttempt(spec.owner.kind, spec.owner.id, m)
        }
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
    else if ((phase === "claimed" || phase === "held") && spec.owner._tag === "Run" && now > (this.get<number>("leaseUntil") ?? now)) await this.tell({ _tag: "LeaseExpired", liveness: "running" })
    if (running && (phase === "claimed" || phase === "held" || phase === "saving") && now - (this.get<number>("timeoutRenewedAt") ?? 0) >= 60_000) {
      await this.keep(spec, now).catch((e: unknown) => this.note(`inactivity timeout renew failed: ${message(e)}`))
    }
    const startedAt = this.get<number>("startedAt") ?? now
    const deadlineAt = this.get<number>("deadlineAt") ?? (startedAt + spec.deadlineMillis + 10 * 60_000)
    const holdUntil = this.get<number>("holdUntil")
    const released = this.get<boolean>("released") === true
    const heldActive = holdUntil !== undefined && !released && now < holdUntil + 5_000
    const effectiveDeadline = holdUntil !== undefined ? Math.max(deadlineAt, holdUntil + 5_000) : deadlineAt
    if (running && !heldActive && now > effectiveDeadline) await this.destroy()
    const grace = this.get<number>("destroyAt")
    if (running && !heldActive && grace !== undefined && now > grace) await this.destroy()
    if (this.phase !== "ended") await this.ctx.storage.setAlarm(now + BEAT_MILLIS)
  }

  async kill(): Promise<void> { await this.ctx.container?.destroy() }
  cancel(): void { this.set("cancel", true); this.wake() }

  /** Releases a held attempt so the runner may exit cleanly on its next `/sync`. */
  async release(by?: string): Promise<void> {
    this.set("released", true)
    if (by !== undefined) this.set("releasedBy", by)
    this.wake()
    const spec = this.get<StartSpec>("spec")
    if (spec?.owner._tag === "Run") {
      await this.tell({ _tag: "AttemptHeld", held: null }).catch(() => undefined)
    }
  }

  /** Executes a bounded shell command inside the running attempt container and scrubs secrets from output. */
  async shell(
    command: string,
    timeoutMs?: number,
  ): Promise<
    | { readonly ok: true; readonly exitCode: number; readonly stdout: string; readonly stderr: string }
    | { readonly ok: false; readonly reason: string }
  > {
    const c = this.ctx.container
    if (c === undefined || !c.running) return { ok: false, reason: "container is not running" }
    if (this.phase === "ended") return { ok: false, reason: "attempt has ended" }
    const boundedTimeout = Math.max(1_000, Math.min(timeoutMs ?? 30_000, 120_000))
    const maxOutputBytes = 512 * 1024
    try {
      await this.open()
      const proc = await c.exec(["/bin/sh", "-c", command], { stdout: "pipe", stderr: "pipe" })
      let timer: ReturnType<typeof setTimeout> | undefined
      const out = await Promise.race([
        proc.output(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`shell command timed out after ${boundedTimeout}ms`)), boundedTimeout)
        }),
      ]).finally(() => {
        if (timer !== undefined) clearTimeout(timer)
      })
      const decoder = new TextDecoder()
      const hidden = this.opened?.redact ?? []
      const clean = (buf: ArrayBuffer): string => {
        const bytes = new Uint8Array(buf)
        const sliced = bytes.byteLength > maxOutputBytes ? bytes.subarray(0, maxOutputBytes) : bytes
        const text = decoder.decode(sliced)
        return hidden.length === 0 ? text : scrub(text, hidden)
      }
      return {
        ok: true,
        exitCode: out.exitCode,
        stdout: clean(out.stdout),
        stderr: clean(out.stderr),
      }
    } catch (e) {
      return { ok: false, reason: message(e) }
    }
  }

  /** Proxies an HTTP request to the attempt container's configured preview port. */
  async preview(request: Request): Promise<Response> {
    const c = this.ctx.container
    if (c === undefined || !c.running) return new Response("container is not running", { status: 503 })
    if (this.phase === "ended") return new Response("attempt has ended", { status: 410 })
    const held = this.get<{ readonly until: number; readonly previewPort?: number }>("held")
    const port = held?.previewPort ?? this.get<Prepared>("prepared")?.job?.job.previewPort
    if (port === undefined || !Number.isInteger(port) || port < 1 || port > 65535) {
      return new Response("no preview port configured for this attempt", { status: 404 })
    }
    const url = new URL(request.url)
    const rest = url.pathname.startsWith("/preview/") ? url.pathname.slice("/preview/".length) : url.pathname
    const slash = rest.indexOf("/")
    const innerPath = slash === -1 ? "/" : rest.slice(slash)
    const targetUrl = new URL(url.toString())
    targetUrl.pathname = innerPath
    targetUrl.searchParams.delete("_preview")
    const headers = new Headers(request.headers)
    headers.delete("authorization")
    const proxied = new Request(targetUrl.toString(), {
      method: request.method,
      headers,
      body: request.method === "GET" || request.method === "HEAD" ? null : request.body,
      redirect: "manual",
    })
    return c.getTcpPort(port).fetch(proxied)
  }

  /** After a report the runner may still be uploading caches: it exits by itself, and is stopped if it does not. */
  async finish(): Promise<void> {
    const holdUntil = this.get<number>("holdUntil")
    const released = this.get<boolean>("released") === true
    const now = Date.now()
    if (this.ctx.container?.running === true && holdUntil !== undefined && !released && now < holdUntil + 5_000) {
      this.set("destroyAt", Math.max(now + SAVE_GRACE_MILLIS, holdUntil + 5_000))
      await this.ctx.storage.setAlarm(now + BEAT_MILLIS)
      return
    }
    if (this.get("reported") !== undefined && this.ctx.container?.running === true) {
      this.set("destroyAt", now + SAVE_GRACE_MILLIS)
      await this.ctx.storage.setAlarm(now + BEAT_MILLIS)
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
  /** Every artifact this attempt uploaded that R2 still holds with the declared checksum and size.
   *  Recorded at presign time, confirmed by head here: a partial upload never counts. */
  async artifacts(): Promise<ReadonlyArray<{ readonly name: string; readonly sha256: string; readonly bytes: number }>> {
    const recorded = this.get<Record<string, { sha256: string; bytes: number }>>("artifacts") ?? {}
    const spec = this.get<StartSpec>("spec")
    if (spec === undefined) return []
    const hash = await sha256(spec.attempt)
    const out: Array<{ name: string; sha256: string; bytes: number }> = []
    const bucket = asBucket(this.env.BUCKET)
    for (const [name, rec] of Object.entries(recorded)) {
      let object: string
      try {
        object = artifactObjectKey(hash, name)
      } catch {
        continue
      }
      const hit = await artifactHead(bucket, object, rec).catch(() => null)
      if (hit === null) continue
      out.push({ name, sha256: hit.sha256, bytes: hit.bytes })
    }
    return out
  }
  /** The last output lines of the first failed step, or of the job, for the check's text. */
  tail(lines: number): string {
    const failure = this.get<JobReport["failure"]>("failure")
    const failed = failure?.step
    const rows = this.ctx.storage.sql.exec<{ json: string }>("select json from event where json like '%\"_tag\":\"Log\"%' order by seq desc limit 400").toArray().reverse()
    const text = rows.map((r) => JSON.parse(r.json) as { step: string; data: string }).filter((e) => failed === undefined || e.step === failed).map((e) => e.data).join("") || (failure?.message ?? "")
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
  | { readonly _tag: "Reported"; readonly report: JobReport; readonly timing?: AttemptTimingPayload }
  | { readonly _tag: "CacheSaved"; readonly name: string; readonly key: string; readonly sha256: string; readonly bytes: number; readonly baseSha256?: string; readonly chainDepth?: number; readonly deleted?: ReadonlyArray<string> }
  | { readonly _tag: "CacheUnchanged"; readonly name: string; readonly key: string }
  | { readonly _tag: "AttemptHeld"; readonly held: { readonly until: number; readonly previewPort?: number } | null }
  | { readonly _tag: "TestTimes"; readonly suite: string; readonly files: Readonly<Record<string, number>>; readonly cases: ReadonlyArray<{ readonly id: string; readonly file?: string | undefined; readonly status: "passed" | "failed" | "skipped"; readonly ms: number }> }
  | { readonly _tag: "LeaseExpired"; readonly liveness: "running" | "stopped" | "absent" }
  | { readonly _tag: "DiskSaved"; readonly name: string; readonly fromGen: number; readonly object: string; readonly sha256: string; readonly bytes: number }
  | { readonly _tag: "WorkspaceSaved"; readonly snapshot: string; readonly bytes: number }
  | { readonly _tag: "WorkspaceSaved"; readonly archive: { readonly object: string; readonly sha256: string; readonly bytes: number } }
  | { readonly _tag: "WorkspaceFailed"; readonly reason: string }
  | { readonly _tag: "LaunchFailed"; readonly kind: "capacity" | "rate-limited" | "ambiguous" | "snapshot-gone"; readonly message: string }
  | { readonly _tag: "HubDone"; readonly result: Schema.Json }
  | { readonly _tag: "HubFailed"; readonly reason: string }
