import { generateKeyPairSync } from "node:crypto"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import { describe, expect, it } from "vitest"
import * as GitHub from "../src/client.ts"
import { truncateUtf8 } from "../src/client.ts"

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } })

interface Seen {
  readonly method: string
  readonly path: string
  readonly body: string
  readonly authorization: string
}
type Answer = { readonly status: number; readonly body?: unknown; readonly headers?: Record<string, string> }

// A fake GitHub at the HttpClient boundary. Each request is recorded; `answer` decides the reply.
const fakeGitHub = (answer: (seen: Seen, count: number) => Answer) => {
  const seen: Array<Seen> = []
  let answered = 0
  const expires = new Date(Date.now() + 60 * 60 * 1000).toISOString()
  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      const body = request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : ""
      const authorization = request.headers["authorization"] ?? ""
      const record = { method: request.method, path: url.pathname + url.search, body, authorization }
      seen.push(record)
      const tokenPath = /^\/app\/installations\/\d+\/access_tokens$/.test(url.pathname)
      const reply = tokenPath ? { status: 201, body: { token: "ghs_installation", expires_at: expires } } : answer(record, ++answered)
      return HttpClientResponse.fromWeb(request, new Response(reply.body === undefined ? null : JSON.stringify(reply.body), {
        status: reply.status,
        headers: { "content-type": "application/json", ...reply.headers },
      }))
    }),
  )
  return { seen, layer: Layer.succeed(HttpClient.HttpClient)(client) }
}

const REPO: GitHub.RepoRef = { installationId: 1, owner: "acme", repo: "app" }
const SHA = "a".repeat(40)

const providing = (gh: ReturnType<typeof fakeGitHub>) =>
  GitHub.layer({ appId: "1", privateKey: Redacted.make(privateKey) }).pipe(Layer.provide(gh.layer))

const failureOf = <A, E>(gh: ReturnType<typeof fakeGitHub>, program: Effect.Effect<A, E, GitHub.GitHubClient>) =>
  Effect.runPromise(program.pipe(Effect.flip, Effect.provide(providing(gh))))

describe("retries", () => {
  // A second POST would create a duplicate check run, which then blocks merges as a required check that never finishes.
  it("does not retry a non-idempotent check-run POST", async () => {
    const gh = fakeGitHub((seen) => {
      if (seen.method === "GET") return { status: 200, body: { total_count: 0, check_runs: [] } }
      return { status: 502, body: { message: "bad gateway" } }
    })
    const error = await failureOf(gh, Effect.flatMap(Effect.service(GitHub.GitHubClient), (c) =>
      c.ensureCheckRun(REPO, { name: "ci", headSha: SHA, externalId: "job-1", status: "in_progress" })))
    expect(error._tag).toBe("Transient")
    expect(gh.seen.filter((s) => s.method === "POST" && s.path.endsWith("/check-runs"))).toHaveLength(1)
  })

  it("retries an idempotent read on a 5xx", async () => {
    const gh = fakeGitHub(() => ({ status: 502, body: { message: "bad gateway" } }))
    const error = await failureOf(gh, Effect.flatMap(Effect.service(GitHub.GitHubClient), (c) => c.getTree(REPO, SHA)))
    expect(error._tag).toBe("Transient")
    expect(gh.seen.filter((s) => s.method === "GET")).toHaveLength(3)
  })

  it("waits for the retry-after GitHub gives, then succeeds", async () => {
    const gh = fakeGitHub((_seen, count) =>
      count === 1
        ? { status: 403, body: { message: "You have exceeded a secondary rate limit" }, headers: { "retry-after": "0" } }
        : { status: 200, body: { truncated: false, tree: [] } })
    const tree = await Effect.runPromise(Effect.flatMap(Effect.service(GitHub.GitHubClient), (c) => c.getTree(REPO, SHA)).pipe(Effect.provide(providing(gh))))
    expect(tree.truncated).toBe(false)
    expect(gh.seen.filter((s) => s.method === "GET")).toHaveLength(2)
  })
})

describe("token scope", () => {
  // An empty repository list means every repository the installation can see. Refused before any request.
  it("refuses an empty repository list without calling GitHub", async () => {
    const gh = fakeGitHub(() => ({ status: 200, body: {} }))
    const error = await failureOf(gh, Effect.flatMap(Effect.service(GitHub.GitHubClient), (c) =>
      c.installationToken({ installationId: 1, repositories: [], permissions: { contents: "read" } })))
    expect(error._tag).toBe("ScopeInvalid")
    expect(gh.seen).toHaveLength(0)
  })

  it("refuses an empty permission set without calling GitHub", async () => {
    const gh = fakeGitHub(() => ({ status: 200, body: {} }))
    const error = await failureOf(gh, Effect.flatMap(Effect.service(GitHub.GitHubClient), (c) =>
      c.installationToken({ installationId: 1, repositories: ["app"], permissions: {} })))
    expect(error._tag).toBe("ScopeInvalid")
    expect(gh.seen).toHaveLength(0)
  })
})

describe("check runs", () => {
  // Re-sending the same external id must update the existing check run, not add a second one.
  it("updates the check run that already has this external id", async () => {
    const gh = fakeGitHub((seen) => {
      if (seen.method === "GET") {
        return { status: 200, body: { total_count: 1, check_runs: [{ id: 555, external_id: "job-1", output: { annotations_count: 0 } }] } }
      }
      return { status: 200, body: { id: 555 } }
    })
    const result = await Effect.runPromise(Effect.flatMap(Effect.service(GitHub.GitHubClient), (c) =>
      c.ensureCheckRun(REPO, { name: "ci", headSha: SHA, externalId: "job-1", status: "completed", conclusion: "success" })).pipe(Effect.provide(providing(gh))))
    expect(result.id).toBe(555)
    expect(gh.seen.filter((s) => s.method === "POST" && s.path.endsWith("/check-runs"))).toHaveLength(0)
    expect(gh.seen.filter((s) => s.method === "PATCH" && s.path.endsWith("/check-runs/555"))).toHaveLength(1)
  })

  // GitHub appends annotations on every update, so 120 annotations must arrive as 50 + 50 + 20, each once.
  it("sends annotations in batches of 50 with none lost", async () => {
    const gh = fakeGitHub((seen) => {
      if (seen.method === "GET") return { status: 200, body: { total_count: 0, check_runs: [] } }
      return { status: 200, body: { id: 9 } }
    })
    const annotations = Array.from({ length: 120 }, (_, i) => ({
      path: "src/a.ts", startLine: i + 1, endLine: i + 1, level: "failure" as const, message: `m${i}`,
    }))
    await Effect.runPromise(Effect.flatMap(Effect.service(GitHub.GitHubClient), (c) =>
      c.ensureCheckRun(REPO, { name: "lint", headSha: SHA, externalId: "lint-1", status: "completed", conclusion: "failure", output: { title: "t", summary: "s", annotations } })).pipe(Effect.provide(providing(gh))))
    const writes = gh.seen.filter((s) => s.method !== "GET" && s.path.includes("/check-runs"))
    const counts = writes.map((s) => JSON.parse(s.body) as { output?: { annotations?: ReadonlyArray<unknown> } })
    const sent = counts.flatMap((b) => b.output?.annotations ?? [])
    expect(sent).toHaveLength(120)
    expect(counts.map((b) => b.output?.annotations?.length ?? 0)).toEqual([50, 50, 20])
  })
})

describe("annotation resume", () => {
  // A retry after a partly sent batch must send only what GitHub does not have yet: no repeats, no gaps.
  it("sends only the annotations beyond the count GitHub already holds", async () => {
    const gh = fakeGitHub((seen) => {
      if (seen.method === "GET") {
        return { status: 200, body: { total_count: 1, check_runs: [{ id: 77, external_id: "lint-1", output: { annotations_count: 50 } }] } }
      }
      return { status: 200, body: { id: 77 } }
    })
    const annotations = Array.from({ length: 120 }, (_, i) => ({
      path: "src/a.ts", startLine: i + 1, endLine: i + 1, level: "failure" as const, message: `m${i}`,
    }))
    await Effect.runPromise(Effect.flatMap(Effect.service(GitHub.GitHubClient), (c) =>
      c.ensureCheckRun(REPO, { name: "lint", headSha: SHA, externalId: "lint-1", status: "completed", conclusion: "failure", output: { title: "t", summary: "s", annotations } })).pipe(Effect.provide(providing(gh))))
    const writes = gh.seen.filter((s) => s.method === "PATCH")
    const sent = writes.map((s) => (JSON.parse(s.body) as { output: { annotations: ReadonlyArray<{ message: string }> } }).output.annotations)
    expect(sent.map((a) => a.length)).toEqual([50, 20])
    expect(sent.flat().map((a) => a.message)).toEqual(annotations.slice(50).map((a) => a.message))
  })
})

describe("branch protection", () => {
  // Rules of kinds we do not know cannot say whether the branch is protected. Refuse; do not guess.
  it("fails closed when the only rules are of unknown kinds", async () => {
    const gh = fakeGitHub((seen) => {
      if (seen.path.includes("/rules/branches/")) return { status: 200, body: [{ type: "future_rule_kind" }] }
      return { status: 200, body: { protected: false } }
    })
    const error = await failureOf(gh, Effect.flatMap(Effect.service(GitHub.GitHubClient), (c) => c.protection(REPO, "main")))
    expect(error._tag).toBe("UnknownRuleKind")
  })
})

describe("truncateUtf8", () => {
  it("cuts a two-byte character at the limit without splitting it", () => {
    const text = "é".repeat(40_000) // 80,000 bytes
    const cut = truncateUtf8(text, 65_535)
    expect(new TextEncoder().encode(cut).length).toBeLessThanOrEqual(65_535)
    expect(cut).toBe("é".repeat(32_767))
  })

  it("cuts a four-byte character at the limit without splitting it", () => {
    const text = "😀".repeat(20_000) // 80,000 bytes
    const cut = truncateUtf8(text, 65_535)
    expect(new TextEncoder().encode(cut).length).toBeLessThanOrEqual(65_535)
    expect(cut).toBe("😀".repeat(16_383))
  })

  it("returns short text unchanged", () => {
    expect(truncateUtf8("ok", 65_535)).toBe("ok")
  })
})

describe("token mode (no GitHub App installation)", () => {
  const providingToken = (gh: ReturnType<typeof fakeGitHub>, token = "ghp_personal_token") =>
    GitHub.layer({ token: Redacted.make(token) }).pipe(Layer.provide(gh.layer))

  it("reads trees directly with the PAT and never calls /app/installations", async () => {
    const gh = fakeGitHub(() => ({ status: 200, body: { truncated: false, tree: [] } }))
    const tree = await Effect.runPromise(
      Effect.flatMap(Effect.service(GitHub.GitHubClient), (c) => c.getTree({ installationId: 0, owner: "acme", repo: "app" }, SHA)).pipe(
        Effect.provide(providingToken(gh)),
      ),
    )
    expect(tree.truncated).toBe(false)
    expect(gh.seen).toHaveLength(1)
    expect(gh.seen[0]?.authorization).toBe("Bearer ghp_personal_token")
    expect(gh.seen.some((s) => s.path.startsWith("/app/"))).toBe(false)
  })

  it("refuses an empty PAT before sending any request", async () => {
    const gh = fakeGitHub(() => ({ status: 200, body: {} }))
    const error = await Effect.runPromise(
      Effect.flatMap(Effect.service(GitHub.GitHubClient), (c) =>
        c.installationToken({ installationId: 0, repositories: ["app"], permissions: { contents: "read" } }),
      ).pipe(Effect.flip, Effect.provide(providingToken(gh, "   "))),
    )
    expect(error._tag).toBe("ScopeInvalid")
    expect(gh.seen).toHaveLength(0)
  })

  it("still enforces repository and permission scoping checks on installationToken", async () => {
    const gh = fakeGitHub(() => ({ status: 200, body: {} }))
    const emptyRepos = await Effect.runPromise(
      Effect.flatMap(Effect.service(GitHub.GitHubClient), (c) =>
        c.installationToken({ installationId: 0, repositories: [], permissions: { contents: "read" } }),
      ).pipe(Effect.flip, Effect.provide(providingToken(gh))),
    )
    expect(emptyRepos._tag).toBe("ScopeInvalid")
    expect(gh.seen).toHaveLength(0)
  })

  it("fails App-only endpoints cleanly with AppKeyInvalid", async () => {
    const gh = fakeGitHub(() => ({ status: 200, body: [] }))
    const error = await Effect.runPromise(
      Effect.flatMap(Effect.service(GitHub.GitHubClient), (c) => c.failedDeliveries(undefined)).pipe(
        Effect.flip,
        Effect.provide(providingToken(gh)),
      ),
    )
    expect(error._tag).toBe("AppKeyInvalid")
    expect(gh.seen).toHaveLength(0)
  })

  it("posts commit statuses with description truncated to 140 chars and does not retry 5xx", async () => {
    const gh = fakeGitHub(() => ({ status: 502, body: { message: "bad gateway" } }))
    const error = await Effect.runPromise(
      Effect.flatMap(Effect.service(GitHub.GitHubClient), (c) =>
        c.createCommitStatus(
          { installationId: 0, owner: "acme", repo: "app" },
          { sha: SHA, state: "failure", context: "cf-ci / ci", description: "x".repeat(200), targetUrl: "https://ci.example.com/#/run/1" },
        ),
      ).pipe(Effect.flip, Effect.provide(providingToken(gh))),
    )
    expect(error._tag).toBe("Transient")
    expect(gh.seen).toHaveLength(1)
    expect(gh.seen[0]?.path).toBe(`/repos/acme/app/statuses/${SHA}`)
    const body = JSON.parse(gh.seen[0]!.body) as { description: string; target_url: string; state: string; context: string }
    expect(body.description).toHaveLength(140)
    expect(body.target_url).toBe("https://ci.example.com/#/run/1")
    expect(body.state).toBe("failure")
    expect(body.context).toBe("cf-ci / ci")
  })

  it("maps check run statuses and conclusions to commit statuses", () => {
    expect(GitHub.toCommitStatus({ name: "cf-ci / ci", headSha: SHA, externalId: "run:1", status: "queued", output: { title: "Running", summary: "" } })).toMatchObject({ state: "pending", description: "Running" })
    expect(GitHub.toCommitStatus({ name: "cf-ci / ci", headSha: SHA, externalId: "run:1", status: "completed", conclusion: "success", output: { title: "success", summary: "" } })).toMatchObject({ state: "success", description: "success" })
    expect(GitHub.toCommitStatus({ name: "cf-ci / ci", headSha: SHA, externalId: "run:1", status: "completed", conclusion: "neutral" })).toMatchObject({ state: "success", description: "neutral" })
    expect(GitHub.toCommitStatus({ name: "cf-ci / ci", headSha: SHA, externalId: "run:1", status: "completed", conclusion: "cancelled" })).toMatchObject({ state: "error", description: "cancelled" })
    expect(GitHub.toCommitStatus({ name: "cf-ci / ci", headSha: SHA, externalId: "run:1", status: "completed", conclusion: "failure" })).toMatchObject({ state: "failure", description: "failure" })
  })
})
