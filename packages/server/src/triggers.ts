import type { Plan, PlanPipeline } from "@cf-ci/plan"
import { compileGlobs, type ChangedListing, type DeliveryEvent } from "@cf-ci/github"

const DEFAULT_TYPES = ["opened", "synchronize", "reopened", "ready_for_review"]
const any = (globs: ReadonlyArray<string>, value: string): boolean => globs.length === 0 || compileGlobs(globs).some((g) => g.matches(value))
const paths = (globs: ReadonlyArray<string>, changed: ChangedListing): boolean => {
  if (globs.length === 0 || changed.truncated) return true
  const compiled = compileGlobs(globs)
  return changed.paths.some((p) => compiled.some((g) => g.matches(p)))
}

export const triggered = (pipeline: typeof PlanPipeline.Type, event: DeliveryEvent, changed: ChangedListing): boolean =>
  pipeline.on.some((t) => {
    if (t._tag === "PullRequest" && event.kind === "pull_request" && event.pullRequest !== undefined) {
      const types = t.types.length === 0 ? DEFAULT_TYPES : t.types
      return types.includes(event.action ?? "") && (t.drafts !== false || !event.pullRequest.draft) && any(t.branches, event.pullRequest.baseRef.replace(/^refs\/heads\//, "")) && paths(t.paths, changed)
    }
    if (t._tag === "Push" && event.kind === "push") {
      const branch = /^refs\/heads\/(.+)$/.exec(event.ref ?? "")?.[1]
      const tag = /^refs\/tags\/(.+)$/.exec(event.ref ?? "")?.[1]
      if (branch !== undefined) return (t.branches.length > 0 || t.tags.length === 0) && any(t.branches, branch) && paths(t.paths, changed)
      return tag !== undefined && t.tags.length > 0 && any(t.tags, tag)
    }
    if (t._tag === "MergeGroup" && event.kind === "merge_group" && event.mergeGroup !== undefined && !event.deleted) {
      const baseBranch = event.mergeGroup.baseRef.replace(/^refs\/heads\//, "")
      return any(t.branches, baseBranch)
    }
    return false
  })

/** Pipelines that listen for `merge_group` events targeting `baseBranch`. */
export const mergeGroupPipelines = (plan: Plan, baseBranch: string): ReadonlyArray<typeof PlanPipeline.Type> => {
  const branch = baseBranch.replace(/^refs\/heads\//, "")
  return plan.pipelines.filter((p) => p.on.some((t) => t._tag === "MergeGroup" && any(t.branches, branch)))
}

/** A pipeline listens for operator dispatches when it carries a Manual trigger. */
export const hasManualTrigger = (pipeline: typeof PlanPipeline.Type): boolean =>
  pipeline.on.some((t) => t._tag === "Manual")

/** Names this pipeline listens for on the external webhook route. */
export const webhookNames = (pipeline: typeof PlanPipeline.Type): ReadonlyArray<string> =>
  pipeline.on.flatMap((t) => (t._tag === "Webhook" ? [t.name] : []))

export interface ScheduleEntry {
  readonly pipeline: string
  readonly cron: string
  readonly timeZone: string
}

/** Every schedule in a plan, with the pipeline that owns it. */
export const scheduleEntries = (plan: Plan): ReadonlyArray<ScheduleEntry> =>
  plan.pipelines.flatMap((p) => p.on.flatMap((t) => (t._tag === "Schedule" ? [{ pipeline: p.name, cron: t.cron, timeZone: t.timeZone }] : [])))

export interface PipelineSubscription {
  readonly pipeline: string
  readonly conclusions: ReadonlyArray<string>
}

/** Pipelines that subscribe to `name` finishing, with the conclusions they listed. */
export const pipelineSubscriptions = (plan: Plan, name: string): ReadonlyArray<PipelineSubscription> =>
  plan.pipelines.flatMap((p) =>
    p.on.flatMap((t) => (t._tag === "Pipeline" && t.name === name ? [{ pipeline: p.name, conclusions: [...t.conclusions] }] : [])),
  )

/**
 * Whether a finished run's conclusion fires a subscriber. An empty conclusions
 * list fires on success only: chaining passes work forward, and a failure must
 * not cascade unless the subscriber asked for it.
 */
export const conclusionFires = (conclusions: ReadonlyArray<string>, conclusion: string): boolean =>
  conclusions.length === 0 ? conclusion === "success" : conclusions.includes(conclusion)
