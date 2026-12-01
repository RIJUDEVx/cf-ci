import { describe, expect, it } from "vitest"
import * as Schema from "effect/Schema"
import { EventsPage, JobView, RunDetail, RunSummary, CacheReport } from "../src/index.ts"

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
})
