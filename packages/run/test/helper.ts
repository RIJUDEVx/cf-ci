import * as Option from "effect/Option"
import type * as Schema from "effect/Schema"
import type {
  ExprNode,
  Grant,
  InstanceKey,
  JobReport,
  Plan,
  PlanJob,
} from "@cf-ci/plan"
import type { NodeId, PlanDigest, RunId } from "@cf-ci/plan"
import { LaunchError, evaluate as planEvaluate } from "@cf-ci/plan"
import { initial, step } from "../src/index.ts"
import type { ExtendedRunState, RunInput, StepCtx } from "../src/index.ts"

export const nid = (s: string): NodeId => s as NodeId
export const rid = (s: string): RunId => s as RunId
export const digest = (s: string): PlanDigest => s as PlanDigest

export const lit = (value: Schema.Json): ExprNode => ({ _tag: "Literal", value })

export const testFiles = (overrides?: {
  readonly hash?: (globs: ReadonlyArray<string>) => string
  readonly changed?: (globs: ReadonlyArray<string>, except: ReadonlyArray<string>) => boolean
  readonly list?: (globs: ReadonlyArray<string>) => ReadonlyArray<string>
}): StepCtx["files"] => ({
  hash: overrides?.hash ?? ((globs) => `hash:${globs.join(",")}`),
  changed: overrides?.changed ?? (() => true),
  list: overrides?.list ?? (() => []),
})

/** The test context wires the REAL evaluator from `@cf-ci/plan`: the reducer
 *  builds its environment from run state on every call, so no interpreter or
 *  mock of expression semantics lives here. */
export const makeCtx = (plan?: Plan, files?: StepCtx["files"]): StepCtx => ({
  files: files ?? testFiles(),
  evaluate: planEvaluate,
})

type JobOpts = {
  readonly effect?: PlanJob["effect"]
  readonly needs?: ReadonlyArray<string>
  readonly when?: ExprNode
  readonly matrix?: PlanJob["matrix"]
  readonly reuse?: PlanJob["reuse"]
  readonly continueOnError?: boolean
  readonly timeoutMillis?: number
  readonly steps?: PlanJob["steps"]
}

export const autoGrant = (overrides?: Partial<Grant>): Grant => ({
  environments: [],
  secrets: [],
  secretFallback: "reject",
  network: { _tag: "None" },
  cacheRead: [],
  cacheWrite: Option.none(),
  github: {},
  privileged: false,
  start: "automatic",
  maxMillis: 600_000,
  ...overrides,
})

export const makeJob = (id: string, opts?: JobOpts): PlanJob => ({
  id: nid(id),
  effect: opts?.effect ?? {
    _tag: "Restartable",
    infrastructureRetries: 2,
    failureRetries: 0,
    retryTags: [],
    backoffMillis: 1_000,
  },
  needs: (opts?.needs ?? []).map(nid),
  when: opts?.when ?? lit(true),
  ...(opts?.matrix !== undefined ? { matrix: opts.matrix } : {}),
  host: "sandbox",
  nestedContainers: false,
  pool: "default",
  image: { _tag: "Host" },
  machine: { cpu: 2, memoryMiB: 4096, diskMiB: 10240 },
  checkout: { _tag: "None" },
  services: [],
  remoteCache: [],
  caches: [],
  disks: [],
  junit: [],
  cache: "read-write",
  secrets: [],
  env: {},
  network: { _tag: "None" },
  github: {},
  privileged: false,
  continueOnError: opts?.continueOnError ?? false,
  timeoutMillis: opts?.timeoutMillis ?? 600_000,
  steps: opts?.steps ?? [],
  source: { file: "ci/test.ts", line: 1 },
  ...(opts?.reuse !== undefined ? { reuse: opts.reuse } : {}),
})

export const onceEffect = (opts?: {
  readonly lock?: ExprNode
  readonly environment?: string
}): PlanJob["effect"] => ({
  _tag: "Once",
  lock: opts?.lock ?? lit("deploy-lock"),
  ...(opts?.environment !== undefined ? { environment: opts.environment } : {}),
  requires: [],
})

export const progStep = (id: string): PlanJob["steps"][number] => ({
  _tag: "Program",
  id: nid(id),
  input: {},
  success: {},
  when: lit(true),
})

export const makePlan = (
  jobs: ReadonlyArray<PlanJob>,
  opts?: { readonly name?: string; readonly whenNothingRuns?: "fail" | "pass" },
): Plan => ({
  version: 1,
  bundle: "test-bundle" as Plan["bundle"],
  pipelines: [
    {
      name: opts?.name ?? "ci",
      on: [{ _tag: "Manual" }],
      inputs: {},
      checks: "pipeline",
      whenNothingRuns: opts?.whenNothingRuns ?? "fail",
      jobs: [...jobs],
    },
  ],
})

export const grantsFor = (
  jobs: ReadonlyArray<PlanJob>,
  override?: (job: PlanJob) => Grant,
): Record<string, Grant> =>
  Object.fromEntries(jobs.map((j) => [j.id as string, override?.(j) ?? autoGrant()]))

/** Boot a run through `initial` + `Planned`, returning post-scheduling state. */
export const boot = (
  jobs: ReadonlyArray<PlanJob>,
  opts?: {
    readonly run?: string
    readonly plan?: Plan
    readonly grants?: Record<string, Grant>
    readonly now?: number
    readonly event?: Record<string, Schema.Json>
    readonly inputs?: Record<string, Schema.Json>
  },
): {
  readonly plan: Plan
  readonly ctx: StepCtx
  readonly state: ExtendedRunState
  readonly commands: ReadonlyArray<unknown>
} => {
  const plan = opts?.plan ?? makePlan(jobs)
  const ctx = makeCtx(plan)
  const now = opts?.now ?? 0
  const s0 = initial({
    run: rid(opts?.run ?? "run1"),
    pipeline: "ci",
    event: opts?.event ?? {},
    inputs: opts?.inputs ?? {},
  })
  const { state, commands } = step(
    plan,
    s0,
    { _tag: "Planned", digest: digest("plan-digest-1"), grants: opts?.grants ?? grantsFor(jobs) },
    now,
    ctx,
  )
  return { plan, ctx, state, commands: commands as ReadonlyArray<unknown> }
}

export const apply = (
  plan: Plan,
  state: ExtendedRunState,
  event: RunInput,
  now: number,
  ctx: StepCtx,
): { readonly state: ExtendedRunState; readonly commands: ReadonlyArray<unknown> } =>
  step(plan, state, event, now, ctx) as {
    readonly state: ExtendedRunState
    readonly commands: ReadonlyArray<unknown>
  }

export const launchAttempts = (commands: ReadonlyArray<unknown>): Array<string> =>
  commands
    .filter((c) => (c as { readonly _tag: string })._tag === "Launch")
    .map((c) => (c as { readonly attempt: string }).attempt)

export const destroys = (commands: ReadonlyArray<unknown>): Array<string> =>
  commands
    .filter((c) => (c as { readonly _tag: string })._tag === "Destroy")
    .map((c) => (c as { readonly attempt: string }).attempt)

export const tags = (commands: ReadonlyArray<unknown>): Array<string> =>
  commands.map((c) => (c as { readonly _tag: string })._tag)

export const instanceState = (
  state: ExtendedRunState,
  job: string,
  key = "",
): ExtendedRunState["instances"][number]["state"] | undefined =>
  state.instances.find((e) => e.key.job === job && e.key.key === key)?.state

export const launchError = (kind: "full" | "capacity" | "rate-limited" | "rejected" | "ambiguous" | "snapshot-gone"): LaunchError =>
  new LaunchError({ kind, message: kind })

export const report = (
  status: JobReport["status"],
  outputs?: Record<string, Schema.Json>,
  failureTag?: string,
): JobReport => ({
  status,
  outputs: outputs ?? {},
  ...(failureTag !== undefined
    ? { failure: { step: nid("p"), tag: failureTag, message: failureTag } }
    : {}),
})

export const keyOf = (job: string, key = ""): InstanceKey => ({ job: nid(job), key })
