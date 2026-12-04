/**
 * Job.compute runs pipeline code with no machine. The defects these tests name:
 * - the load options grant something: a binding, an environment, or outbound network;
 * - a thrown or a timed-out compute is recorded as anything but a failure;
 * - the value it returns does not reach the dependent job's expression;
 * - two launches of one attempt run the program twice.
 */
import * as Option from "effect/Option"
import type * as Schema from "effect/Schema"
import type { AttemptId, ExprNode, Grant, JobReport, NodeId, Plan, PlanDigest, PlanJob, RunId } from "@cf-ci/plan"
import { evaluate } from "@cf-ci/plan"
import { initial, step, toEvaluateEnv, verdictOf, type ExtendedRunState, type StepCtx } from "@cf-ci/run"
import { describe, expect, it } from "vitest"
import { COMPUTE_CPU_MILLIS, loadOptions, runCompute, type ComputeDeps, type ComputeLoader, type ComputeStep } from "../src/compute.ts"

const nid = (id: string): NodeId => id as NodeId
const lit = (value: Schema.Json): ExprNode => ({ _tag: "Literal", value })

const program = (id: string, input: Record<string, ExprNode> = {}): Extract<PlanJob["steps"][number], { _tag: "Program" }> => ({
  _tag: "Program", id: nid(id), input, success: {}, when: lit(true),
})

const makeJob = (o: { readonly id: string; readonly needs?: ReadonlyArray<string>; readonly host?: PlanJob["host"]; readonly cache?: PlanJob["cache"]; readonly steps: PlanJob["steps"] }): PlanJob => ({
  id: nid(o.id),
  effect: { _tag: "Restartable", infrastructureRetries: 2, failureRetries: 0, retryTags: [], backoffMillis: 0 },
  needs: (o.needs ?? []).map(nid),
  when: lit(true),
  host: o.host ?? "sandbox",
  nestedContainers: false,
  pool: "default",
  image: { _tag: "Host" },
  machine: { cpu: 0.5, memoryMiB: 256, diskMiB: 0 },
  checkout: { _tag: "None" },
  services: [],
  remoteCache: [],
  caches: [],
  disks: [],
  junit: [],
  cache: o.cache ?? "read-write",
  secrets: [],
  env: {},
  network: { _tag: "None" },
  github: {},
  privileged: false,
  continueOnError: false,
  timeoutMillis: 60_000,
  steps: o.steps,
  source: { file: "ci/index.ts", line: 1 },
})

const files: StepCtx["files"] = { hash: () => "", changed: () => true, list: () => [] }
const ctx: StepCtx = { files, evaluate }

const grant = (): Grant => ({
  environments: [], secrets: [], secretFallback: "reject", network: { _tag: "None" }, cacheRead: [],
  cacheWrite: Option.none(), github: {}, privileged: false, start: "automatic", maxMillis: 600_000,
})

const planOf = (jobs: ReadonlyArray<PlanJob>): Plan => ({
  version: 1,
  bundle: "bundle-1" as Plan["bundle"],
  pipelines: [{ name: "ci", on: [{ _tag: "Manual" }], inputs: {}, checks: "pipeline", whenNothingRuns: "fail", jobs: [...jobs] }],
})

const attempt = (id = "run1.ci/pick..1"): string => id

const boot = (plan: Plan): ExtendedRunState =>
  step(
    plan,
    initial({ run: "run1" as RunId, pipeline: "ci", event: {}, inputs: {} }),
    { _tag: "Planned", digest: "plan-1" as PlanDigest, grants: Object.fromEntries(plan.pipelines[0]!.jobs.map((j) => [j.id, grant()])) },
    0,
    ctx,
  ).state

const loader = (answer: () => Promise<Response>): { readonly loader: ComputeLoader; readonly sends: () => number } => {
  let sends = 0
  return {
    sends: () => sends,
    loader: {
      get: (_name, getCode) => {
        getCode()
        return {
          getEntrypoint: () => ({
            fetch: async () => {
              sends++
              return answer()
            },
          }),
        }
      },
    },
  }
}

const reply = (body: Record<string, unknown>): Promise<Response> =>
  Promise.resolve(Response.json({ bootedAt: Date.now() - 5, ranMillis: 5, ...body }))

const computeJob = makeJob({ id: "ci/pick", host: "isolate", cache: "none", steps: [program("ci/pick/main")] })

const deps = (o: Partial<ComputeDeps> = {}): ComputeDeps => ({
  loader: loader(() => reply({ ok: true, value: null })).loader,
  bundle: new TextEncoder().encode("export {}"),
  attempt: attempt(),
  attemptNumber: 1,
  repository: "a/b",
  sha: "s",
  job: computeJob,
  step: computeJob.steps[0] as ComputeStep,
  planDigest: "plan-1",
  bundleDigest: "bundle-1",
  evaluate: (node) => evaluate(node, { event: {}, inputs: {}, outputs: () => undefined, statuses: () => undefined, files, timings: () => ({}) }),
  claim: async () => true,
  report: async () => {},
  ...o,
})

describe("the compute sandbox", () => {
  it("has no bindings, no environment and no outbound network", () => {
    const options = loadOptions(deps(), {})
    expect(options.globalOutbound).toBeNull()
    expect(options.env).toEqual({})
    expect(options.limits).toEqual({ cpuMs: COMPUTE_CPU_MILLIS })
    expect(Object.keys(options.modules).sort()).toEqual(["bundle.js", "compute.js"])
    expect(options.modules["compute.js"]).toContain("cfCiHost.compute")
  })
})

describe("a compute job's report", () => {
  it("fails on a thrown program, never passes, and carries no outputs", async () => {
    const pick = makeJob({ id: "ci/pick", host: "isolate", cache: "none", steps: [program("ci/pick/main")] })
    const plan = planOf([pick])
    let state = boot(plan)
    const reports: Array<JobReport> = []
    const fake = loader(() => reply({ ok: false, tag: "Boom", message: "boom" }))
    await runCompute(deps({
      loader: fake.loader,
      job: pick,
      claim: async (leaseUntil) => {
        state = step(plan, state, { _tag: "Claimed", attempt: attempt() as AttemptId, leaseUntil }, 1, ctx).state
        return true
      },
      report: async (report) => {
        reports.push(report)
        state = step(plan, state, { _tag: "Reported", attempt: attempt() as AttemptId, report }, 2, ctx).state
      },
    }))
    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatchObject({ status: "failure", outputs: {}, failure: { tag: "Boom", message: "boom" } })
    expect(verdictOf(plan, state)).toBe("failure")
  })

  it("fails, never passes, when the program does not finish before the timeout", async () => {
    const plan = planOf([computeJob])
    let state = boot(plan)
    const reports: Array<JobReport> = []
    await runCompute(deps({
      loader: loader(() => new Promise<Response>(() => undefined)).loader,
      timeoutMillis: 10,
      claim: async (leaseUntil) => {
        state = step(plan, state, { _tag: "Claimed", attempt: attempt() as AttemptId, leaseUntil }, 1, ctx).state
        return true
      },
      report: async (report) => {
        reports.push(report)
        state = step(plan, state, { _tag: "Reported", attempt: attempt() as AttemptId, report }, 2, ctx).state
      },
    }))
    expect(reports).toHaveLength(1)
    expect(reports[0]?.status).toBe("timed-out")
    expect(reports[0]?.failure?.tag).toBe("Timeout")
    expect(verdictOf(plan, state)).toBe("failure")
  })

  it("hands its value to the dependent job's input", async () => {
    const pick = makeJob({ id: "ci/pick", host: "isolate", cache: "none", steps: [program("ci/pick/main")] })
    const ship = makeJob({ id: "ci/ship", needs: ["ci/pick"], steps: [program("ci/ship/main", { targets: { _tag: "Output", step: "ci/pick/main" } })] })
    const plan = planOf([pick, ship])
    let state = boot(plan)
    await runCompute(deps({
      loader: loader(() => reply({ ok: true, value: { targets: ["app"] } })).loader,
      job: pick,
      claim: async (leaseUntil) => {
        state = step(plan, state, { _tag: "Claimed", attempt: attempt() as AttemptId, leaseUntil }, 1, ctx).state
        return true
      },
      report: async (report) => {
        state = step(plan, state, { _tag: "Reported", attempt: attempt() as AttemptId, report }, 2, ctx).state
      },
    }))
    expect(state.instances.find((e) => e.key.job === "ci/ship")?.state._tag).toBe("Attempting")
    const env = toEvaluateEnv(plan, state, undefined, files, ship)
    expect(evaluate({ _tag: "Output", step: "ci/pick/main" }, env)).toEqual({ _tag: "Value", value: { targets: ["app"] } })
  })

  it("runs once when the same launch arrives twice", async () => {
    const fake = loader(() => reply({ ok: true, value: null }))
    const reports: Array<JobReport> = []
    const twice = deps({ loader: fake.loader, attempt: attempt("run1.ci/pick..dup"), report: async (report) => {
      reports.push(report)
    } })
    await Promise.all([runCompute(twice), runCompute(twice)])
    expect(fake.sends()).toBe(1)
    expect(reports).toHaveLength(1)
  })
})
