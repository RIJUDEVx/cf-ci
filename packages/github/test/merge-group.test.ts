// Failure modes this suite guards against, listed before the code:
//  1. A `merge_group` `checks_requested` payload silently not decoded, so merge-queue CI never starts.
//  2. `head_sha`/`base_sha`/`head_ref`/`base_ref` mapped to the wrong event fields (headSha, baseSha, ref, mergeGroup).
//  3. `destroyed` (merge queue entry torn down) reported as a live commit, or `deleted` flag lost.
//  4. Unknown `merge_group` actions turned into events, firing triggers we never vetted.
//  5. A malformed `merge_group` (missing keys, wrong types, missing merge_group) producing a partial event instead of failing.
//  6. Provenance escalation: a queue ref `refs/heads/gh-readonly-queue/<target>/pr-N-<sha>` must never read `protected`,
//     because the code on it is a proposed merge, not the head of a protected branch. Trust must not leak.
//  7. Merge-group events accidentally carrying pullRequest/fork/deployment/requestedAction facts, or fork=true.
//  8. A missing `installation` breaking decoding, or `installationId` leaking from elsewhere.
//  9. Actor taken from anywhere but `sender`.
import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import { decodeDelivery, type DeliveryEvent, provenanceOf } from "../src/delivery.ts"

const encoder = new TextEncoder()
const BASE_REPO = { id: 100, full_name: "acme/app" }
const SENDER = { login: "octocat", id: 7 }

const HEAD_SHA = "h".repeat(40)
const BASE_SHA = "b".repeat(40)
const QUEUE_REF = `refs/heads/gh-readonly-queue/main/pr-12-${"c".repeat(40)}`
const BASE_REF = "refs/heads/main"

const deliver = (event: string, payload: unknown) =>
  Effect.runPromise(decodeDelivery(
    new Headers({ "x-github-delivery": "del-1", "x-github-event": event }),
    encoder.encode(JSON.stringify(payload)),
  ))

const mergeGroupPayload = (action: string, mergeGroup: Record<string, unknown> = {}, top: Record<string, unknown> = {}) => ({
  action,
  merge_group: {
    head_sha: HEAD_SHA,
    head_ref: QUEUE_REF,
    base_sha: BASE_SHA,
    base_ref: BASE_REF,
    ...mergeGroup,
  },
  repository: BASE_REPO,
  sender: SENDER,
  installation: { id: 999 },
  ...top,
})

const asEvent = (d: Awaited<ReturnType<typeof deliver>>): DeliveryEvent => {
  if (d._tag !== "Event") throw new Error(`expected an event, got ${d._tag}`)
  return d
}

describe("merge_group decode", () => {
  it("checks_requested decodes headSha, baseSha, ref, mergeGroup, kind, actor, repository, installation", async () => {
    const e = asEvent(await deliver("merge_group", mergeGroupPayload("checks_requested")))
    expect(e).toMatchObject({
      kind: "merge_group",
      action: "checks_requested",
      deliveryId: "del-1",
      repository: { id: 100, fullName: "acme/app" },
      installationId: 999,
      headSha: HEAD_SHA,
      baseSha: BASE_SHA,
      ref: QUEUE_REF,
      deleted: false,
      actor: { login: "octocat", id: 7 },
      pullRequest: undefined,
      fork: false,
      deployment: undefined,
      requestedAction: undefined,
      mergeGroup: { headSha: HEAD_SHA, headRef: QUEUE_REF, baseSha: BASE_SHA, baseRef: BASE_REF },
    })
  })

  it("mergeGroup.baseRef comes from base_ref, not base_sha or the protected branch inside head_ref", async () => {
    const e = asEvent(await deliver("merge_group", mergeGroupPayload("checks_requested")))
    expect(e.mergeGroup?.baseRef).toBe(BASE_REF)
    expect(e.mergeGroup?.baseSha).toBe(BASE_SHA)
    expect(e.ref).toBe(QUEUE_REF)
    expect(e.baseSha).toBe(BASE_SHA)
  })

  it("destroyed decodes with deleted: true and keeps its mergeGroup facts", async () => {
    const e = asEvent(await deliver("merge_group", mergeGroupPayload("destroyed")))
    expect(e.action).toBe("destroyed")
    expect(e.kind).toBe("merge_group")
    expect(e.deleted).toBe(true)
    expect(e.mergeGroup).toEqual({ headSha: HEAD_SHA, headRef: QUEUE_REF, baseSha: BASE_SHA, baseRef: BASE_REF })
  })

  it("checks_requested is deleted: false", async () => {
    const e = asEvent(await deliver("merge_group", mergeGroupPayload("checks_requested")))
    expect(e.deleted).toBe(false)
  })

  it("a missing installation still decodes, with installationId undefined", async () => {
    const payload = mergeGroupPayload("checks_requested")
    const { installation: _installation, ...withoutInstallation } = payload
    const e = asEvent(await deliver("merge_group", withoutInstallation))
    expect(e.installationId).toBeUndefined()
  })

  it("an unknown merge_group action is Ignored and names the action", async () => {
    const d = await deliver("merge_group", mergeGroupPayload("merged"))
    expect(d).toEqual({ _tag: "Ignored", deliveryId: "del-1", event: "merge_group", action: "merged" })
  })

  it("a missing action is Ignored, not decoded", async () => {
    const payload = mergeGroupPayload("checks_requested")
    const { action: _action, ...withoutAction } = payload
    const d = await deliver("merge_group", withoutAction)
    expect(d).toEqual({ _tag: "Ignored", deliveryId: "del-1", event: "merge_group", action: undefined })
  })

  it("a non-string action is Ignored, not decoded", async () => {
    const d = await deliver("merge_group", mergeGroupPayload("checks_requested", {}, { action: 42 }))
    expect(d).toEqual({ _tag: "Ignored", deliveryId: "del-1", event: "merge_group", action: undefined })
  })

  it("an unknown action does not require a well-formed merge_group", async () => {
    const d = await deliver("merge_group", { action: "merged" })
    expect(d).toEqual({ _tag: "Ignored", deliveryId: "del-1", event: "merge_group", action: "merged" })
  })
})

describe("merge_group malformed payloads", () => {
  const good = () => mergeGroupPayload("checks_requested")

  it("fails when merge_group is missing", async () => {
    const payload = good()
    const { merge_group: _mergeGroup, ...withoutMergeGroup } = payload
    await expect(deliver("merge_group", withoutMergeGroup)).rejects.toThrow()
  })

  it("fails when merge_group is null", async () => {
    await expect(deliver("merge_group", { ...good(), merge_group: null })).rejects.toThrow()
  })

  it.each(["head_sha", "head_ref", "base_sha", "base_ref"])("fails when merge_group.%s is missing", async (key) => {
    const payload = good()
    const mergeGroup = { ...payload.merge_group } as Record<string, unknown>
    delete mergeGroup[key]
    await expect(deliver("merge_group", { ...payload, merge_group: mergeGroup })).rejects.toThrow()
  })

  it.each(["head_sha", "head_ref", "base_sha", "base_ref"])("fails when merge_group.%s is not a string", async (key) => {
    await expect(deliver("merge_group", mergeGroupPayload("checks_requested", { [key]: 42 }))).rejects.toThrow()
  })

  it("fails when repository is missing", async () => {
    const payload = good()
    const { repository: _repository, ...withoutRepository } = payload
    await expect(deliver("merge_group", withoutRepository)).rejects.toThrow()
  })

  it("fails when sender is missing", async () => {
    const payload = good()
    const { sender: _sender, ...withoutSender } = payload
    await expect(deliver("merge_group", withoutSender)).rejects.toThrow()
  })
})

describe("merge_group provenance", () => {
  it("a merge queue ref on a protected target branch is member, never protected", async () => {
    const e = asEvent(await deliver("merge_group", mergeGroupPayload("checks_requested")))
    expect(e.ref).toBe(QUEUE_REF)
    expect(provenanceOf(e, ["main"])).toBe("member")
    expect(provenanceOf(e, ["main"])).not.toBe("protected")
  })

  it("a destroyed merge queue entry is member, never protected", async () => {
    const e = asEvent(await deliver("merge_group", mergeGroupPayload("destroyed")))
    expect(provenanceOf(e, ["main"])).toBe("member")
  })

  it("is not fork", async () => {
    const e = asEvent(await deliver("merge_group", mergeGroupPayload("checks_requested")))
    expect(provenanceOf(e, ["main"])).not.toBe("fork")
    expect(e.fork).toBe(false)
  })
})
