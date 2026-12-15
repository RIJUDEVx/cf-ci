import type { Schema } from "effect"
import { ApproveBody, CancelBody, DispatchBody, PutSecretBody, RerunBody, ResolveBody } from "@cf-ci/api"
import type { InstanceKey } from "@cf-ci/plan"
import * as S from "effect/Schema"
import { downloadArtifact, listArtifacts } from "./artifacts.ts"
import type { AuditAction, AuditEntry, AuditEntryInput, AuditQuery } from "./audit.ts"
import { config, type Env } from "./config.ts"
import { bounded, message, sameText } from "./util.ts"

type Json = Schema.Json
const fail = (status: number, tag: string, text: string): Response => Response.json({ error: { tag, message: text } }, { status })
const hub = (env: Env, repository: string) => env.HUB.getByName(repository.toLowerCase(), { locationHint: config().locationHint })
const run = (env: Env, id: string) => env.RUN.getByName(id, { locationHint: config().locationHint })
const RUN_ID = /^[0-9a-f]{20}$/
const ATTEMPT_ID = /^[0-9a-f]{20}\./
const VALID_AUDIT_ACTIONS: ReadonlySet<string> = new Set<AuditAction>([
  "dispatch",
  "cancel",
  "rerun",
  "approve",
  "resolve",
  "release",
  "shell",
  "secret_set",
  "secret_delete",
  "oidc_mint",
  "deploy_gate",
])

export interface StepMetricsView {
  readonly cpuMs: number
  readonly userMs: number
  readonly systemMs: number
  readonly peakMemoryBytes: number
}

export interface StatsReportPayload {
  readonly waits: {
    readonly count: number
    readonly p50Ms: number
    readonly p95Ms: number
    readonly maxMs: number
    readonly countsByReason: Readonly<Record<string, number>>
  }
  readonly advice: Readonly<Record<string, {
    readonly current: string
    readonly recommended: string
    readonly reason: string
    readonly p95CpuPct: number
    readonly p95MemPct: number
  }>>
  readonly cost: { readonly totalUsd: number; readonly byJob: Readonly<Record<string, number>> }
}

interface AuditAndStatsHubStub {
  recordAudit(entry: AuditEntryInput): Promise<AuditEntry>
  queryAudit(query?: AuditQuery): Promise<ReadonlyArray<AuditEntry>>
  statsReport(repository?: string): Promise<StatsReportPayload>
}

interface AttemptControlStub {
  release(by?: string): Promise<void>
  shell(command: string, timeoutMs?: number): Promise<
    | { readonly ok: true; readonly exitCode: number; readonly stdout: string; readonly stderr: string }
    | { readonly ok: false; readonly reason: string }
  >
}

const actorOf = (request: Request): string => {
  const email = request.headers.get("cf-access-authenticated-user-email")?.trim()
  if (email !== undefined && email !== "") return email
  const header = request.headers.get("x-cf-ci-actor")?.trim()
  if (header !== undefined && header !== "") return header
  return "operator"
}

const ipOf = (request: Request): string | undefined => {
  const ip = request.headers.get("cf-connecting-ip")?.trim()
  return ip !== undefined && ip !== "" ? ip : undefined
}

const sanitizeShellPreview = (command: string): string =>
  command
    .replace(/([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASS|KEY|AUTH)[A-Z0-9_]*)=('[^']*'|"[^"]*"|\S+)/gi, "$1=[redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200)

const audit = async (
  env: Env,
  request: Request,
  entry: Omit<AuditEntryInput, "actor" | "ip">,
): Promise<void> => {
  const ip = ipOf(request)
  await (hub(env, "@install") as unknown as AuditAndStatsHubStub)
    .recordAudit({ ...entry, actor: actorOf(request), ...(ip === undefined ? {} : { ip }) })
    .catch(() => undefined)
}

interface Step {
  id: string
  name: string
  status: "running" | "success" | "failure" | "cancelled" | "skipped"
  startedAt?: number
  finishedAt?: number
  exitCode?: number
  message?: string
  cpuMs?: number
  userMs?: number
  systemMs?: number
  peakMemoryBytes?: number
}

const steps = (rows: ReadonlyArray<{ readonly event: Json }>, jobDone: boolean): ReadonlyArray<Step> => {
  const out = new Map<string, Step>()
  for (const { event } of rows) {
    const e = event as { _tag: string; step?: string; at?: number; outcome?: { status?: string; exitCode?: number; message?: string; metrics?: Partial<StepMetricsView> } }
    if (e.step === undefined) continue
    if (e._tag === "StepStarted") out.set(e.step, { id: e.step, name: e.step.startsWith("cf-ci/") ? e.step : e.step.split("/").slice(2).join("/") || e.step, status: "running", ...(e.at === undefined ? {} : { startedAt: e.at }) })
    if (e._tag === "StepEnded") {
      const s = out.get(e.step)
      if (s === undefined) continue
      const o = e.outcome ?? {}
      s.status = o.status === "success" || o.status === "skipped" || o.status === "cancelled" ? o.status : "failure"
      if (e.at !== undefined) s.finishedAt = e.at
      if (Number.isInteger(o.exitCode)) s.exitCode = o.exitCode!
      if (typeof o.message === "string") s.message = o.message
      const m = o.metrics
      if (m !== undefined && typeof m === "object") {
        if (typeof m.cpuMs === "number" && Number.isFinite(m.cpuMs)) s.cpuMs = m.cpuMs
        if (typeof m.userMs === "number" && Number.isFinite(m.userMs)) s.userMs = m.userMs
        if (typeof m.systemMs === "number" && Number.isFinite(m.systemMs)) s.systemMs = m.systemMs
        if (typeof m.peakMemoryBytes === "number" && Number.isFinite(m.peakMemoryBytes)) s.peakMemoryBytes = Math.round(m.peakMemoryBytes)
      }
    }
  }
  if (jobDone) for (const s of out.values()) if (s.status === "running") s.status = "cancelled"
  return [...out.values()]
}

export const api = async (request: Request, env: Env): Promise<Response> => {
  const token = /^Bearer (\S+)$/.exec(request.headers.get("authorization") ?? "")?.[1] ?? ""
  if (env.OPERATOR_TOKEN.length < 20 || !sameText(token, env.OPERATOR_TOKEN)) return fail(401, "Unauthorized", "a valid operator token is required")
  const url = new URL(request.url)
  const parts = url.pathname.split("/").slice(2).map(decodeURIComponent)
  const q = url.searchParams
  const repositories = config().repositories
  const body = async <A>(schema: S.Codec<A, unknown>): Promise<A | undefined> => {
    const text = await request.text()
    let raw: unknown
    try { raw = text === "" ? {} : JSON.parse(text) } catch { return undefined }
    const d = S.decodeUnknownOption(schema)(raw)
    return d._tag === "Some" ? d.value : undefined
  }
  try {
    if (parts[0] === "runs" && parts.length === 1 && request.method === "GET") {
      const wanted = q.get("repository")
      const limit = Math.max(1, Math.min(100, Number(q.get("limit") ?? "30") || 30))
      const chosen = repositories.filter((r) => wanted === null || r.toLowerCase() === wanted.toLowerCase())
      const pages = await Promise.all(chosen.map((r) => hub(env, r).list(limit, q.get("before"))))
      const runs = pages.flat().sort((a, b) => b.at - a.at).slice(0, limit).map((r) => r.summary).filter((s) => typeof s === "object" && s !== null && "id" in s)
      return Response.json({ runs })
    }
    if (parts[0] === "runs" && parts[1] !== undefined && !RUN_ID.test(parts[1])) return fail(404, "NotFound", "no such run")
    if (parts[0] === "runs" && parts[1] !== undefined) {
      const id = parts[1]
      const stub = run(env, id)
      if (!(await stub.exists())) return fail(404, "NotFound", "no such run")
      if (parts.length === 2 && request.method === "GET") {
        const v = await stub.view()
        const jobs = await Promise.all(v.jobs.map(async (j) => ({
          ...j, steps: j.attempt === undefined ? [] : steps(await env.ATTEMPT.getByName(j.attempt, { locationHint: config().locationHint }).steps(), j.finishedAt !== undefined),
        })))
        return Response.json({ ...v, jobs })
      }
      if (parts.length === 3 && request.method === "POST") {
        const actor = actorOf(request)
        switch (parts[2]) {
          case "cancel": {
            const b = await body(CancelBody)
            if (b === undefined) return fail(400, "BadRequest", "body")
            await stub.cancel(actor, b.job === undefined ? undefined : ({ job: b.job, key: b.key ?? "" } as InstanceKey))
            await audit(env, request, { action: "cancel", target: b.job === undefined ? id : `${id}:${b.job}` })
            return Response.json({})
          }
          case "rerun": {
            const b = await body(RerunBody)
            if (b === undefined) return fail(400, "BadRequest", "body")
            const repository = (await stub.view()).run.repository
            const next = await hub(env, repository).rerun(id, b.only, actor)
            if (next === null) return fail(404, "NotFound", "no such run")
            await audit(env, request, { action: "rerun", repository, target: next, detail: `from:${id} only:${b.only}` })
            return Response.json({ id: next })
          }
          case "approve": {
            const b = await body(ApproveBody)
            if (b === undefined) return fail(400, "BadRequest", "body")
            const ok = await stub.approve(actor, { job: b.job, key: b.key } as InstanceKey)
            if (!ok) return fail(403, "Forbidden", "nothing to approve here: an environment is approved on GitHub, by one of its reviewers")
            await audit(env, request, { action: "approve", target: `${id}:${b.job}` })
            return Response.json({})
          }
          case "resolve": {
            const b = await body(ResolveBody)
            if (b === undefined) return fail(400, "BadRequest", "body")
            await stub.resolve(actor, { job: b.job, key: b.key } as InstanceKey, b.as)
            await audit(env, request, { action: "resolve", target: `${id}:${b.job}`, detail: b.as })
            return Response.json({})
          }
        }
      }
    }
    if (parts[0] === "dispatch" && parts.length === 2 && parts[1] !== undefined && RUN_ID.test(parts[1]) && request.method === "GET") {
      // A dispatch lives in its repository's hub; the id alone does not name it.
      const id = parts[1]
      let status: { readonly state: string; readonly id?: string; readonly reason?: string } | null = null
      for (const repository of repositories) {
        const found = await hub(env, repository).dispatchStatus(id)
        if (found !== null) {
          status = found
          break
        }
      }
      if (status === null) return fail(404, "NotFound", "no such dispatch")
      return Response.json(status)
    }
    if (parts[0] === "dispatch" && parts.length === 1 && request.method === "POST") {
      const b = await body(DispatchBody)
      if (b === undefined) return fail(400, "BadRequest", "body must name a repository and pipeline")
      if (!repositories.some((r) => r.toLowerCase() === b.repository.toLowerCase())) {
        return fail(404, "NotFound", "repository not configured")
      }
      const reply = await hub(env, b.repository).dispatch({
        repository: b.repository, pipeline: b.pipeline,
        ...(b.ref === undefined ? {} : { ref: b.ref }), ...(b.inputs === undefined ? {} : { inputs: b.inputs }), ...(b.key === undefined ? {} : { key: b.key }),
      })
      if (!reply.ok) return fail(400, "BadRequest", reply.reason)
      await audit(env, request, { action: "dispatch", repository: b.repository, target: reply.id, detail: b.pipeline })
      return Response.json({ id: reply.id }, { status: 202 })
    }
    if (parts[0] === "schedules" && parts.length === 1 && request.method === "GET") {
      const wanted = q.get("repository")
      const chosen = repositories.filter((r) => wanted === null || r.toLowerCase() === wanted.toLowerCase())
      const perRepo = await Promise.all(chosen.map((r) => hub(env, r).schedules()))
      return Response.json({ schedules: perRepo.flat() })
    }
    if (parts[0] === "early" && parts.length === 1 && request.method === "GET") {
      const wanted = (q.get("repository") ?? "").toLowerCase()
      const known = repositories.find((r) => r.toLowerCase() === wanted)
      if (known === undefined) return fail(404, "NotFound", "repository not configured")
      return Response.json({ early: await hub(env, known).earlyList() })
    }
    if (parts[0] === "hooks" && parts.length === 4 && request.method === "GET") {
      const [owner, name, hook] = [parts[1], parts[2], parts[3]] as [string, string, string]
      if (!/^[A-Za-z0-9._-]+$/.test(owner) || !/^[A-Za-z0-9._-]+$/.test(name) || !/^[A-Za-z0-9._-]+$/.test(hook)) {
        return fail(404, "NotFound", "no such hook")
      }
      const repository = `${owner}/${name}`
      if (!repositories.some((r) => r.toLowerCase() === repository.toLowerCase())) {
        return fail(404, "NotFound", "repository not configured")
      }
      return Response.json({ secret: await hub(env, repository).hookSecret(repository, hook) })
    }
    // Artifact listing and download.
    if (parts[0] === "runs" && parts[1] !== undefined && RUN_ID.test(parts[1]) && parts.length === 3 && parts[2] === "artifacts" && request.method === "GET") {
      return Response.json({ artifacts: await listArtifacts(env, parts[1]) })
    }
    if (parts[0] === "artifacts" && parts.length === 1 && request.method === "GET") {
      return downloadArtifact(env, request, q.get("attempt") ?? "", q.get("name") ?? "")
    }
    if (parts[0] === "attempts" && parts[1] !== undefined && ATTEMPT_ID.test(parts[1]) && parts[2] === "events" && request.method === "GET") {
      const from = Math.max(0, Number(q.get("from") ?? "0") || 0)
      const wait = Math.max(0, Math.min(25, Number(q.get("wait") ?? "0") || 0))
      const page = await env.ATTEMPT.getByName(parts[1], { locationHint: config().locationHint }).events(from, wait * 1000)
      // Every stored event has an entry, so a reader can see that `seq` has no holes.
      const events = page.events.map(({ seq, at, event }) => {
        const e = event as { _tag: string; step?: string; fd?: string; data?: string; message?: string; level?: string; outcome?: { status?: string; message?: string } }
        const step = e.step ?? ""
        if (e._tag === "Log") return { seq, step, fd: e.fd === "stderr" ? "stderr" : "stdout", text: e.data ?? "", at }
        const note = e._tag === "Annotation" ? `${e.level ?? ""}: ${e.message ?? ""}\n` : e._tag === "StepStarted" ? `> ${step}\n` : e._tag === "StepEnded" ? `< ${step}: ${e.outcome?.status ?? ""}${e.outcome?.status === "failure" && e.outcome.message !== undefined ? `: ${e.outcome.message}` : ""}\n` : ""
        return { seq, step, fd: "note", text: note, at }
      })
      return Response.json({ events, next: page.next, done: page.done })
    }
    if (parts[0] === "attempts" && parts[1] !== undefined && ATTEMPT_ID.test(parts[1]) && parts[2] === "times" && request.method === "GET") {
      return Response.json(await env.ATTEMPT.getByName(parts[1], { locationHint: config().locationHint }).times())
    }
    // Stops the machine and says nothing else, as a lost host would: the run must notice and recover by itself.
    if (parts[0] === "attempts" && parts[1] !== undefined && ATTEMPT_ID.test(parts[1]) && parts[2] === "kill" && request.method === "POST") {
      await env.ATTEMPT.getByName(parts[1], { locationHint: config().locationHint }).kill()
      return Response.json({})
    }
    if (parts[0] === "attempts" && parts[1] !== undefined && ATTEMPT_ID.test(parts[1]) && parts[2] === "release" && request.method === "POST") {
      const attemptId = parts[1]
      await (env.ATTEMPT.getByName(attemptId, { locationHint: config().locationHint }) as unknown as AttemptControlStub).release(actorOf(request))
      await audit(env, request, { action: "release", target: attemptId })
      return Response.json({})
    }
    if (parts[0] === "attempts" && parts[1] !== undefined && ATTEMPT_ID.test(parts[1]) && parts[2] === "shell" && request.method === "POST") {
      const attemptId = parts[1]
      const raw = await bounded(request, 32 * 1024)
      if (raw === undefined) return fail(413, "PayloadTooLarge", "body too large")
      let parsed: unknown
      try { parsed = JSON.parse(new TextDecoder().decode(raw)) } catch { return fail(400, "BadRequest", "body must be JSON") }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return fail(400, "BadRequest", "body must be an object")
      const obj = parsed as { readonly command?: unknown; readonly timeoutMs?: unknown }
      if (typeof obj.command !== "string" || obj.command.length === 0 || obj.command.length > 16384) {
        return fail(400, "BadRequest", "command must be a non-empty string <= 16384 chars")
      }
      if (obj.timeoutMs !== undefined && (typeof obj.timeoutMs !== "number" || !Number.isFinite(obj.timeoutMs) || obj.timeoutMs <= 0)) {
        return fail(400, "BadRequest", "timeoutMs must be a positive number")
      }
      const res = await (env.ATTEMPT.getByName(attemptId, { locationHint: config().locationHint }) as unknown as AttemptControlStub).shell(obj.command, obj.timeoutMs)
      await audit(env, request, { action: "shell", target: attemptId, detail: sanitizeShellPreview(obj.command) })
      if (!res.ok) return fail(409, "Conflict", res.reason)
      return Response.json({ exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr })
    }
    if (parts[0] === "audit" && parts.length === 1 && request.method === "GET") {
      const actionParam = q.get("action")
      if (actionParam !== null && !VALID_AUDIT_ACTIONS.has(actionParam)) {
        return fail(400, "BadRequest", "invalid audit action")
      }
      const sinceRaw = q.get("since")
      const beforeRaw = q.get("before")
      const limitRaw = q.get("limit")
      const since = sinceRaw !== null && Number.isFinite(Number(sinceRaw)) ? Number(sinceRaw) : undefined
      const before = beforeRaw !== null && Number.isFinite(Number(beforeRaw)) ? Number(beforeRaw) : undefined
      const limit = limitRaw !== null && Number.isFinite(Number(limitRaw)) ? Number(limitRaw) : undefined
      const repoParam = q.get("repository") ?? undefined
      const query: AuditQuery = {
        ...(repoParam === undefined ? {} : { repository: repoParam }),
        ...(actionParam === null ? {} : { action: actionParam as AuditAction }),
        ...(since === undefined ? {} : { since }),
        ...(before === undefined ? {} : { before }),
        ...(limit === undefined ? {} : { limit }),
      }
      const entries = await (hub(env, "@install") as unknown as AuditAndStatsHubStub).queryAudit(query)
      return Response.json({ entries })
    }
    if (parts[0] === "stats" && parts.length === 1 && request.method === "GET") {
      const wanted = q.get("repository")
      const known = wanted === null ? undefined : repositories.find((r) => r.toLowerCase() === wanted.toLowerCase())
      if (wanted !== null && known === undefined) return fail(404, "NotFound", "repository not configured")
      const targets = known === undefined ? repositories : [known]
      const reports = await Promise.all(targets.map((r) => (hub(env, r) as unknown as AuditAndStatsHubStub).statsReport(r)))
      if (reports.length === 1 && reports[0] !== undefined) return Response.json(reports[0])
      const countsByReason: Record<string, number> = { cap: 0, capacity: 0, rest: 0, lock: 0, approval: 0, dependency: 0 }
      let count = 0
      let maxMs = 0
      let p50Weighted = 0
      let p95Weighted = 0
      const advice: Record<string, StatsReportPayload["advice"][string]> = {}
      const byJob: Record<string, number> = {}
      let totalUsd = 0
      for (let i = 0; i < reports.length; i++) {
        const rep = reports[i]!
        const repoName = targets[i]!
        count += rep.waits.count
        maxMs = Math.max(maxMs, rep.waits.maxMs)
        p50Weighted += rep.waits.p50Ms * rep.waits.count
        p95Weighted += rep.waits.p95Ms * rep.waits.count
        for (const [k, v] of Object.entries(rep.waits.countsByReason)) countsByReason[k] = (countsByReason[k] ?? 0) + v
        for (const [jobId, adv] of Object.entries(rep.advice)) advice[targets.length > 1 ? `${repoName}:${jobId}` : jobId] = adv
        totalUsd += rep.cost.totalUsd
        for (const [jobId, usd] of Object.entries(rep.cost.byJob)) {
          const key = targets.length > 1 ? `${repoName}:${jobId}` : jobId
          byJob[key] = Math.round(((byJob[key] ?? 0) + usd) * 1_000_000) / 1_000_000
        }
      }
      return Response.json({
        waits: {
          count,
          p50Ms: count > 0 ? Math.round(p50Weighted / count) : 0,
          p95Ms: count > 0 ? Math.round(p95Weighted / count) : 0,
          maxMs,
          countsByReason,
        },
        advice,
        cost: { totalUsd: Math.round(totalUsd * 1_000_000) / 1_000_000, byJob },
      })
    }
    if (parts[0] === "caches" && request.method === "GET") {
      const wanted = q.get("repository")
      const chosen = repositories.filter((r) => wanted === null || r.toLowerCase() === wanted.toLowerCase())
      const all = await Promise.all(chosen.map((r) => hub(env, r).caches()))
      const toolchain = await hub(env, "@install").caches()
      const opt = (k: string, v: number | null) => (v === null ? {} : { [k]: v })
      return Response.json({
        bases: [...all.flatMap((c) => c.bases), ...toolchain.bases].map((b) => ({
          name: `${b.name}${b.size === "" ? "" : ` (${b.size})`}`, key: b.key.slice(0, 16), scope: b.scope, status: b.state, createdAt: b.created,
          ...opt("sizeBytes", b.bytes), ...opt("lastUsedAt", b.used), ...opt("buildMs", b.buildMs), ...opt("primeMs", b.primeMs),
          ...(b.note === null ? {} : { note: b.note }),
        })),
        disks: all.flatMap((c, i) => c.disks.map((d) => ({ repository: chosen[i], name: d.name, generation: d.gen, sizeBytes: d.bytes, savedAt: d.at, run: d.run }))),
        stats: all[0]?.stats ?? toolchain.stats,
      })
    }
    // Builds and warms the toolchain disk before the first job needs it.
    if (parts[0] === "warm" && request.method === "POST") {
      const sizes = ["standard-1", "standard-2", "standard-3", "standard-4"] as const
      if (q.get("retry") === "1") await hub(env, "@install").forgetFailed()
      const requested = q.getAll("size")
      const chosenSizes = requested.length === 0 ? sizes : sizes.filter((s) => requested.includes(s))
      const ready = await Promise.all(chosenSizes.map(async (s) => [s, (await hub(env, "@install").toolchain(s)) !== null] as const))
      return Response.json(Object.fromEntries(ready))
    }
    // Names, versions and dates. A value goes in sealed and comes out only to a job.
    if (parts[0] === "secrets") {
      const put = request.method === "PUT" && parts.length === 1 ? await body(PutSecretBody) : undefined
      const wanted = (put?.repository ?? q.get("repository") ?? "").toLowerCase()
      const environment = put?.environment ?? q.get("environment") ?? ""
      const known = repositories.find((r) => r.toLowerCase() === wanted)
      if (known === undefined) return fail(404, "NotFound", "repository not configured")
      const vault = env.VAULT.getByName(wanted, { locationHint: config().locationHint })
      if (parts[1] === "key" && request.method === "GET") {
        const key = await vault.publicKey()
        return key.ok ? Response.json({ publicKey: key.value }) : fail(500, "Internal", key.reason)
      }
      if (parts[1] === "audit" && request.method === "GET") return Response.json({ entries: await vault.audit(Number(q.get("limit") ?? "100") || 100) })
      if (environment === "") return fail(400, "BadRequest", "environment is required")
      if (put !== undefined) {
        const saved = await vault.set(wanted, environment, put.name, put.sealed, actorOf(request))
        if (!saved.ok) return fail(400, "BadRequest", saved.reason)
        await audit(env, request, { action: "secret_set", repository: known, target: `${environment}:${put.name}` })
        return Response.json({})
      }
      if (parts.length === 1 && request.method === "DELETE") {
        const secretName = q.get("name") ?? ""
        const removed = await vault.remove(wanted, environment, secretName, actorOf(request))
        if (!removed.ok) return fail(400, "BadRequest", removed.reason)
        await audit(env, request, { action: "secret_delete", repository: known, target: `${environment}:${secretName}` })
        return Response.json({})
      }
      const listed = request.method === "GET" ? await vault.list(wanted, environment) : undefined
      if (listed !== undefined && !listed.ok) return fail(400, "BadRequest", listed.reason)
      if (listed !== undefined && parts.length === 1) return Response.json({ secrets: listed.value.map((s) => ({ name: s.name, version: s.versions.at(-1) ?? 1, updatedAt: new Date(s.updatedAt).toISOString() })) })
      if (listed !== undefined && parts[1] === "diff") {
        const theirs = await hub(env, known).environmentSecretNames(environment, known).catch((e: unknown) => message(e))
        if (typeof theirs === "string") return fail(403, "Forbidden", `GitHub did not list the secrets of ${environment}: ${theirs}`)
        const at = new Map(listed.value.map((s) => [s.name, s.updatedAt]))
        return Response.json({
          missing: theirs.filter((t) => !at.has(t.name)).map((t) => t.name),
          newer: theirs.filter((t) => Date.parse(t.updatedAt) > (at.get(t.name) ?? Infinity)).map((t) => t.name),
        })
      }
      return fail(404, "NotFound", "no such route")
    }
    return fail(404, "NotFound", "no such route")
  } catch (e) {
    console.error("api", message(e))
    return fail(500, "Internal", "internal error")
  }
}
