/** Failure-first tests for token-only (no GitHub App installation) server helpers.
 *
 *  Ways token mode can fail silently or destructively:
 *  - placeholder App credentials from deploy/al.sh (GITHUB_APP_ID=0, GITHUB_APP_KEY=placeholder)
 *    shadow GITHUB_TOKEN and crash JWT signing with AppKeyInvalid.
 *  - empty/whitespace GITHUB_TOKEN is treated as configured and sends blank auth headers.
 *  - a read-only PAT (no statuses: write) returns 403/404 on commit status writes, causing
 *    Run.publish() or Hub.handle() to retry forever instead of completing.
 *  - local/invalid target_url causes 422 Rejected, dropping the commit status when omitting
 *    target_url would succeed.
 *  - repeated publish() ticks spam duplicate commit statuses and hit GitHub's 1000-per-SHA cap.
 *  - transient 5xx / 429 errors get swallowed silently instead of triggering retry backoff.
 */

import { GitHubClient, layer as gitHubLayer, type CheckRunInput, type GitHubShape, type RepoRef } from "@cf-ci/github"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as ManagedRuntime from "effect/ManagedRuntime"
import * as Redacted from "effect/Redacted"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import { describe, expect, it } from "vitest"
import { gitHubConfigFromEnv, hasGitHubApp, hasGitHubToken, isTokenMode, makeStatusPoster } from "../src/github.ts"

const SHA = "b".repeat(40)
const REPO: RepoRef = { installationId: 0, owner: "acme", repo: "app" }

const checkInput = (overrides: Partial<CheckRunInput> = {}): CheckRunInput => ({
  name: "cf-ci / ci",
  headSha: SHA,
  externalId: "run:0123456789abcdef0123",
  status: "in_progress",
  detailsUrl: "https://ci.example.com/#/run/0123456789abcdef0123",
  output: { title: "Running", summary: "| Job | Result | Time |" },
  ...overrides,
})

const runnerWith = (respond: (body: Record<string, unknown>, count: number) => { status: number; body?: unknown }) => {
  const bodies: Array<Record<string, unknown>> = []
  let count = 0
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      const raw = request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "{}"
      const body = JSON.parse(raw) as Record<string, unknown>
      bodies.push(body)
      const reply = respond(body, ++count)
      return HttpClientResponse.fromWeb(
        request,
        new Response(JSON.stringify(reply.body ?? {}), { status: reply.status, headers: { "content-type": "application/json" } }),
      )
    }),
  )
  const runtime = ManagedRuntime.make(
    gitHubLayer({ token: Redacted.make("ghp_test") }).pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient)(client))),
  )
  const runGitHub = <A, E>(f: (gh: GitHubShape) => Effect.Effect<A, E>): Promise<A> =>
    runtime.runPromise(Effect.gen(function* () { return yield* f(yield* GitHubClient) }))
  return { bodies, runGitHub }
}

describe("env credential selection", () => {
  it("ignores placeholder App credentials when GITHUB_TOKEN is set", () => {
    const env = { GITHUB_APP_ID: "0", GITHUB_APP_KEY: "placeholder", GITHUB_TOKEN: "  ghp_abc  " }
    expect(hasGitHubApp(env)).toBe(false)
    expect(hasGitHubToken(env)).toBe(true)
    expect(isTokenMode(env)).toBe(true)
    const cfg = gitHubConfigFromEnv(env)
    expect("token" in cfg).toBe(true)
    if ("token" in cfg) expect(Redacted.value(cfg.token)).toBe("ghp_abc")
  })

  it("ignores empty/whitespace GITHUB_TOKEN", () => {
    const env = { GITHUB_APP_ID: "", GITHUB_APP_KEY: "", GITHUB_TOKEN: "   " }
    expect(hasGitHubToken(env)).toBe(false)
    expect(isTokenMode(env)).toBe(false)
  })

  it("prefers real App credentials over GITHUB_TOKEN when both are set", () => {
    const env = { GITHUB_APP_ID: "12345", GITHUB_APP_KEY: "-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----", GITHUB_TOKEN: "ghp_abc" }
    expect(hasGitHubApp(env)).toBe(true)
    expect(isTokenMode(env)).toBe(false)
    expect("appId" in gitHubConfigFromEnv(env)).toBe(true)
  })
})

describe("makeStatusPoster", () => {
  it("deduplicates identical consecutive statuses while posting state changes", async () => {
    const { bodies, runGitHub } = runnerWith(() => ({ status: 201, body: { id: 1 } }))
    const post = makeStatusPoster(runGitHub)

    await post(REPO, checkInput({ status: "in_progress", output: { title: "Running", summary: "step 1" } }))
    await post(REPO, checkInput({ status: "in_progress", output: { title: "Running", summary: "step 2" } }))
    await post(REPO, checkInput({ status: "completed", conclusion: "success", output: { title: "success", summary: "done" } }))

    expect(bodies).toHaveLength(2)
    expect(bodies[0]?.state).toBe("pending")
    expect(bodies[1]?.state).toBe("success")
  })

  it("swallows 403/404 from a read-only PAT so runs and deliveries do not retry forever", async () => {
    for (const status of [403, 404]) {
      const { bodies, runGitHub } = runnerWith(() => ({ status, body: { message: "Resource not accessible by personal access token" } }))
      const post = makeStatusPoster(runGitHub)
      await expect(post(REPO, checkInput())).resolves.toBeUndefined()
      expect(bodies).toHaveLength(1)
    }
  })

  it("retries without target_url on 422 Rejected (e.g. localhost PUBLIC_URL)", async () => {
    const { bodies, runGitHub } = runnerWith((body) =>
      "target_url" in body ? { status: 422, body: { message: "Invalid target_url" } } : { status: 201, body: { id: 2 } },
    )
    const post = makeStatusPoster(runGitHub)
    await expect(post(REPO, checkInput())).resolves.toBeUndefined()
    expect(bodies).toHaveLength(2)
    expect(bodies[0]?.target_url).toBe("https://ci.example.com/#/run/0123456789abcdef0123")
    expect("target_url" in bodies[1]!).toBe(false)
  })

  it("rethrows transient 5xx failures so callers retry with backoff", async () => {
    const { runGitHub } = runnerWith(() => ({ status: 502, body: { message: "bad gateway" } }))
    const post = makeStatusPoster(runGitHub)
    await expect(post(REPO, checkInput())).rejects.toMatchObject({ _tag: "Transient" })
  })
})
