import { describe, expect, it } from "vitest"
import * as Schema from "effect/Schema"
import { AuditPage, CacheReport, DispatchBody, DispatchStatus, EventsPage, HookSecretReply, JobTimeline, JobView, RunDetail, RunSummary, SchedulesPage, ShellBody, ShellReply, SizeAdvice, StatsReport } from "../src/index.ts"

// Silent failures this guards: a field the server adds as `null` decoding as a value the console then shows as "0 ms";
// a status the console does not know being accepted and drawn as "running"; the CLI exiting 0 on a body it could not read.

const run = {
  id: "r1", repository: "acme/shop", pipeline: "check", event: "pull_request", sha: "a".repeat(40),
  ref: "refs/pull/9/merge", title: "Fix <img src=x onerror=alert(1)>", actor: "octocat", status: "running", createdAt: 1_700_000_000_000,
}

const job = {
  job: "check/test", name: "test", key: "pkg-a", status: "success", needs: ["check/install"], attempt: "r1.check/test.pkg-a.1",
  attemptNumber: 1, overheadMs: 4200, steps: [{ id: "s1", name: "pnpm test", status: "success", exitCode: 0 }],
  source: { file: "ci/check.ts", line: 12 },
}

const roundTrip = <A, I>(schema: Schema.Codec<A, I>, value: unknown) => {
  const decoded = Schema.decodeUnknownSync(schema)(value)
  const encoded = Schema.encodeSync(schema)(decoded)
  return { decoded, encoded }
}

describe("wire schemas", () => {
  it("round-trips a run summary and keeps optional keys absent rather than null", () => {
    const { decoded, encoded } = roundTrip(RunSummary, run)
    expect(encoded).toEqual(run)
    expect("startedAt" in decoded).toBe(false)
    expect("finishedAt" in decoded).toBe(false)
  })

  it("round-trips a job with steps, reuse and overhead, and rejects null for an optional", () => {
    const { encoded } = roundTrip(JobView, { ...job, reusedFrom: "r0", reason: "same tree" })
    expect(encoded).toMatchObject({ reusedFrom: "r0", overheadMs: 4200 })
    expect(() => Schema.decodeUnknownSync(JobView)({ ...job, overheadMs: null })).toThrow()
  })

  it("rejects a run status the console has no view for", () => {
    expect(() => Schema.decodeUnknownSync(RunSummary)({ ...run, status: "timed-out" })).toThrow()
    expect(() => Schema.decodeUnknownSync(RunSummary)({ ...run, status: "Success" })).toThrow()
  })

  it("rejects a job status the console has no view for", () => {
    expect(() => Schema.decodeUnknownSync(JobView)({ ...job, status: "pending" })).toThrow()
  })

  it("round-trips a run detail with problems", () => {
    const detail = { run, problems: [{ file: "ci/check.ts", line: 3, message: "unknown needs" }], jobs: [job] }
    expect(roundTrip(RunDetail, detail).encoded).toEqual(detail)
  })

  it("round-trips an events page and rejects a log fd it does not know", () => {
    const page = {
      events: [{ seq: 7, step: "s1", fd: "stderr", text: "boom", at: 1 }],
      next: 8,
      done: false,
    }
    expect(roundTrip(EventsPage, page).encoded).toEqual(page)
    expect(() => Schema.decodeUnknownSync(EventsPage)({ ...page, events: [{ ...page.events[0], fd: "tty" }] })).toThrow()
  })

  it("round-trips cache bases and stats, with a fractional median", () => {
    const report = {
      bases: [{ name: "node-modules", key: "k1", scope: "pnpm-lock", status: "ready", sizeBytes: 1024, createdAt: 1 }],
      stats: { jobs: 10, baseHits: 6, baseStale: 1, baseMisses: 3, reused: 2, medianOverheadMs: 1234.5 },
    }
    expect(roundTrip(CacheReport, report).encoded).toEqual(report)
  })

  it("a dispatch needs only a repository and pipeline; ref, inputs and key are optional", () => {
    const { encoded } = roundTrip(DispatchBody, { repository: "acme/shop", pipeline: "check" })
    expect(encoded).toEqual({ repository: "acme/shop", pipeline: "check" })
    const full = { repository: "acme/shop", pipeline: "check", ref: "main", inputs: { dryRun: true }, key: "k" }
    expect(roundTrip(DispatchBody, full).encoded).toEqual(full)
  })

  it("a dispatch status is pending, started with an id, or refused with a reason", () => {
    expect(roundTrip(DispatchStatus, { state: "pending" }).encoded).toEqual({ state: "pending" })
    expect(roundTrip(DispatchStatus, { state: "started", id: "abc" }).encoded).toEqual({ state: "started", id: "abc" })
    expect(roundTrip(DispatchStatus, { state: "refused", reason: "no Manual trigger" }).encoded).toEqual({
      state: "refused", reason: "no Manual trigger",
    })
    expect(() => Schema.decodeUnknownSync(DispatchStatus)({ state: "running" })).toThrow()
  })

  it("round-trips schedules and hook secrets", () => {
    const page = { schedules: [{ repository: "acme/shop", pipeline: "nightly", cron: "0 3 * * *", timeZone: "UTC", next: 1 }] }
    expect(roundTrip(SchedulesPage, page).encoded).toEqual(page)
    expect(roundTrip(HookSecretReply, { secret: "ab" }).encoded).toEqual({ secret: "ab" })
  })

  it("round-trips telemetry fields on RunSummary, JobView, StepView, SizeAdvice and JobTimeline", () => {
    const advice = { current: "standard-2", recommended: "standard-3", reason: "p95 CPU 91.2% exceeds 85%", p95CpuPct: 91.2, p95MemPct: 45.0 }
    const timeline = { deliveredAt: 10, queuedAt: 20, startedAt: 30, claimedAt: 35, bootMs: 400, finishedAt: 1030, publishedAt: 1050 }
    expect(roundTrip(SizeAdvice, advice).encoded).toEqual(advice)
    expect(roundTrip(JobTimeline, timeline).encoded).toEqual(timeline)
    const richRun = { ...run, deliveredAt: 10, publishedAt: 1050, costUsd: 0.0123 }
    expect(roundTrip(RunSummary, richRun).encoded).toEqual(richRun)
    const richJob = {
      ...job,
      queuedAt: 20,
      cpuMs: 800,
      userMs: 600,
      systemMs: 200,
      peakMemoryBytes: 128 * 1024 * 1024,
      costUsd: 0.0123,
      sizeAdvice: advice,
      timeline,
      heldUntil: 2000,
      previewPort: 3000,
      steps: [{ id: "s1", name: "pnpm test", status: "success", exitCode: 0, cpuMs: 500, userMs: 400, systemMs: 100, peakMemoryBytes: 64 * 1024 * 1024 }],
    }
    expect(roundTrip(JobView, richJob).encoded).toEqual(richJob)
  })

  it("round-trips audit, stats and shell wire schemas", () => {
    const auditPage = {
      entries: [{ id: "a1", at: 1_700_000_000_000, action: "shell", actor: "op", repository: "acme/shop", target: "att-1", detail: "ls -la", ip: "127.0.0.1" }],
    }
    expect(roundTrip(AuditPage, auditPage).encoded).toEqual(auditPage)
    const stats = {
      waits: { count: 4, p50Ms: 120, p95Ms: 980, maxMs: 1500, countsByReason: { cap: 2, lock: 2 } },
      advice: { "check/test": { current: "standard-2", recommended: "standard-1", reason: "under 65%", p95CpuPct: 12, p95MemPct: 18 } },
      cost: { totalUsd: 0.5, byJob: { "check/test": 0.5 } },
    }
    expect(roundTrip(StatsReport, stats).encoded).toEqual(stats)
    expect(roundTrip(ShellBody, { command: "pwd", timeoutMs: 5000 }).encoded).toEqual({ command: "pwd", timeoutMs: 5000 })
    expect(roundTrip(ShellReply, { exitCode: 0, stdout: "/work\n", stderr: "" }).encoded).toEqual({ exitCode: 0, stdout: "/work\n", stderr: "" })
  })
})
