import type { PlanPipeline } from "@cf-ci/plan"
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
    return false
  })
