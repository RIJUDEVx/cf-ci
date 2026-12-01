import type { Plan } from "@cf-ci/plan"
import { decodePlan, evaluate } from "@cf-ci/plan"
import { filesOracle, provenanceOf, type ChangedListing, type CheckRunInput, type DeliveryEvent, type TreeListing } from "@cf-ci/github"
import { content } from "@cf-ci/blobs"
import { DurableObject } from "cloudflare:workers"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Redacted from "effect/Redacted"
import type * as Schema from "effect/Schema"
import { assets } from "./assets.ts"
import type { Owner, OwnerMessage, Size, StartSpec, ClaimBody, GitGrant } from "./attempt.ts"
import { config, type Env, type Provenance } from "./config.ts"
import { files as planFiles, type FileFacts } from "./facts.ts"
import { makeGitHub, repoRef } from "./github.ts"
import type { RunSpec } from "./run.ts"
import { FROZEN_MILLIS, FROZEN_SEED } from "./frozen.ts"
import { toolchainDigest, toolchainScript } from "./toolchain.ts"
import { triggered } from "./triggers.ts"
import { message, sha256 } from "./util.ts"

export const INSTALL = "@install"
const EVALUATE_MILLIS = 5 * 60_000
const BUILD_MILLIS = 30 * 60_000
const ATTEMPTS = 3
const BASE_IDLE_MILLIS = 25 * 24 * 3_600_000 // Cloudflare drops a snapshot 30 days after its last restore

export interface BaseQuery { readonly name: string; readonly key: string; readonly read: ReadonlyArray<string>; readonly write: string | null; readonly size: Size }
export interface BaseAnswer {
  /** null: no disk is ready yet, not even the toolchain. Try again shortly. */
  readonly snapshot: string | null
  readonly ready: boolean
  readonly restored: boolean
  /** Set when this caller should start the builder. */
  readonly build: string | null
}
interface BaseRow extends Record<string, SqlStorageValue> { id: string; name: string; key: string; scope: string; size: string; state: string; snapshot: string | null; bytes: number | null; created: number; used: number | null; buildMs: number | null; primeMs: number | null; tries: number; note: string | null }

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
    sql.exec("create table if not exists stat(at integer, kind text, overhead integer)")
    sql.exec("create table if not exists machine(attempt text primary key, until integer)")
    sql.exec("create table if not exists lock(name text primary key, holder text)")
  }
  private readonly github = makeGitHub(this.env)
  private get sql(): SqlStorage { return this.ctx.storage.sql }
  private get repository(): string { return this.ctx.storage.kv.get<string>("repository") ?? "" }
  private attempt(name: string) { return this.env.ATTEMPT.getByName(name, { locationHint: config().locationHint }) }
  private installHub() { return this.env.HUB.getByName(INSTALL, { locationHint: config().locationHint }) }
  private runStub(id: string) { return this.env.RUN.getByName(id, { locationHint: config().locationHint }) }

  // ── Deliveries ─────────────────────────────────────────────────────────────

  async deliver(repository: string, event: DeliveryEvent): Promise<void> {
    this.ctx.storage.kv.put("repository", repository)
    this.sql.exec("insert or ignore into delivery(id, at, state, json) values(?,?,'new',?)", event.deliveryId, Date.now(), JSON.stringify(event))
    await this.ctx.storage.setAlarm(Date.now() + 1_000)
    this.ctx.waitUntil(this.pump())
  }

  private pumping: Promise<void> | undefined
  private async pump(): Promise<void> {
    while (this.pumping !== undefined) await this.pumping
    this.pumping = this.pumpOnce().finally(() => { this.pumping = undefined })
    await this.pumping
  }
  private async pumpOnce(): Promise<void> {
    for (const row of this.sql.exec<{ id: string; json: string; tries: number }>("select id, json, tries from delivery where state = 'new' order by at limit 20").toArray()) {
      try {
        const state = await this.handle(row.id, JSON.parse(row.json) as DeliveryEvent)
        this.sql.exec("update delivery set state = ? where id = ?", state, row.id)
      } catch (e) {
        const dead = row.tries >= 8
        this.sql.exec("update delivery set tries = tries + 1, state = ?, note = ? where id = ?", dead ? "dead" : "new", message(e), row.id)
        if (!dead) await this.ctx.storage.setAlarm(Date.now() + Math.min(60_000, 1_000 * 2 ** row.tries))
      }
    }
  }

  private async handle(id: string, event: DeliveryEvent): Promise<"done" | "waiting"> {
    const installation = event.installationId
    if (installation !== undefined) this.ctx.storage.kv.put("installation", installation)
    if (event.kind === "check_run" && event.action === "rerequested" && event.headSha !== undefined) {
      const last = this.sql.exec<{ id: string }>("select id from run where spec like ? order by at desc limit 1", `%"sha":"${event.headSha}"%`).toArray()[0]
      if (last !== undefined) await this.rerun(last.id, "failed", event.actor.login)
      return "done"
    }
    if (event.kind !== "pull_request" && event.kind !== "push") return "done"
    if (event.kind === "pull_request" && (event.action === "closed" || event.action === "converted_to_draft")) {
      await this.cancelGroup((s) => s.event["pullRequest"] !== undefined && (s.event["pullRequest"] as { number: number }).number === event.pullRequest?.number)
      return "done"
    }
    if (installation === undefined || event.headSha === undefined || event.deleted || /^0+$/.test(event.headSha)) return "done"
    const repo = repoRef(this.repository, installation)
    let provenance: Provenance = provenanceOf(event, config().protectedBranches)
    // `provenance` can only fall from here, and a push governs itself, so the definition is known before GitHub answers.
    const definition = event.kind === "pull_request" && config().policy.definition(provenance) === "base" ? event.baseSha! : event.headSha
    const [now, tree, changed, commit] = await Promise.all([
      // The event only claims a branch. Trust needs GitHub to say the branch is at this commit.
      provenance === "protected" ? this.github((gh) => gh.getRef(repo, event.ref!.replace(/^refs\//, ""))) : undefined,
      this.github((gh) => gh.getTree(repo, event.headSha!)),
      this.changed(event, repo),
      this.github((gh) => gh.getCommit(repo, definition)),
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
    await this.startRuns(event, { plan, digest: known.digest, provenance, tree, changed, installation, definition })
    return "done"
  }

  private async changed(event: DeliveryEvent, repo: ReturnType<typeof repoRef>): Promise<ChangedListing> {
    if (event.pullRequest !== undefined) return this.github((gh) => gh.pullRequestFiles(repo, event.pullRequest!.number))
    if (event.baseSha === undefined || /^0+$/.test(event.baseSha)) return { truncated: true, paths: [] }
    return this.github((gh) => gh.compareFiles(repo, event.baseSha!, event.headSha!)).catch(() => ({ truncated: true, paths: [] }))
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
      await this.ctx.storage.setAlarm(Date.now() + 5_000)
      return
    }
    const name = `eval.${this.repository}.${id}.${tries}`
    const stub = this.attempt(name)
    const git: GitGrant = { repository: this.repository, installationId: what.installation, contents: "read" }
    await stub.prepare({
      git, cacheObjects: {},
      evaluate: { checkout: { url: `http://cf-ci.internal/git/${this.repository}`, sha: what.sha, depth: 1 }, commitMillis: FROZEN_MILLIS, seed: FROZEN_SEED },
    })
    const started = await stub.start({ attempt: name, owner: this.owner("evaluate", id), mode: "evaluate", size: "standard-2", snapshot: toolchain, internet: false, hosts: ["registry.npmjs.org"], deadlineMillis: EVALUATE_MILLIS })
    if (!started.ok) await this.evalFailed(id, started.message)
  }
  private owner(kind: "base" | "evaluate", id: string): Owner { return { _tag: "Hub", hub: this.repository.toLowerCase(), kind, id } }

  private async evalFailed(id: string, reason: string): Promise<void> {
    const row = this.sql.exec<{ tries: number; json: string }>("select tries, json from eval where id = ?", id).toArray()[0]
    if (row === undefined) return
    if (row.tries < ATTEMPTS) { this.sql.exec("update eval set state = 'queued' where id = ?", id); await this.ctx.storage.setAlarm(Date.now() + 3_000); return }
    await this.evalProblems(id, [{ file: "ci/index.ts", line: 1, message: `could not be evaluated: ${reason}` }])
  }
  private async evalProblems(id: string, problems: ReadonlyArray<{ file: string; line: number; message: string }>): Promise<void> {
    this.sql.exec("update eval set state = 'failed' where id = ?", id)
    for (const d of this.waiting(id)) {
      await this.check(d.event, "completed", "failure", "The pipeline is invalid", problems.map((p) => `- \`${p.file}:${p.line}\` ${p.message}`).join("\n").slice(0, 60_000), problems)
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
    if (event.headSha === undefined || event.installationId === undefined) return
    await this.github((gh) => gh.ensureCheckRun(repoRef(this.repository, event.installationId!), {
      name: "cf-ci", headSha: event.headSha!, externalId: `plan:${event.headSha}`, status, ...(conclusion === undefined ? {} : { conclusion }),
      output: { title, summary, annotations: problems.filter((p) => p.line > 0).slice(0, 50).map((p) => ({ path: p.file, startLine: p.line, endLine: p.line, level: "failure" as const, message: p.message })) },
    }))
  }

  /** Every GitHub write a run makes goes through here, so one object holds one token for the repository. */
  async checkRun(installation: number, input: CheckRunInput): Promise<number> {
    return (await this.github((gh) => gh.ensureCheckRun(repoRef(this.repository, installation), input))).id
  }
  /** For the git proxy only. Never sent to a sandbox. */
  async gitToken(repository: string, installation: number, contents: "read" | "write"): Promise<string> {
    const { repo } = repoRef(repository, installation)
    return Redacted.value(await this.github((gh) => gh.installationToken({ installationId: installation, repositories: [repo], permissions: { contents } })))
  }

  // ── Runs ───────────────────────────────────────────────────────────────────

  private async startRuns(event: DeliveryEvent, a: { plan: Plan; digest: string; provenance: Provenance; tree: TreeListing; changed: ChangedListing; installation: number; definition: string }): Promise<void> {
    const oracle = filesOracle({ tree: a.tree, changed: a.changed })
    const pr = event.pullRequest
    const fields: Record<string, Schema.Json> = {
      kind: event.kind, sha: event.headSha!, ref: event.ref ?? "", actor: event.actor.login,
      ...(event.baseSha === undefined ? {} : { baseSha: event.baseSha }),
      ...(pr === undefined ? {} : { pullRequest: { number: pr.number, title: pr.title, draft: pr.draft, labels: [...pr.labels] } }),
    }
    let started = 0
    for (const pipeline of a.plan.pipelines) {
      if (!triggered(pipeline, event, a.changed)) continue
      const id = (await sha256(`${this.repository}\n${event.deliveryId}\n${pipeline.name}`)).slice(0, 20)
      const spec: RunSpec = {
        id, repository: this.repository, installation: a.installation, plan: a.digest, pipeline: pipeline.name, event: fields, inputs: {},
        sha: event.headSha!, ref: event.ref ?? "", title: pr?.title ?? event.ref ?? "", actor: event.actor.login, provenance: a.provenance,
        definitionSha: a.definition, facts: planFiles(pipeline, oracle), attemptOf: null, reuseOutputs: {},
      }
      await this.enqueue(spec, pipeline)
      started++
    }
    await this.check(event, "completed", "success", started === 1 ? "1 pipeline started" : `${started} pipelines started`, a.plan.pipelines.map((p) => `- ${p.name}`).join("\n"))
  }

  private async enqueue(spec: RunSpec, pipeline: Plan["pipelines"][number]): Promise<void> {
    const c = pipeline.concurrency
    let group = `${pipeline.name}\n${spec.id}`
    let start = true
    if (c !== undefined) {
      const value = evaluate(c.group, { event: spec.event, inputs: spec.inputs, outputs: () => undefined, statuses: () => undefined, files: spec.facts === undefined ? noFiles : factsOracle(spec.facts) })
      if (value._tag === "Value") group = `${pipeline.name}\n${JSON.stringify(value.value)}`
      const busy = this.sql.exec<{ id: string; state: string }>("select id, state from run where grp = ? and state in ('queued','active') and id != ?", group, spec.id).toArray()
      if (c.whenBusy === "cancel-running") for (const b of busy) await this.cancel(b.id, spec.actor)
      else if (busy.length > 0) {
        if (c.whenBusy === "replace-queued") for (const b of busy) if (b.state === "queued") await this.cancel(b.id, spec.actor)
        start = !busy.some((b) => b.state === "active")
      }
    }
    this.sql.exec("insert or ignore into run(id, at, pipeline, grp, state, summary, spec) values(?,?,?,?,?,?,?)", spec.id, Date.now(), pipeline.name, group, start ? "active" : "queued", JSON.stringify({ status: "queued" }), JSON.stringify(spec))
    if (start) await this.runStub(spec.id).begin(spec)
    else await this.runStub(spec.id).hold(spec)
  }

  /** Called by a run as it changes. Frees the next queued run of its group when this one ends. */
  async runChanged(id: string, summary: Schema.Json, done: boolean): Promise<void> {
    this.sql.exec("update run set summary = ?, state = ? where id = ?", JSON.stringify(summary), done ? "done" : "active", id)
    if (!done) return
    const group = this.sql.exec<{ grp: string }>("select grp from run where id = ?", id).toArray()[0]?.grp
    if (group === undefined) return
    const busy = this.sql.exec<{ n: number }>("select count(*) as n from run where grp = ? and state = 'active'", group).one().n
    if (busy > 0) return
    const next = this.sql.exec<{ id: string; spec: string }>("select id, spec from run where grp = ? and state = 'queued' order by at limit 1", group).toArray()[0]
    if (next === undefined) return
    this.sql.exec("update run set state = 'active' where id = ?", next.id)
    await this.runStub(next.id).begin(JSON.parse(next.spec) as RunSpec)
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

  list(limit: number, before: string | null): ReadonlyArray<{ readonly at: number; readonly summary: Schema.Json }> {
    const at = before === null ? Number.MAX_SAFE_INTEGER : (this.sql.exec<{ at: number }>("select at from run where id = ?", before).toArray()[0]?.at ?? 0)
    return this.sql.exec<{ at: number; summary: string }>("select at, summary from run where at < ? order by at desc limit ?", at, Math.min(limit, 100)).toArray().map((r) => ({ at: r.at, summary: JSON.parse(r.summary) as Schema.Json }))
  }

  // ── Locks (run-once jobs, later) ───────────────────────────────────────────

  acquire(name: string, holder: string): boolean {
    this.sql.exec("insert or ignore into lock values(?,?)", name, holder)
    return this.sql.exec<{ holder: string }>("select holder from lock where name = ?", name).one().holder === holder
  }
  release(name: string, holder: string): void { this.sql.exec("delete from lock where name = ? and holder = ?", name, holder) }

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
    const toolchain = await this.knownToolchain(q.size)
    if (toolchain === null) return { snapshot: null, ready: false, restored: false, build: null }
    if (q.name === "") return { snapshot: toolchain, ready: true, restored: false, build: null }
    const fresh = Date.now() - BASE_IDLE_MILLIS
    const key = await this.baseKey(q.key)
    for (const scope of q.read) {
      const hit = this.sql.exec<BaseRow>("select * from base where name = ? and key = ? and scope = ? and size = ? and state = 'ready' and coalesce(used, created) > ? order by created desc limit 1", q.name, key, scope, q.size, fresh).toArray()[0]
      if (hit !== undefined) { this.used(hit.id, "hit"); return { snapshot: hit.snapshot, ready: true, restored: true, build: null } }
    }
    let build: string | null = null
    if (q.write !== null) {
      const id = (await sha256([q.name, key, q.write, q.size].join("\n"))).slice(0, 24)
      const row = this.sql.exec<BaseRow>("select * from base where id = ?", id).toArray()[0]
      const stale = row !== undefined && (row.state === "building" || row.state === "priming") && Date.now() - row.created > BUILD_MILLIS + 10 * 60_000
      if (row === undefined || ((row.state === "failed" || row.state === "ready" || stale) && row.tries < ATTEMPTS)) {
        this.sql.exec("insert or replace into base(id, name, key, scope, size, state, created, tries) values(?,?,?,?,?,'building',?,?)", id, q.name, key, q.write, q.size, Date.now(), (row?.tries ?? 0) + 1)
        build = id
      }
    }
    for (const scope of q.read) {
      const near = this.sql.exec<BaseRow>("select * from base where name = ? and scope = ? and size = ? and state = 'ready' and coalesce(used, created) > ? order by created desc limit 1", q.name, scope, q.size, fresh).toArray()[0]
      if (near !== undefined) { this.used(near.id, "stale"); return { snapshot: near.snapshot, ready: true, restored: false, build } }
    }
    this.stat("miss", null)
    return { snapshot: toolchain, ready: true, restored: false, build }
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
    const name = `base.${this.repository}.${id}.${row.tries}`
    const stub = this.attempt(name)
    await stub.prepare({ job: claim, git, cacheObjects: {} })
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

  async caches(): Promise<{ bases: ReadonlyArray<BaseRow>; stats: Record<string, number> }> {
    const since = Date.now() - 7 * 24 * 3_600_000
    const count = (kind: string) => this.sql.exec<{ n: number }>("select count(*) as n from stat where kind = ? and at > ?", kind, since).one().n
    const overheads = this.sql.exec<{ overhead: number }>("select overhead from stat where kind = 'job' and overhead is not null and at > ? order by overhead", since).toArray()
    return {
      bases: this.sql.exec<BaseRow>("select * from base order by created desc limit 100").toArray(),
      stats: { jobs: count("job"), baseHits: count("hit"), baseStale: count("stale"), baseMisses: count("miss"), reused: count("reused"), medianOverheadMs: overheads[Math.floor(overheads.length / 2)]?.overhead ?? 0 },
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
  leave(attempt: string): void { this.sql.exec("delete from machine where attempt = ?", attempt) }

  // ── Toolchain (only on the "@install" hub) ─────────────────────────────────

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
      const name = `${id}.${(built?.tries ?? 0) + 1}`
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
    if (kind === "toolchain") { this.sql.exec("update base set state = 'ready', snapshot = ?, bytes = ?, buildMs = ?, used = ? where id = ?", r.snapshot, r.bytes ?? null, Date.now() - row.created, Date.now(), id); return }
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
    this.sql.exec("delete from delivery where state in ('done','dead') and at < ?", Date.now() - 14 * 24 * 3_600_000)
    const open = this.sql.exec<{ n: number }>("select (select count(*) from delivery where state = 'new') + (select count(*) from eval where state in ('queued','running')) as n").one().n
    if (open > 0 && (await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + 5_000)
  }
}

interface EvalSpec { readonly repository: string; readonly installation: number; readonly sha: string; readonly treeSha: string; readonly ci: string; readonly provenance: Provenance; readonly headSha: string }

const noFiles = { hash: () => "", changed: () => true }
export const factsOracle = (facts: FileFacts) => ({
  hash: (globs: ReadonlyArray<string>) => facts.hash[JSON.stringify(globs)] ?? "unknown",
  changed: (globs: ReadonlyArray<string>, except: ReadonlyArray<string>) => facts.changed[JSON.stringify([globs, except])] ?? true,
})

const globProblems = (plan: Plan): ReadonlyArray<{ file: string; line: number; message: string }> => {
  const out: Array<{ file: string; line: number; message: string }> = []
  for (const p of plan.pipelines) for (const j of p.jobs) {
    try { planFiles({ ...p, jobs: [j] }, filesOracle({ tree: { commit: "", truncated: false, entries: [] }, changed: { truncated: false, paths: [] } })) }
    catch (e) { out.push({ file: j.source.file, line: j.source.line, message: message(e) }) }
  }
  return out
}
