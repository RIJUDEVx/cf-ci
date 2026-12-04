import { describe, expect, it } from "vitest"
import type { DeliveryEvent } from "@cf-ci/github"
import {
  confirm, earlyAllowed, factsDigestInput, factsUsed, lineageOf, pullRequestRow, pullRequestRunId, pullRequestRunKey, runKey, standIn, synthesize,
  type PullRequestRow, type RunKeyInput,
} from "../src/intent.ts"
import type { FileFacts } from "../src/facts.ts"

// Silent failures this guards: an early run whose key differs from its
// confirmation (two runs of one commit); a relabel that should replace the
// run but does not (stale labels go green); a stale file answer that skips
// tests and goes green; an unknown field read as clean; a protected push,
// fork, or wrong commit taking the early path; two pull requests sharing
// one result; a join-encoded key colliding two runs into one; an early run
// kept after its facts changed, or dropped after they did not; a force-push
// back adopting a cancelled run; a redelivery undoing a person's cancel.

const push = (over: Partial<DeliveryEvent> = {}): DeliveryEvent => ({
  _tag: "Event", deliveryId: "push-1", kind: "push", action: undefined,
  repository: { id: 1, fullName: "o/r" }, installationId: 9,
  headSha: "after", baseSha: "before", before: "before", ref: "refs/heads/feat",
  deleted: false, actor: { login: "amy", id: 7 },
  pullRequest: undefined, fork: false, deployment: undefined, requestedAction: undefined,
  ...over,
})

const prEvent = (over: Partial<DeliveryEvent> = {}): DeliveryEvent => ({
  _tag: "Event", deliveryId: "pr-1", kind: "pull_request", action: "synchronize",
  repository: { id: 1, fullName: "o/r" }, installationId: 9,
  headSha: "after", baseSha: "base", before: "before", ref: "refs/pull/7/head",
  deleted: false, actor: { login: "amy", id: 7 },
  pullRequest: {
    number: 7, title: "Add it", draft: false, labels: ["b", "a"],
    headRepo: { id: 1, fullName: "o/r" }, baseRef: "main", headRef: "refs/heads/feat",
  },
  fork: false, deployment: undefined, requestedAction: undefined,
  ...over,
})

const row = (over: Partial<PullRequestRow> = {}): PullRequestRow => ({
  number: 7, headRef: "refs/heads/feat", headSha: "before", baseRef: "main", baseSha: "base",
  title: "Add it", draft: false, labels: ["a", "b"], fork: false, open: true,
  ...over,
})

const labelsPipeline = () => ({
  name: "check",
  on: [{ _tag: "PullRequest", branches: [], paths: [], types: [] }],
  jobs: [{
    id: "check/build", when: { _tag: "Literal", value: true },
    steps: [{
      _tag: "Exec", id: "check/build/s",
      argv: [{ _tag: "Get", of: { _tag: "Event", field: "pullRequest" }, key: "labels" }],
      when: { _tag: "Literal", value: true },
    }],
  }],
})

const emptyFacts: FileFacts = { hash: {}, changed: {} }
const changedKey = (globs: ReadonlyArray<string>, except: ReadonlyArray<string> = []): string =>
  JSON.stringify([globs, except])
const filesAnswer = (value: boolean): FileFacts =>
  ({ hash: {}, changed: { [changedKey(["src/**"])]: value } })

const keyOf = (event: DeliveryEvent, pipeline: unknown, facts: string): string => runKey({
  kind: event.kind,
  pullRequest: event.pullRequest?.number ?? null,
  sha: event.headSha ?? "",
  pipeline: "check",
  facts,
  lineage: lineageOf(event),
})

describe("pullRequestRow", () => {
  it("ignores non-pull_request events", () => {
    expect(pullRequestRow(push())).toBeUndefined()
    expect(pullRequestRow(prEvent({ pullRequest: undefined }))).toBeUndefined()
  })

  it("a closed pull request leaves no open row to stand in for", () => {
    expect(pullRequestRow(prEvent({ action: "closed" }))?.open).toBe(false)
    expect(pullRequestRow(prEvent({ action: "synchronize" }))?.open).toBe(true)
  })

  it("a converted_to_draft pull request stays open", () => {
    expect(pullRequestRow(prEvent({ action: "converted_to_draft" }))?.open).toBe(true)
  })

  it("reads the head ref from the event", () => {
    expect(pullRequestRow(prEvent())?.headRef).toBe("refs/heads/feat")
  })

  it("strips a refs/heads/ prefix off the base ref", () => {
    const event = prEvent({
      pullRequest: {
        number: 7, title: "t", draft: false, labels: [],
        headRepo: { id: 1, fullName: "o/r" }, baseRef: "refs/heads/main", headRef: "refs/heads/feat",
      },
    })
    expect(pullRequestRow(event)?.baseRef).toBe("main")
  })
})

describe("lineage", () => {
  it("push and opened share lineage; a synchronize carries its parent; the rest start fresh", () => {
    expect(lineageOf(push())).toBe("")
    expect(lineageOf(prEvent({ action: "opened", deliveryId: "a" }))).toBe("")
    expect(lineageOf(prEvent({ action: "synchronize", deliveryId: "a", before: "p" }))).toBe("s:p")
    expect(lineageOf(prEvent({ action: "synchronize", deliveryId: "a", before: undefined }))).toBe("s:")
    expect(lineageOf(prEvent({ action: "reopened", deliveryId: "a" }))).toBe("a")
    expect(lineageOf(prEvent({ action: "ready_for_review", deliveryId: "b" }))).toBe("b")
    expect(lineageOf(prEvent({ action: "closed", deliveryId: "c" }))).toBe("c")
  })
})

describe("run keys", () => {
  it("the push path and the event path share one key when the facts match", () => {
    const pipeline = labelsPipeline()
    const early = synthesize(push(), row())
    const live = prEvent()
    // A stale row that happens to match: same facts, same key.
    expect(factsDigestInput(pipeline, early, emptyFacts)).toBe(factsDigestInput(pipeline, live, emptyFacts))
    expect(keyOf(early, pipeline, factsDigestInput(pipeline, early, emptyFacts)))
      .toBe(keyOf(live, pipeline, factsDigestInput(pipeline, live, emptyFacts)))
  })

  it("a relabel changes the key only when the pipeline reads labels", () => {
    const labels = labelsPipeline()
    const title = {
      name: "check",
      on: [{ _tag: "PullRequest", branches: [], paths: [], types: [] }],
      jobs: [{
        id: "check/build", when: { _tag: "Literal", value: true },
        steps: [{
          _tag: "Exec", id: "check/build/s",
          argv: [{ _tag: "Get", of: { _tag: "Event", field: "pullRequest" }, key: "title" }],
          when: { _tag: "Literal", value: true },
        }],
      }],
    }
    const a = prEvent()
    const b = prEvent({ pullRequest: { ...a.pullRequest!, labels: ["a", "b", "c"] } })
    const ka = factsDigestInput(labels, a, emptyFacts)
    const kb = factsDigestInput(labels, b, emptyFacts)
    expect(ka).not.toBe(kb) // otherwise the stale-label run would stand
    expect(factsDigestInput(title, a, emptyFacts)).toBe(factsDigestInput(title, b, emptyFacts)) // otherwise every relabel cancels a run that never read labels
    expect(keyOf(a, labels, ka)).not.toBe(keyOf(b, labels, kb))
    expect(keyOf(a, title, factsDigestInput(title, a, emptyFacts))).toBe(keyOf(b, title, factsDigestInput(title, b, emptyFacts)))
  })

  it("a different actor changes the key only when the pipeline reads the actor", () => {
    const actorPipeline = {
      jobs: [{ steps: [{ argv: [{ _tag: "Event", field: "actor" }] }] }],
    }
    const titlePipeline = {
      jobs: [{ steps: [{ argv: [{ _tag: "Get", of: { _tag: "Event", field: "pullRequest" }, key: "title" }] }] }],
    }
    const a = prEvent()
    const b = prEvent({ actor: { login: "bob", id: 8 } })
    expect(factsDigestInput(actorPipeline, a, emptyFacts)).not.toBe(factsDigestInput(actorPipeline, b, emptyFacts))
    expect(factsDigestInput(titlePipeline, a, emptyFacts)).toBe(factsDigestInput(titlePipeline, b, emptyFacts))
  })

  it("the same file answers share a key even from different raw lists; different answers differ", () => {
    const pipeline = {
      jobs: [{ steps: [{ argv: [{ _tag: "FilesChanged", globs: ["src/**"], except: [] }] }] }],
    }
    const event = prEvent()
    // Two raw lists that answer the same ("src/** changed"): one key.
    expect(factsDigestInput(pipeline, event, filesAnswer(true)))
      .toBe(factsDigestInput(pipeline, event, filesAnswer(true)))
    // A changed answer must never digest like an unchanged one: otherwise a stale file list skips tests and goes green.
    expect(factsDigestInput(pipeline, event, filesAnswer(true)))
      .not.toBe(factsDigestInput(pipeline, event, filesAnswer(false)))
  })

  it("a missing file oracle reads as unknown, never as unchanged", () => {
    const pipeline = {
      jobs: [{ steps: [{ argv: [{ _tag: "FilesChanged", globs: ["src/**"], except: [] }] }] }],
    }
    const event = prEvent()
    expect(factsDigestInput(pipeline, event, undefined)).toBe(factsDigestInput(pipeline, event, undefined))
    expect(factsDigestInput(pipeline, event, undefined))
      .not.toBe(factsDigestInput(pipeline, event, filesAnswer(false)))
  })

  it("two pull requests on one commit never share a key", () => {
    const pipeline = labelsPipeline()
    const a = prEvent()
    const b = prEvent({
      deliveryId: "pr-2", ref: "refs/pull/8/head",
      pullRequest: { ...a.pullRequest!, number: 8 },
    })
    // Same sha, same facts: only the number separates them.
    expect(keyOf(a, pipeline, factsDigestInput(pipeline, a, emptyFacts)))
      .not.toBe(keyOf(b, pipeline, factsDigestInput(pipeline, b, emptyFacts)))
  })

  it("join-shaped values cannot collide: encoding is a JSON array", () => {
    const base: RunKeyInput = { kind: "pull_request", pullRequest: 7, sha: "s", pipeline: "p", facts: "f", lineage: "" }
    expect(runKey({ ...base, kind: "a,b", sha: "c" })).not.toBe(runKey({ ...base, kind: "a", sha: "b,c" }))
    expect(runKey({ ...base, facts: 'x"]' })).not.toBe(runKey({ ...base, facts: "x", lineage: '"]' }))
  })

  it("randomized: no two different tuples share an encoding", () => {
    let state = 20261201
    const rand = (): number => {
      state = (state + 0x6d2b79f5) >>> 0
      let t = state
      t = Math.imul(t ^ (t >>> 15), t | 1)
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
    const hex = (n: number): string =>
      Array.from({ length: n }, () => Math.floor(rand() * 16).toString(16)).join("")
    const seen = new Set<string>()
    for (let i = 0; i < 300; i++) {
      // The counter in sha keeps every input tuple distinct by construction.
      const tuple: RunKeyInput = {
        kind: rand() < 0.5 ? "push" : "pull_request",
        pullRequest: rand() < 0.3 ? null : Math.floor(rand() * 1000),
        sha: `${hex(8)}:${i}`,
        pipeline: ["check", "deploy", "nightly"][Math.floor(rand() * 3)] as string,
        facts: hex(16),
        lineage: rand() < 0.5 ? "" : hex(8),
      }
      const encoded = runKey(tuple)
      expect(seen.has(encoded)).toBe(false)
      seen.add(encoded)
      expect(runKey(tuple)).toBe(encoded)
      expect(JSON.parse(encoded)).toEqual([tuple.kind, tuple.pullRequest, tuple.sha, tuple.pipeline, tuple.facts, tuple.lineage])
    }
  })
})

describe("earlyAllowed", () => {
  const reading = (argv: unknown): unknown => ({
    jobs: [{ steps: [{ argv: [argv] }] }],
  })
  const files = { _tag: "FilesChanged", globs: ["src/**"], except: [] }
  const number = { _tag: "Get", of: { _tag: "Event", field: "pullRequest" }, key: "number" }

  it("files and the pull request number are settled at push time", () => {
    expect(earlyAllowed(reading(files))).toBe(true)
    expect(earlyAllowed(reading(number))).toBe(true)
    expect(earlyAllowed(reading([files, number]))).toBe(true)
  })

  it("title, draft, labels, actor, baseRef and baseSha wait for the event", () => {
    for (const key of ["title", "draft", "labels", "baseRef"]) {
      expect(earlyAllowed(reading({ _tag: "Get", of: { _tag: "Event", field: "pullRequest" }, key })), key).toBe(false)
    }
    expect(earlyAllowed(reading({ _tag: "Event", field: "pullRequest" }))).toBe(false)
    expect(earlyAllowed(reading({ _tag: "Event", field: "actor" }))).toBe(false)
    expect(earlyAllowed(reading({ _tag: "Event", field: "baseSha" }))).toBe(false)
  })

  it("an unknown field waits: otherwise a stale fact goes green", () => {
    expect(earlyAllowed(reading({ _tag: "Event", field: "commitAuthor" }))).toBe(false)
    expect(earlyAllowed(reading(files))).toBe(true) // the control still starts early
  })
})

describe("pullRequestRunId", () => {
  const idOf = (event: DeliveryEvent, pipeline: unknown, facts: FileFacts): Promise<string> =>
    pullRequestRunId("o/r", pullRequestRunKey(event, "check", factsDigestInput(pipeline, event, facts)))

  it("the synthesized push and the real synchronize name one run", async () => {
    const pipeline = labelsPipeline()
    const early = synthesize(push(), row())
    const live = prEvent()
    // Same facts from the row and the event: one run for the commit.
    expect(factsDigestInput(pipeline, early, emptyFacts)).toBe(factsDigestInput(pipeline, live, emptyFacts))
    await expect(idOf(early, pipeline, emptyFacts)).resolves.toBe(await idOf(live, pipeline, emptyFacts))
  })

  it("a force-push back names another run, so it never adopts the cancelled one", async () => {
    const pipeline = labelsPipeline()
    const first = prEvent({ deliveryId: "s1", headSha: "A", before: "P" })
    const back = prEvent({ deliveryId: "s3", headSha: "A", before: "B" })
    expect(factsDigestInput(pipeline, first, emptyFacts)).toBe(factsDigestInput(pipeline, back, emptyFacts))
    await expect(idOf(first, pipeline, emptyFacts)).resolves.not.toBe(await idOf(back, pipeline, emptyFacts))
  })

  it("a redelivered opened names the same run, so no second run undoes a cancel", async () => {
    const pipeline = labelsPipeline()
    const a = prEvent({ action: "opened", deliveryId: "a" })
    const b = prEvent({ action: "opened", deliveryId: "b" })
    await expect(idOf(a, pipeline, emptyFacts)).resolves.toBe(await idOf(b, pipeline, emptyFacts))
  })
})

describe("factsUsed", () => {
  it("a concurrency group on Event ref with steps on Event sha reads nothing pull-request-shaped", () => {
    const pipeline = {
      name: "check",
      on: [{ _tag: "PullRequest", branches: [], paths: [], types: [] }],
      concurrency: { group: { _tag: "Event", field: "ref" }, whenBusy: "queue" },
      jobs: [{
        id: "check/build", when: { _tag: "Literal", value: true },
        steps: [{ _tag: "Exec", id: "check/build/s", argv: [{ _tag: "Event", field: "sha" }], when: { _tag: "Literal", value: true } }],
      }],
    }
    expect(factsUsed(pipeline)).toEqual([])
  })

  it("Event kind, sha and ref read nothing; Event actor reads the actor", () => {
    expect(factsUsed({ when: { _tag: "Event", field: "kind" } })).toEqual([])
    expect(factsUsed({ when: { _tag: "Event", field: "sha" } })).toEqual([])
    expect(factsUsed({ when: { _tag: "Event", field: "ref" } })).toEqual([])
    expect(factsUsed({ when: { _tag: "Event", field: "actor" } })).toEqual(["actor"])
  })

  it("dotted pull-request fields read only that fact", () => {
    expect(factsUsed({ when: { _tag: "Event", field: "pullRequest.title" } })).toEqual(["title"])
    expect(factsUsed({ when: { _tag: "Event", field: "pullRequest.labels" } })).toEqual(["labels"])
  })

  it("triggers are decided again at the event, so the on array reads nothing", () => {
    expect(factsUsed({ on: [{ _tag: "PullRequest", branches: ["main"], paths: ["src/**"], types: [], drafts: false }] })).toEqual([])
    expect(factsUsed({
      on: [{ _tag: "PullRequest", branches: ["main"], paths: [], types: [] }],
      when: { _tag: "Get", of: { _tag: "Event", field: "pullRequest" }, key: "title" },
    })).toEqual(["title"])
  })

  it("finds a FilesChanged buried in Op/Get inside a step", () => {
    const pipeline = {
      name: "check",
      on: [{ _tag: "PullRequest", branches: [], paths: [], types: [] }],
      jobs: [{
        id: "check/build", when: { _tag: "Literal", value: true },
        steps: [{
          _tag: "Exec", id: "check/build/s",
          argv: [{
            _tag: "Op", op: "and", args: [
              { _tag: "Literal", value: true },
              {
                _tag: "Get",
                of: {
                  _tag: "Op", op: "or", args: [
                    { _tag: "Literal", value: false },
                    { _tag: "FilesChanged", globs: ["src/**"], except: [] },
                  ],
                },
                key: "0",
              },
            ],
          }],
          when: { _tag: "Literal", value: true },
        }],
      }],
    }
    expect(factsUsed(pipeline)).toEqual(["files"]) // otherwise a stale file list skips tests and goes green
  })

  it("a FilesHash alone observes nothing pull-request-shaped", () => {
    const pipeline = {
      jobs: [{ steps: [{ argv: [{ _tag: "FilesHash", globs: ["src/**"] }] }] }],
    }
    expect(factsUsed(pipeline)).toEqual([])
  })

  it("an unknown Event field counts as everything", () => {
    expect(factsUsed({ when: { _tag: "Event", field: "commitAuthor" } }))
      .toEqual(["actor", "baseRef", "baseSha", "draft", "files", "labels", "number", "title"])
    expect(factsUsed({ when: { _tag: "Get", of: { _tag: "Event", field: "commitAuthor" }, key: "login" } }))
      .toEqual(["actor", "baseRef", "baseSha", "draft", "files", "labels", "number", "title"])
  })

  it("whole pullRequest means title, draft, labels and number; Get means that key only", () => {
    expect(factsUsed({ when: { _tag: "Event", field: "pullRequest" } }))
      .toEqual(["draft", "labels", "number", "title"])
    expect(factsUsed({ when: { _tag: "Get", of: { _tag: "Event", field: "pullRequest" }, key: "draft" } }))
      .toEqual(["draft"])
  })

  it("Event baseSha means baseSha", () => {
    expect(factsUsed({ when: { _tag: "Event", field: "baseSha" } })).toEqual(["baseSha"])
  })
})

describe("confirm", () => {
  it("adopts the same key, replaces a changed one, drops the untriggered, starts the new", () => {
    expect(confirm(
      { check: "k1", deploy: "k2", old: "k3" },
      { check: "k1", deploy: "k2-changed", fresh: "k4" },
    )).toEqual({ adopt: ["check"], replace: ["deploy"], drop: ["old"], start: ["fresh"] })
  })
})

describe("synthesize", () => {
  it("never yields a refs/heads/ ref: the early run is a pull_request run", () => {
    const event = synthesize(push(), row())
    expect(event.kind).toBe("pull_request")
    expect(event.action).toBe("synchronize")
    expect(event.ref).toBe("refs/pull/7/head")
    expect(event.headSha).toBe("after")
    expect(event.baseSha).toBe("base")
    expect(event.deleted).toBe(false)
    expect(event.fork).toBe(false)
    expect(event.deliveryId).toBe("push-1")
    expect(event.actor).toEqual({ login: "amy", id: 7 })
    expect(event.pullRequest?.headRef).toBe("refs/heads/feat")
    expect(event.ref ?? "").not.toContain("refs/heads/")
  })

  it("carries the push's before like a real synchronize", () => {
    expect(synthesize(push({ before: "abc" }), row()).before).toBe("abc")
  })

  it("a forked row synthesizes a forked event", () => {
    expect(synthesize(push(), row({ fork: true })).fork).toBe(true)
  })
})

describe("standIn", () => {
  const opts = { protectedBranches: ["main"], memberDefinition: "head" as const }

  it("says yes when the stored head is the push's parent", () => {
    const said = standIn(push(), [row()], opts)
    expect(said).toEqual({ _tag: "Yes", row: row() })
  })

  it("a deleted push starts nothing: there is no head to run", () => {
    expect(standIn(push({ deleted: true, headSha: undefined }), [row()], opts))
      .toEqual({ _tag: "No", reason: "deleted" })
  })

  it("a tag push matches no branch row", () => {
    expect(standIn(push({ ref: "refs/tags/v1" }), [row()], opts))
      .toEqual({ _tag: "No", reason: "not-a-branch" })
  })

  it("a protected push keeps its protected rights: never the early path", () => {
    expect(standIn(push({ ref: "refs/heads/main" }), [row({ headRef: "refs/heads/main" })], opts))
      .toEqual({ _tag: "No", reason: "protected" })
  })

  it("a push with no open pull request starts no early run", () => {
    expect(standIn(push(), [], opts)).toEqual({ _tag: "No", reason: "no-open-pr" })
    expect(standIn(push(), [row({ open: false })], opts)).toEqual({ _tag: "No", reason: "no-open-pr" })
  })

  it("two pull requests on one branch share no early run", () => {
    expect(standIn(push(), [row(), row({ number: 8 })], opts))
      .toEqual({ _tag: "No", reason: "many-open-prs" })
  })

  it("a fork never takes the member path", () => {
    expect(standIn(push(), [row({ fork: true })], opts)).toEqual({ _tag: "No", reason: "fork" })
  })

  it("a row from an older push is not this push's parent", () => {
    expect(standIn(push({ before: "other" }), [row()], opts))
      .toEqual({ _tag: "No", reason: "not-next-commit" })
  })

  it("members reading the base evaluate the wrong commit early", () => {
    expect(standIn(push(), [row()], { ...opts, memberDefinition: "base" }))
      .toEqual({ _tag: "No", reason: "definition-is-base" })
  })
})
