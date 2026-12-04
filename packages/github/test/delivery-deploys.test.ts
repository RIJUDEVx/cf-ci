import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import { decodeDelivery, deploymentTarget, type DeliveryEvent } from "../src/delivery.ts"

const encoder = new TextEncoder()
const BASE_REPO = { id: 100, full_name: "acme/app" }
const SENDER = { login: "octocat", id: 7 }

const deliver = (event: string, payload: unknown) =>
  Effect.runPromise(decodeDelivery(
    new Headers({ "x-github-delivery": "del-1", "x-github-event": event }),
    encoder.encode(JSON.stringify(payload)),
  ))

const asEvent = (d: Awaited<ReturnType<typeof deliver>>): DeliveryEvent => {
  if (d._tag !== "Event") throw new Error(`expected an event, got ${d._tag}`)
  return d
}

describe("requested_action", () => {
  it("surfaces the button identifier and sender", async () => {
    const e = asEvent(await deliver("check_run", {
      action: "requested_action",
      check_run: {
        head_sha: "a".repeat(40),
        name: "ci",
        check_suite: { head_branch: "main", pull_requests: [] },
        pull_requests: [],
      },
      requested_action: { identifier: "approve" },
      repository: BASE_REPO,
      sender: SENDER,
      installation: { id: 9 },
    }))
    expect(e.requestedAction).toEqual({ identifier: "approve" })
    expect(e.actor).toEqual({ login: "octocat", id: 7 })
  })

  it("other check_run actions carry no requested action", async () => {
    const e = asEvent(await deliver("check_run", {
      action: "rerequested",
      check_run: {
        head_sha: "a".repeat(40),
        name: "ci",
        check_suite: { head_branch: "main", pull_requests: [] },
        pull_requests: [],
      },
      repository: BASE_REPO,
      sender: SENDER,
    }))
    expect(e.requestedAction).toBeUndefined()
  })
})

describe("deploymentTarget", () => {
  const deployment = (payload: unknown) => ({
    deployment: { id: 42, sha: "a".repeat(40), ref: "main", environment: "production", payload },
    repository: BASE_REPO,
    sender: SENDER,
    installation: { id: 9 },
  })

  it("gives environment, sha, ref, id, payload and creator for someone else's deployment", async () => {
    const e = asEvent(await deliver("deployment", deployment({ app: "shop", ref: "main" })))
    expect(deploymentTarget(e)).toEqual({
      id: 42,
      environment: "production",
      sha: "a".repeat(40),
      ref: "refs/heads/main",
      payload: { app: "shop", ref: "main" },
      creator: { login: "octocat", id: 7 },
    })
  })

  it("ignores our own echoed deployments by payload", async () => {
    const e = asEvent(await deliver("deployment", deployment({ cfci: { run: "run1", job: "ship", key: "1" } })))
    expect(deploymentTarget(e)).toBeUndefined()
  })

  it("is undefined for non-deployment events", async () => {
    const e = asEvent(await deliver("push", {
      ref: "refs/heads/main", before: "a".repeat(40), after: "b".repeat(40), deleted: false,
      repository: BASE_REPO, sender: SENDER,
    }))
    expect(deploymentTarget(e)).toBeUndefined()
  })
})
