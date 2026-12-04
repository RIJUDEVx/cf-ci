import { generateKeyPairSync } from "node:crypto"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import { describe, expect, it } from "vitest"
import * as GitHub from "../src/client.ts"
import { decodeEnvironment } from "../src/environments.ts"
import { findOwnDeployment, isOwnDeployment, isSameDeployment } from "../src/deployments.ts"
import { appManifest, APP_EVENTS, APP_PERMISSIONS, DEPLOYMENT_EVENTS, DEPLOYMENT_PERMISSIONS } from "../src/manifest.ts"

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } })

interface Seen {
  readonly method: string
  readonly path: string
  readonly body: string
}
type Answer = { readonly status: number; readonly body?: unknown }

const TOKEN_EXPIRES = new Date(Date.now() + 60 * 60 * 1000).toISOString()

const fakeGitHub = (routes: ReadonlyArray<{ readonly match: (seen: Seen) => boolean; readonly answer: Answer }>, fallback: Answer = { status: 404, body: { message: "no such route" } }) => {
  const seen: Array<Seen> = []
  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      const body = request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : ""
      const record = { method: request.method, path: url.pathname + url.search, body }
      seen.push(record)
      if (/^\/app\/installations\/\d+\/access_tokens$/.test(url.pathname)) {
        return HttpClientResponse.fromWeb(request, new Response(JSON.stringify({ token: "ghs_x", expires_at: TOKEN_EXPIRES }), {
          status: 201,
          headers: { "content-type": "application/json" },
        }))
      }
      const route = routes.find((r) => r.match(record))
      const reply = route?.answer ?? fallback
      return HttpClientResponse.fromWeb(request, new Response(reply.body === undefined ? null : JSON.stringify(reply.body), {
        status: reply.status,
        headers: { "content-type": "application/json" },
      }))
    }),
  )
  return { seen, layer: Layer.succeed(HttpClient.HttpClient)(client) }
}

const REPO: GitHub.RepoRef = { installationId: 1, owner: "acme", repo: "app" }
const providing = (gh: ReturnType<typeof fakeGitHub>) =>
  GitHub.layer({ appId: "1", privateKey: Redacted.make(privateKey) }).pipe(Layer.provide(gh.layer))
const runWith = <A, E>(gh: ReturnType<typeof fakeGitHub>, program: Effect.Effect<A, E, GitHub.GitHubClient>) =>
  Effect.runPromise(Effect.provide(program, providing(gh)))
const tokenBodies = (gh: ReturnType<typeof fakeGitHub>): Array<unknown> =>
  gh.seen.filter((s) => s.path.endsWith("/access_tokens")).map((s) => JSON.parse(s.body) as unknown)

const ENV_REPLY = {
  id: 3,
  node_id: " Greens",
  name: "production",
  protection_rules: [
    { id: 1, node_id: "a", type: "required_reviewers", prevent_self_review: true, reviewers: [{ type: "User", reviewer: { login: "monalisa", id: 1 } }] },
    { id: 2, node_id: "b", type: "wait_timer", wait_timer: 30 },
    { id: 3, node_id: "c", type: "branch_policy" },
  ],
  deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
}

// As GitHub answers for a repository that uses one.
const rules = (body: unknown) => ({
  match: (s: Seen) => s.method === "GET" && s.path === "/repos/acme/app/environments/production/deployment_protection_rules",
  answer: { status: 200, body },
})
const NO_RULES = rules({ total_count: 0, custom_deployment_protection_rules: [] })

describe("getEnvironment", () => {
  it("another App's protection rule is not listed by the environment, and must still deny", async () => {
    const one = (enabled: boolean) => rules({ total_count: 1, custom_deployment_protection_rules: [{ id: 1, node_id: "x", enabled, app: { id: 2, node_id: "y", slug: "gatekeeper", integration_url: "z" } }] })
    const plain = { match: (s: Seen) => s.path === "/repos/acme/app/environments/production", answer: { status: 200, body: { ...ENV_REPLY, protection_rules: [], deployment_branch_policy: null } } }
    const get = (route: ReturnType<typeof one>) => runWith(fakeGitHub([plain, route]), Effect.flatMap(Effect.service(GitHub.GitHubClient), (c) => c.getEnvironment(REPO, "production")))
    expect((await get(one(true))).unknownRuleTypes).toEqual(["custom:gatekeeper"])
    expect((await get(one(false))).unknownRuleTypes).toEqual([])
  })

  const routes = [
    NO_RULES,
    {
      match: (s: Seen) => s.method === "GET" && s.path.startsWith("/repos/acme/app/environments/production/deployment-branch-policies"),
      answer: { status: 200, body: { total_count: 2, branch_policies: [{ id: 9, name: "release/*", type: "branch" }, { id: 10, name: "v*", type: "tag" }] } },
    },
    {
      match: (s: Seen) => s.method === "GET" && s.path === "/repos/acme/app/environments/production",
      answer: { status: 200, body: ENV_REPLY },
    },
  ]

  it("decodes rules, reviewers, timers and custom patterns", async () => {
    const gh = fakeGitHub(routes)
    const env = await runWith(gh, Effect.flatMap(Effect.service(GitHub.GitHubClient), (c) => c.getEnvironment(REPO, "production")))
    expect(env.name).toBe("production")
    expect(env.unknownRuleTypes).toEqual([])
    expect(env.deploymentBranchPolicy).toEqual({ protectedBranches: false, customBranchPolicies: true })
    expect(env.customBranchPolicies).toEqual(["release/*"])
    expect(env.customTagPolicies).toEqual(["v*"])
    expect(env.rules).toMatchObject([
      { kind: "required_reviewers", preventSelfReview: true },
      { kind: "wait_timer", minutes: 30 },
      { kind: "branch_policy" },
    ])
  })

  it("keeps unknown rule kinds so the gate can fail closed", async () => {
    const gh = fakeGitHub([
      NO_RULES,
      {
        match: (s: Seen) => s.method === "GET" && s.path === "/repos/acme/app/environments/production",
        answer: {
          status: 200,
          body: { ...ENV_REPLY, protection_rules: [{ id: 5, node_id: "z", type: "future_rule_kind" }], deployment_branch_policy: null },
        },
      },
    ])
    const env = await runWith(gh, Effect.flatMap(Effect.service(GitHub.GitHubClient), (c) => c.getEnvironment(REPO, "production")))
    expect(env.unknownRuleTypes).toEqual(["future_rule_kind"])
    expect(env.deploymentBranchPolicy).toBeUndefined()
  })

  it("does not fetch branch patterns when the policy is protected-branches", async () => {
    const gh = fakeGitHub([
      NO_RULES,
      {
        match: (s: Seen) => s.method === "GET" && s.path === "/repos/acme/app/environments/production",
        answer: {
          status: 200,
          body: { ...ENV_REPLY, deployment_branch_policy: { protected_branches: true, custom_branch_policies: false } },
        },
      },
    ])
    const env = await runWith(gh, Effect.flatMap(Effect.service(GitHub.GitHubClient), (c) => c.getEnvironment(REPO, "production")))
    expect(env.customBranchPolicies).toEqual([])
    expect(gh.seen.some((s) => s.path.includes("deployment-branch-policies"))).toBe(false)
  })

  it("asks for the minimal token: actions read", async () => {
    const gh = fakeGitHub(routes)
    await runWith(gh, Effect.flatMap(Effect.service(GitHub.GitHubClient), (c) => c.getEnvironment(REPO, "production")))
    expect(tokenBodies(gh)).toEqual([{ repositories: ["app"], permissions: { actions: "read" } }])
  })
})

describe("variables and secret names", () => {
  it("lists environment variables with values and the total", async () => {
    const gh = fakeGitHub([{
      match: (s: Seen) => s.path.includes("/environments/production/variables"),
      answer: { status: 200, body: { total_count: 1, variables: [{ name: "REGION", value: "eu-west", created_at: "t", updated_at: "u" }] } },
    }])
    const out = await runWith(gh, Effect.flatMap(Effect.service(GitHub.GitHubClient), (c) => c.listEnvironmentVariables(REPO, "production")))
    expect(out).toEqual({ variables: [{ name: "REGION", value: "eu-west", createdAt: "t", updatedAt: "u" }], totalCount: 1 })
    expect(tokenBodies(gh)).toEqual([{ repositories: ["app"], permissions: { environments: "read" } }])
  })

  it("lists environment secret names and dates, never values", async () => {
    const gh = fakeGitHub([{
      match: (s: Seen) => s.path.includes("/environments/production/secrets"),
      answer: { status: 200, body: { total_count: 2, secrets: [{ name: "TOKEN", created_at: "t", updated_at: "u" }] } },
    }])
    const out = await runWith(gh, Effect.flatMap(Effect.service(GitHub.GitHubClient), (c) => c.listEnvironmentSecretNames(REPO, "production")))
    expect(out.totalCount).toBe(2)
    expect(out.secrets).toEqual([{ name: "TOKEN", createdAt: "t", updatedAt: "u" }])
    expect(JSON.stringify(out)).not.toContain("value")
  })

  it("lists repository variables with the variables permission", async () => {
    const gh = fakeGitHub([{
      match: (s: Seen) => s.path === "/repos/acme/app/actions/variables?per_page=100",
      answer: { status: 200, body: { total_count: 0, variables: [] } },
    }])
    const out = await runWith(gh, Effect.flatMap(Effect.service(GitHub.GitHubClient), (c) => c.listRepositoryVariables(REPO)))
    expect(out).toEqual({ variables: [], totalCount: 0 })
    expect(tokenBodies(gh)).toEqual([{ repositories: ["app"], permissions: { variables: "read" } }])
  })
})

describe("membership and permission", () => {
  it("a 404 team membership is not-a-member, not an error", async () => {
    const gh = fakeGitHub([], { status: 404, body: { message: "Not Found" } })
    const out = await runWith(gh, Effect.flatMap(Effect.service(GitHub.GitHubClient), (c) => c.teamMembership(REPO, "acme", "shippers", "ghost")))
    expect(out).toEqual({ member: false })
  })

  it("an active membership reports member and role with the members permission", async () => {
    const gh = fakeGitHub([{
      match: (s: Seen) => s.path.includes("/memberships/octocat"),
      answer: { status: 200, body: { state: "active", role: "member" } },
    }])
    const out = await runWith(gh, Effect.flatMap(Effect.service(GitHub.GitHubClient), (c) => c.teamMembership(REPO, "acme", "shippers", "octocat")))
    expect(out).toEqual({ member: true, role: "member" })
    expect(tokenBodies(gh)).toEqual([{ repositories: ["app"], permissions: { members: "read" } }])
  })

  it("a pending membership is not yet a member", async () => {
    const gh = fakeGitHub([{
      match: () => true,
      answer: { status: 200, body: { state: "pending", role: "member" } },
    }])
    const out = await runWith(gh, Effect.flatMap(Effect.service(GitHub.GitHubClient), (c) => c.teamMembership(REPO, "acme", "shippers", "newbie")))
    expect(out.member).toBe(false)
  })

  it("reports the collaborator permission", async () => {
    const gh = fakeGitHub([{
      match: (s: Seen) => s.path.includes("/collaborators/octocat/permission"),
      answer: { status: 200, body: { permission: "write", user: { login: "octocat" } } },
    }])
    const out = await runWith(gh, Effect.flatMap(Effect.service(GitHub.GitHubClient), (c) => c.collaboratorPermission(REPO, "octocat")))
    expect(out).toEqual({ permission: "write" })
  })
})

describe("deployments", () => {
  const KEY = { run: "run1", job: "ship", key: "1" }

  it("creates with auto_merge false, required contexts and the cfci payload", async () => {
    const gh = fakeGitHub([{
      match: (s: Seen) => s.method === "POST" && s.path === "/repos/acme/app/deployments",
      answer: { status: 201, body: { id: 42 } },
    }])
    const out = await runWith(
      gh,
      Effect.flatMap(Effect.service(GitHub.GitHubClient), (c) =>
        c.createDeployment(REPO, { ref: "a".repeat(40), environment: "production", requiredContexts: ["ci / check"], key: KEY })),
    )
    expect(out).toEqual({ id: 42 })
    const posted = JSON.parse(gh.seen.find((s) => s.method === "POST" && s.path === "/repos/acme/app/deployments")!.body) as Record<string, unknown>
    expect(posted).toMatchObject({
      ref: "a".repeat(40),
      environment: "production",
      auto_merge: false,
      required_contexts: ["ci / check"],
      payload: { cfci: KEY },
    })
    expect(tokenBodies(gh)).toEqual([{ repositories: ["app"], permissions: { deployments: "write" } }])
  })

  it("a 409 carries GitHub's message and posts only once", async () => {
    const gh = fakeGitHub([{
      match: () => true,
      answer: { status: 409, body: { message: "Conflict: Commit status checks failed." } },
    }])
    const error = await runWith(
      gh,
      Effect.flatMap(Effect.service(GitHub.GitHubClient), (c) =>
        c.createDeployment(REPO, { ref: "a".repeat(40), environment: "production", requiredContexts: [], key: KEY })).pipe(Effect.flip),
    )
    expect(error._tag).toBe("DeploymentConflict")
    expect((error as GitHub.DeploymentConflict).message).toBe("Conflict: Commit status checks failed.")
    expect(gh.seen.filter((s) => s.method === "POST" && s.path === "/repos/acme/app/deployments")).toHaveLength(1)
  })

  it("a 422 is a distinct typed error", async () => {
    const gh = fakeGitHub([{
      match: () => true,
      answer: { status: 422, body: { message: "Validation failed: contexts missing" } },
    }])
    const error = await runWith(
      gh,
      Effect.flatMap(Effect.service(GitHub.GitHubClient), (c) =>
        c.createDeployment(REPO, { ref: "a".repeat(40), environment: "production", requiredContexts: [], key: KEY })).pipe(Effect.flip),
    )
    expect(error._tag).toBe("DeploymentUnprocessable")
    expect((error as GitHub.DeploymentUnprocessable).message).toBe("Validation failed: contexts missing")
  })

  it("posts statuses and lists deployments newest-first", async () => {
    const gh = fakeGitHub([
      {
        match: (s: Seen) => s.path === "/repos/acme/app/deployments/42/statuses",
        answer: { status: 201, body: {} },
      },
      {
        match: (s: Seen) => s.path.startsWith("/repos/acme/app/deployments?"),
        answer: {
          status: 200,
          body: [
            { id: 43, sha: "b".repeat(40), ref: "main", environment: "production", payload: { cfci: { run: "run1", job: "other", key: "1" } }, creator: { login: "x" }, created_at: "t2" },
            { id: 42, sha: "a".repeat(40), ref: "main", environment: "production", payload: { cfci: KEY }, creator: { login: "octocat" }, created_at: "t1" },
          ],
        },
      },
    ])
    await runWith(
      gh,
      Effect.flatMap(Effect.service(GitHub.GitHubClient), (c) =>
        c.createDeploymentStatus(REPO, 42, { state: "in_progress", logUrl: "https://ci/log", environmentUrl: "https://app/", autoInactive: false })),
    )
    const posted = JSON.parse(gh.seen.find((s) => s.path.endsWith("/statuses"))!.body) as Record<string, unknown>
    expect(posted).toMatchObject({ state: "in_progress", log_url: "https://ci/log", environment_url: "https://app/", auto_inactive: false })
    const listed = await runWith(
      gh,
      Effect.flatMap(Effect.service(GitHub.GitHubClient), (c) => c.listDeployments(REPO, { sha: "a".repeat(40), environment: "production" })),
    )
    expect(listed).toHaveLength(2)
    // The retry-after-lost-reply finds OUR deployment, not the newest one.
    expect(findOwnDeployment(listed, KEY)?.id).toBe(42)
  })
})

describe("payload helpers", () => {
  it("recognises ours and matches run, job and instance", () => {
    expect(isOwnDeployment({ cfci: { run: "r", job: "j", key: "k" } })).toBe(true)
    expect(isOwnDeployment({ other: 1 })).toBe(false)
    expect(isOwnDeployment("a string")).toBe(false)
    expect(isOwnDeployment(null)).toBe(false)
    expect(isSameDeployment({ cfci: { run: "r", job: "j", key: "k" } }, { run: "r", job: "j", key: "k" })).toBe(true)
    expect(isSameDeployment({ cfci: { run: "r", job: "j", key: "k" } }, { run: "r", job: "j", key: "k2" })).toBe(false)
    expect(isSameDeployment({ cfci: { run: "r", job: "other", key: "k" } }, { run: "r", job: "j", key: "k" })).toBe(false)
  })

  it("decodeEnvironment is total over unknown kinds", () => {
    const env = decodeEnvironment({
      id: 1,
      name: "production",
      protection_rules: [{ id: 1, node_id: "n", type: "mystery" }],
      deployment_branch_policy: null,
    }, [])
    expect(env.unknownRuleTypes).toEqual(["mystery"])
  })
})

describe("manifest", () => {
  const input = { name: "ci", url: "https://ci/", webhookUrl: "https://ci/hook", redirectUrl: "https://ci/created" }

  it("defaults to checks only: no deployments permission, no deployment event", () => {
    const manifest = appManifest(input)
    expect(manifest.default_permissions).toEqual({
      checks: "write",
      contents: "read",
      pull_requests: "read",
      metadata: "read",
      statuses: "read",
    })
    expect(manifest.default_events).toEqual(["pull_request", "push", "check_run", "check_suite"])
    expect(manifest.default_events).not.toContain("deployment")
  })

  it("with deployments:true adds the deploy permissions and the deployment event", () => {
    const manifest = appManifest(input, { deployments: true })
    expect(manifest.default_permissions).toMatchObject({
      ...APP_PERMISSIONS,
      ...DEPLOYMENT_PERMISSIONS,
      actions: "read",
      environments: "read",
      members: "read",
      variables: "read",
      deployments: "write",
    })
    expect(manifest.default_events).toEqual([...APP_EVENTS.filter((e) => e !== "deployment"), ...DEPLOYMENT_EVENTS])
    expect(manifest.default_events).toContain("deployment")
  })
})
