import { describe, expect, it } from "vitest"
import type { DeliveryEvent } from "@cf-ci/github"
import type { Plan } from "@cf-ci/plan"
import { conclusionFires, hasManualTrigger, mergeGroupPipelines, pipelineSubscriptions, scheduleEntries, triggered, webhookNames } from "../src/triggers.ts"

// Silent failures this guards: a dispatch starting a pipeline with no Manual
// trigger; a webhook firing a pipeline that listens for another name; a
// schedule armed from the wrong pipeline; a subscriber firing on a conclusion
// it did not list, or looping forever.

const pipeline = (name: string, on: Array<{ _tag: string; [k: string]: unknown }>) => ({ name, on })
const plan = (pipelines: Array<ReturnType<typeof pipeline>>): Plan => ({
  version: 1,
  bundle: "b",
  pipelines: pipelines as Plan["pipelines"],
})

describe("trigger matching", () => {
  it("finds manual, webhook and schedule triggers on the right pipeline", () => {
    const p = pipeline("deploy", [{ _tag: "Manual" }, { _tag: "Webhook", name: "erp" }])
    const q = pipeline("check", [{ _tag: "Push", branches: [], tags: [], paths: [] }])
    expect(hasManualTrigger(p as never)).toBe(true)
    expect(hasManualTrigger(q as never)).toBe(false)
    expect(webhookNames(p as never)).toEqual(["erp"])
    expect(webhookNames(q as never)).toEqual([])
    const s = plan([pipeline("nightly", [{ _tag: "Schedule", cron: "0 3 * * *", timeZone: "UTC" }]), q])
    expect(scheduleEntries(s)).toEqual([{ pipeline: "nightly", cron: "0 3 * * *", timeZone: "UTC" }])
  })

  it("subscribes by upstream name, keeping each subscriber's conclusions", () => {
    const s = plan([
      pipeline("promote", [{ _tag: "Pipeline", name: "check", conclusions: ["success"] }]),
      pipeline("notify", [{ _tag: "Pipeline", name: "check", conclusions: ["failure"] }]),
      pipeline("other", [{ _tag: "Pipeline", name: "build", conclusions: [] }]),
    ])
    expect(pipelineSubscriptions(s, "check")).toEqual([
      { pipeline: "promote", conclusions: ["success"] },
      { pipeline: "notify", conclusions: ["failure"] },
    ])
    expect(pipelineSubscriptions(s, "missing")).toEqual([])
  })

  it("fires an empty conclusions list on success only, never on failure", () => {
    expect(conclusionFires([], "success")).toBe(true)
    expect(conclusionFires([], "failure")).toBe(false)
    expect(conclusionFires([], "cancelled")).toBe(false)
    expect(conclusionFires(["failure"], "failure")).toBe(true)
    expect(conclusionFires(["failure"], "success")).toBe(false)
  })

  it("matches MergeGroup triggers against normalized baseRef and ignores destroyed", () => {
    const s = plan([
      pipeline("mq-main", [{ _tag: "MergeGroup", branches: ["main", "release/*"] }]),
      pipeline("mq-all", [{ _tag: "MergeGroup", branches: [] }]),
      pipeline("push-only", [{ _tag: "Push", branches: ["main"], tags: [], paths: [] }]),
    ])
    expect(mergeGroupPipelines(s, "refs/heads/main").map((p) => p.name)).toEqual(["mq-main", "mq-all"])
    expect(mergeGroupPipelines(s, "release/v1").map((p) => p.name)).toEqual(["mq-main", "mq-all"])
    expect(mergeGroupPipelines(s, "feature/x").map((p) => p.name)).toEqual(["mq-all"])

    const event: DeliveryEvent = {
      _tag: "Event",
      deliveryId: "d1",
      kind: "merge_group",
      action: "checks_requested",
      repository: { id: 1, fullName: "o/r" },
      installationId: 1,
      headSha: "abc",
      baseSha: "def",
      ref: "refs/heads/gh-readonly-queue/main/pr-1-def",
      deleted: false,
      actor: { login: "alice", id: 1 },
      pullRequest: undefined,
      fork: false,
      deployment: undefined,
      requestedAction: undefined,
      mergeGroup: { headSha: "abc", headRef: "refs/heads/gh-readonly-queue/main/pr-1-def", baseSha: "def", baseRef: "refs/heads/main" },
    }
    const noDiff = { truncated: true, paths: [] }
    expect(triggered(s.pipelines[0]!, event, noDiff)).toBe(true)
    expect(triggered(s.pipelines[1]!, event, noDiff)).toBe(true)
    expect(triggered(s.pipelines[2]!, event, noDiff)).toBe(false)
    expect(triggered(s.pipelines[0]!, { ...event, action: "destroyed", deleted: true }, noDiff)).toBe(false)
  })
})
