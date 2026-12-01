import type { Schema } from "effect"
import { ApproveBody, CancelBody, RerunBody, ResolveBody } from "@cf-ci/api"
import type { InstanceKey } from "@cf-ci/plan"
import * as S from "effect/Schema"
import { config, type Env } from "./config.ts"
import { message, sameText } from "./util.ts"

type Json = Schema.Json
const fail = (status: number, tag: string, text: string): Response => Response.json({ error: { tag, message: text } }, { status })
const hub = (env: Env, repository: string) => env.HUB.getByName(repository.toLowerCase(), { locationHint: config().locationHint })
const run = (env: Env, id: string) => env.RUN.getByName(id, { locationHint: config().locationHint })
const RUN_ID = /^[0-9a-f]{20}$/
const ATTEMPT_ID = /^[0-9a-f]{20}\./

interface Step { id: string; name: string; status: "running" | "success" | "failure" | "cancelled" | "skipped"; startedAt?: number; finishedAt?: number; exitCode?: number; message?: string }

const steps = (rows: ReadonlyArray<{ readonly event: Json }>, jobDone: boolean): ReadonlyArray<Step> => {
  const out = new Map<string, Step>()
  for (const { event } of rows) {
    const e = event as { _tag: string; step?: string; at?: number; outcome?: { status?: string; exitCode?: number; message?: string } }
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
    if (parts[0] === "runs" && parts[1] !== undefined && RUN_ID.test(parts[1])) {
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
        switch (parts[2]) {
          case "cancel": {
            const b = await body(CancelBody)
            if (b === undefined) return fail(400, "BadRequest", "body")
            await stub.cancel("operator", b.job === undefined ? undefined : ({ job: b.job, key: b.key ?? "" } as InstanceKey))
            return Response.json({})
          }
          case "rerun": {
            const b = await body(RerunBody)
            if (b === undefined) return fail(400, "BadRequest", "body")
            const next = await hub(env, (await stub.view()).run.repository).rerun(id, b.only, "operator")
            return next === null ? fail(404, "NotFound", "no such run") : Response.json({ id: next })
          }
          case "approve": {
            const b = await body(ApproveBody)
            if (b === undefined) return fail(400, "BadRequest", "body")
            await stub.approve("operator", { job: b.job, key: b.key } as InstanceKey)
            return Response.json({})
          }
          case "resolve": {
            const b = await body(ResolveBody)
            if (b === undefined) return fail(400, "BadRequest", "body")
            await stub.resolve("operator", { job: b.job, key: b.key } as InstanceKey, b.as)
            return Response.json({})
          }
        }
      }
    }
    if (parts[0] === "attempts" && parts[1] !== undefined && ATTEMPT_ID.test(parts[1]) && parts[2] === "events" && request.method === "GET") {
      const from = Math.max(0, Number(q.get("from") ?? "0") || 0)
      const wait = Math.max(0, Math.min(25, Number(q.get("wait") ?? "0") || 0))
      const page = await env.ATTEMPT.getByName(parts[1], { locationHint: config().locationHint }).events(from, wait * 1000)
      // Every stored event has an entry, so a reader can see that `seq` has no holes.
      const events = page.events.map(({ seq, at, event }) => {
        const e = event as { _tag: string; step?: string; fd?: string; data?: string; message?: string; level?: string; outcome?: { status?: string } }
        const step = e.step ?? ""
        if (e._tag === "Log") return { seq, step, fd: e.fd === "stderr" ? "stderr" : "stdout", text: e.data ?? "", at }
        const note = e._tag === "Annotation" ? `${e.level ?? ""}: ${e.message ?? ""}\n` : e._tag === "StepStarted" ? `> ${step}\n` : e._tag === "StepEnded" ? `< ${step}: ${e.outcome?.status ?? ""}\n` : ""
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
        stats: all[0]?.stats ?? toolchain.stats,
      })
    }
    // Builds and warms the toolchain disk before the first job needs it.
    if (parts[0] === "warm" && request.method === "POST") {
      const sizes = ["standard-1", "standard-2", "standard-3", "standard-4"] as const
      if (q.get("retry") === "1") await hub(env, "@install").forgetFailed()
      const ready = await Promise.all(sizes.filter((s) => q.getAll("size").includes(s)).map(async (s) => [s, (await hub(env, "@install").toolchain(s)) !== null] as const))
      return Response.json(Object.fromEntries(ready))
    }
    return fail(404, "NotFound", "no such route")
  } catch (e) {
    console.error("api", message(e))
    return fail(500, "Internal", "internal error")
  }
}
