import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import { decodeDelivery, type DeliveryEvent, provenanceOf } from "../src/delivery.ts"

const encoder = new TextEncoder()
const BASE_REPO = { id: 100, full_name: "acme/app" }
const FORK_REPO = { id: 200, full_name: "mallory/app" }
const SENDER = { login: "octocat", id: 7 }

const deliver = (event: string, payload: unknown) =>
  Effect.runPromise(decodeDelivery(
    new Headers({ "x-github-delivery": "del-1", "x-github-event": event }),
    encoder.encode(JSON.stringify(payload)),
  ))

const pr = (opts: { head: typeof BASE_REPO | typeof FORK_REPO | null; base?: typeof BASE_REPO | null; action?: string }) => ({
  action: opts.action ?? "synchronize",
  pull_request: {
    number: 42,
    title: "Fix",
    draft: false,
    labels: [{ name: "ci" }],
    head: { ref: "feature", sha: "h".repeat(40), repo: opts.head },
    base: { ref: "main", sha: "b".repeat(40), repo: opts.base === undefined ? BASE_REPO : opts.base },
  },
  repository: BASE_REPO,
  sender: SENDER,
  installation: { id: 999 },
})

const asEvent = (d: Awaited<ReturnType<typeof deliver>>): DeliveryEvent => {
  if (d._tag !== "Event") throw new Error(`expected an event, got ${d._tag}`)
  return d
}

describe("fork detection", () => {
  it("a PR from a branch of the base repository is not a fork", async () => {
    const e = asEvent(await deliver("pull_request", pr({ head: BASE_REPO })))
    expect(e.fork).toBe(false)
    expect(provenanceOf(e, ["main"])).toBe("member")
  })

  it("a PR from another repository is a fork", async () => {
    const e = asEvent(await deliver("pull_request", pr({ head: FORK_REPO })))
    expect(e.fork).toBe(true)
    expect(provenanceOf(e, ["main"])).toBe("fork")
  })

  // A deleted fork has head.repo = null. It must still count as a fork, not as the base repository.
  it("a PR whose head repository was deleted is a fork", async () => {
    const e = asEvent(await deliver("pull_request", pr({ head: null })))
    expect(e.fork).toBe(true)
    expect(e.pullRequest?.headRepo).toBeNull()
  })

  it("a PR whose base repository is unknown is treated as a fork", async () => {
    const e = asEvent(await deliver("pull_request", pr({ head: BASE_REPO, base: null })))
    expect(e.fork).toBe(true)
  })

  it("a check suite on a fork PR is a fork, whatever its branch is called", async () => {
    const e = asEvent(await deliver("check_suite", {
      action: "requested",
      check_suite: {
        head_sha: "h".repeat(40),
        head_branch: "main",
        pull_requests: [{ number: 42, head: { ref: "main", sha: "h".repeat(40), repo: null }, base: { ref: "main", sha: "b".repeat(40), repo: { id: 100 } } }],
      },
      repository: BASE_REPO,
      sender: SENDER,
    }))
    expect(e.fork).toBe(true)
    expect(provenanceOf(e, ["main"])).toBe("fork")
  })
})

describe("provenance", () => {
  it("a push to a protected branch is protected", async () => {
    const e = asEvent(await deliver("push", {
      ref: "refs/heads/main", before: "a".repeat(40), after: "c".repeat(40), deleted: false,
      repository: BASE_REPO, sender: SENDER,
    }))
    expect(provenanceOf(e, ["main"])).toBe("protected")
  })

  it("a pull request is never protected, even when it targets a protected branch", async () => {
    const e = asEvent(await deliver("pull_request", pr({ head: BASE_REPO })))
    expect(provenanceOf(e, ["main"])).toBe("member")
  })

  it("a deleted protected branch is not protected", async () => {
    const e = asEvent(await deliver("push", {
      ref: "refs/heads/main", before: "a".repeat(40), after: "0".repeat(40), deleted: true,
      repository: BASE_REPO, sender: SENDER,
    }))
    expect(e.headSha).toBeUndefined()
    expect(provenanceOf(e, ["main"])).toBe("member")
  })
})

describe("decodeDelivery", () => {
  it("ignores events outside the list and names them", async () => {
    const d = await deliver("star", { action: "created", repository: BASE_REPO, sender: SENDER })
    expect(d).toMatchObject({ _tag: "Ignored", event: "star", action: "created", deliveryId: "del-1" })
  })

  it("ignores PR actions we do not use and names the action", async () => {
    const d = await deliver("pull_request", pr({ head: BASE_REPO, action: "assigned" }))
    expect(d).toMatchObject({ _tag: "Ignored", event: "pull_request", action: "assigned" })
  })

  it("normalizes a pull request with its title, labels, draft and base ref", async () => {
    const e = asEvent(await deliver("pull_request", pr({ head: FORK_REPO })))
    expect(e).toMatchObject({
      kind: "pull_request",
      deliveryId: "del-1",
      repository: { id: 100, fullName: "acme/app" },
      installationId: 999,
      headSha: "h".repeat(40),
      baseSha: "b".repeat(40),
      actor: { login: "octocat", id: 7 },
      pullRequest: { number: 42, title: "Fix", draft: false, labels: ["ci"], baseRef: "main", headRef: "refs/heads/feature" },
    })
  })

  // A deleted fork has head.repo = null but head.ref is still there: the ref names the branch that was proposed.
  it("a fork pull request whose head repo is null still decodes, with its head ref", async () => {
    const e = asEvent(await deliver("pull_request", pr({ head: null })))
    expect(e.kind).toBe("pull_request")
    expect(e.pullRequest?.headRepo).toBeNull()
    expect(e.pullRequest?.headRef).toBe("refs/heads/feature")
  })

  it("an edited pull request decodes as an event with its action", async () => {
    for (const action of ["edited", "labeled", "unlabeled"]) {
      const e = asEvent(await deliver("pull_request", pr({ head: BASE_REPO, action })))
      expect(e.kind).toBe("pull_request")
      expect(e.action).toBe(action)
      expect(e.pullRequest?.headRef).toBe("refs/heads/feature")
    }
  })

  it("a synchronize pull request carries the top-level before", async () => {
    const e = asEvent(await deliver("pull_request", { ...pr({ head: BASE_REPO }), before: "a".repeat(40), after: "h".repeat(40) }))
    expect(e.action).toBe("synchronize")
    expect(e.before).toBe("a".repeat(40))
  })

  it("a push keeps its before", async () => {
    const e = asEvent(await deliver("push", {
      ref: "refs/heads/main", before: "a".repeat(40), after: "c".repeat(40), deleted: false,
      repository: BASE_REPO, sender: SENDER,
    }))
    expect(e.before).toBe("a".repeat(40))
    expect(e.baseSha).toBe("a".repeat(40))
  })

  it("rejects a delivery without a delivery id", async () => {
    await expect(Effect.runPromise(decodeDelivery(new Headers({ "x-github-event": "push" }), encoder.encode("{}")))).rejects.toThrow()
  })
})
