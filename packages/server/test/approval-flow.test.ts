import { generateKeyPairSync } from "node:crypto"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import { describe, expect, it } from "vitest"
import {
  decodeDelivery,
  environmentGate,
  GitHubClient,
  layer as gitHubLayer,
  provenanceOf,
  type RepoRef,
} from "@cf-ci/github"
import { evaluate as planEvaluate, type ExprNode, type Grant, type NodeId, type Plan, type PlanDigest, type PlanJob, type RunId } from "@cf-ci/plan"
import { initial, step, verdictOf, type StepCtx } from "@cf-ci/run"
import { Policy, writeScopeOf } from "../src/policy.ts"

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
})

const nid = (s: string): NodeId => s as NodeId
const rid = (s: string): RunId => s as RunId
const digest = (s: string): PlanDigest => s as PlanDigest
const lit = (value: boolean | string | number): ExprNode => ({ _tag: "Literal", value })

const ctx: StepCtx = {
  files: {
    hash: (globs) => `hash:${globs.join(",")}`,
    changed: () => true,
    list: () => [],
  },
  evaluate: planEvaluate,
}

const makeJob = (id: string, overrides?: Partial<PlanJob>): PlanJob => ({
  id: nid(id),
  effect: {
    _tag: "Restartable",
    infrastructureRetries: 2,
    failureRetries: 0,
    retryTags: [],
    backoffMillis: 1_000,
  },
  needs: [],
  when: lit(true),
  host: "sandbox",
  nestedContainers: false,
  pool: "default",
  image: { _tag: "Host" },
  machine: { cpu: 2, memoryMiB: 4096, diskMiB: 10240 },
  checkout: { _tag: "None" },
  services: [],
  remoteCache: [],
  caches: [],
  disks: [],
  junit: [],
  cache: "read-write",
  secrets: [],
  env: {},
  network: { _tag: "Open" },
  github: { contents: "read" },
  privileged: false,
  continueOnError: false,
  timeoutMillis: 600_000,
  steps: [],
  source: { file: "ci/index.ts", line: 1 },
  ...overrides,
})

const makePlan = (jobs: ReadonlyArray<PlanJob>): Plan => ({
  version: 1,
  pipelines: [
    {
      name: "ci",
      triggers: [],
      jobs,
      whenNothingRuns: "fail",
    },
  ],
})

const fakeGitHubLayer = () => {
  const expires = new Date(Date.now() + 60 * 60 * 1000).toISOString()
  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      let status = 404
      let body: unknown = { message: "not found" }
      if (/^\/app\/installations\/\d+\/access_tokens$/.test(url.pathname)) {
        status = 201
        body = { token: "ghs_installation", expires_at: expires }
      } else if (url.pathname === "/repos/acme/app/environments/production") {
        status = 200
        body = {
          id: 42,
          name: "production",
          protection_rules: [
            {
              id: 101,
              node_id: "PR_kwDO",
              type: "required_reviewers",
              prevent_self_review: true,
              reviewers: [{ type: "User", reviewer: { login: "monalisa", id: 99 } }],
            },
          ],
          deployment_branch_policy: null,
        }
      } else if (url.pathname === "/repos/acme/app/environments/production/deployment_protection_rules") {
        status = 200
        body = { total_count: 0, custom_deployment_protection_rules: [] }
      }
      return HttpClientResponse.fromWeb(
        request,
        new Response(JSON.stringify(body), {
          status,
          headers: { "content-type": "application/json" },
        }),
      )
    }),
  )
  return gitHubLayer({ appId: "1", privateKey: Redacted.make(privateKey) }).pipe(
    Layer.provide(Layer.succeed(HttpClient.HttpClient)(client)),
  )
}

describe("approval flow integration (item 4.11)", () => {
  it("fork PR webhook -> Policy.safe strips write caches & blocks secrets -> waiting-for-person until Approved with matching digest", async () => {
    const payload = {
      action: "opened",
      pull_request: {
        number: 17,
        title: "External PR",
        draft: false,
        labels: [],
        head: { ref: "feature", sha: "b".repeat(40), repo: { id: 202, full_name: "forker/app" } },
        base: { ref: "main", sha: "a".repeat(40), repo: { id: 101, full_name: "acme/app" } },
      },
      repository: { id: 101, full_name: "acme/app" },
      sender: { login: "forker", id: 500 },
      installation: { id: 1 },
    }
    const headers = new Headers({
      "x-github-event": "pull_request",
      "x-github-delivery": "deliv-fork-1",
    })
    const delivery = await Effect.runPromise(
      decodeDelivery(headers, new TextEncoder().encode(JSON.stringify(payload))),
    )
    if (delivery._tag === "Ignored") throw new Error("unexpected ignored delivery")
    const provenance = provenanceOf(delivery, ["main"])
    expect(provenance).toBe("fork")

    const testJob = makeJob("test")
    const grant = await Effect.runPromise(
      Policy.safe.grant({
        job: testJob,
        provenance,
        code: { provenance, ref: "refs/pull/17/merge" },
      }),
    )
    expect(grant.start).toBe("needs-approval")
    expect(Option.isNone(grant.cacheWrite)).toBe(true)
    expect(writeScopeOf(grant)).toBeNull()
    expect(grant.secrets).toEqual([])

    const secretJob = makeJob("secret-job", {
      secrets: [{ name: "DEPLOY_KEY", env: "DEPLOY_KEY" }],
    })
    const secretExit = await Effect.runPromiseExit(
      Policy.safe.grant({
        job: secretJob,
        provenance,
        code: { provenance, ref: "refs/pull/17/merge" },
      }),
    )
    expect(Exit.isFailure(secretExit)).toBe(true)

    const plan = makePlan([testJob])
    const planDigest = digest("sha256:fork-plan-1")
    const now = 1_700_000_000_000
    let state = initial({
      run: rid("run-fork-1"),
      pipeline: "ci",
      event: { kind: "pull_request" },
      inputs: {},
    })

    const planned = step(plan, state, { _tag: "Planned", digest: planDigest, grants: { test: grant } }, now, ctx)
    state = planned.state
    expect(state.phase).toBe("waiting-for-person")
    expect(state.instances[0]?.state._tag).toBe("AwaitingApproval")
    expect(planned.commands.some((c) => c._tag === "Launch")).toBe(false)

    // Wrong plan digest must not launch the fork PR.
    const wrongDigest = step(
      plan,
      state,
      { _tag: "Approved", instance: { job: nid("test"), key: "" }, by: "maintainer", plan: digest("sha256:stale") },
      now + 1000,
      ctx,
    )
    state = wrongDigest.state
    expect(state.phase).toBe("waiting-for-person")
    expect(wrongDigest.commands.some((c) => c._tag === "Launch")).toBe(false)

    // Matching plan digest approves and launches.
    const approved = step(
      plan,
      state,
      { _tag: "Approved", instance: { job: nid("test"), key: "" }, by: "maintainer", plan: planDigest },
      now + 2000,
      ctx,
    )
    expect(approved.state.phase).toBe("active")
    expect(approved.commands.some((c) => c._tag === "Launch")).toBe(true)
  })

  it("Job.once with environment: production -> self-review blocked & Rejected fails+skips -> monalisa passes environmentGate -> Approved -> AcquireLock -> LockGranted -> Launch", async () => {
    const repo: RepoRef = { installationId: 1, owner: "acme", repo: "app" }
    const env = await Effect.runPromise(
      Effect.flatMap(Effect.service(GitHubClient), (gh) => gh.getEnvironment(repo, "production")).pipe(
        Effect.provide(fakeGitHubLayer()),
      ),
    )

    const now = 1_700_000_000_000
    const sha = "c".repeat(40)
    const selfGate = environmentGate(env, {
      ref: "refs/heads/main",
      sha,
      branchProtected: true,
      actor: "monalisa",
      approvals: [{ login: "monalisa", at: now, teams: [] }],
      now,
    })
    expect(selfGate).toEqual({
      tag: "NeedsApproval",
      reviewers: ["monalisa"],
      remaining: 1,
      selfReviewBlocked: true,
    })

    const ship = makeJob("ship", {
      effect: { _tag: "Once", lock: lit("deploy-prod"), environment: "production" },
    })
    const smoke = makeJob("smoke", {
      needs: [nid("ship")],
    })
    const shipGrant: Grant = await Effect.runPromise(
      Policy.safe.grant({
        job: ship,
        provenance: "protected",
        code: { provenance: "protected", ref: "refs/heads/main" },
      }),
    )
    const smokeGrant: Grant = await Effect.runPromise(
      Policy.safe.grant({
        job: smoke,
        provenance: "protected",
        code: { provenance: "protected", ref: "refs/heads/main" },
      }),
    )
    expect(shipGrant.environments).toEqual(["production"])

    const plan = makePlan([ship, smoke])
    const planDigest = digest("sha256:prod-plan-1")

    // Path A: self-review blocked -> Rejected fails ship and skips dependent smoke.
    {
      let state = initial({
        run: rid("run-prod-reject"),
        pipeline: "ci",
        event: { kind: "push" },
        inputs: {},
      })
      state = step(
        plan,
        state,
        { _tag: "Planned", digest: planDigest, grants: { ship: shipGrant, smoke: smokeGrant } },
        now,
        ctx,
      ).state
      expect(state.phase).toBe("waiting-for-person")
      expect(state.instances.find((i) => i.key.job === "ship")?.state._tag).toBe("AwaitingApproval")

      const rejected = step(
        plan,
        state,
        { _tag: "Rejected", instance: { job: nid("ship"), key: "" }, reason: "self-review blocked" },
        now + 500,
        ctx,
      )
      state = rejected.state
      const shipInstance = state.instances.find((i) => i.key.job === "ship")
      const smokeInstance = state.instances.find((i) => i.key.job === "smoke")
      expect(shipInstance?.state).toMatchObject({ _tag: "Finished", status: "failure" })
      expect(smokeInstance?.state).toMatchObject({ _tag: "Finished", status: "skipped" })
      expect(verdictOf(plan, state)).toBe("failure")
    }

    // Path B: another reviewer ("monalisa") approves when actor is "octocat" -> Allowed -> Approved -> AcquireLock -> LockGranted -> Launch.
    {
      const allowedGate = environmentGate(env, {
        ref: "refs/heads/main",
        sha,
        branchProtected: true,
        actor: "octocat",
        approvals: [{ login: "monalisa", at: now, teams: [] }],
        now,
      })
      expect(allowedGate).toEqual({ tag: "Allowed" })

      let state = initial({
        run: rid("run-prod-approve"),
        pipeline: "ci",
        event: { kind: "push" },
        inputs: {},
      })
      state = step(
        plan,
        state,
        { _tag: "Planned", digest: planDigest, grants: { ship: shipGrant, smoke: smokeGrant } },
        now,
        ctx,
      ).state

      const approved = step(
        plan,
        state,
        { _tag: "Approved", instance: { job: nid("ship"), key: "" }, by: "monalisa", plan: planDigest },
        now + 1000,
        ctx,
      )
      state = approved.state
      expect(approved.commands.some((c) => c._tag === "AcquireLock")).toBe(true)
      expect(approved.commands.some((c) => c._tag === "Launch")).toBe(false)
      expect(state.instances.find((i) => i.key.job === "ship")?.state._tag).toBe("AwaitingLock")

      const granted = step(
        plan,
        state,
        { _tag: "LockGranted", instance: { job: nid("ship"), key: "" } },
        now + 2000,
        ctx,
      )
      expect(granted.commands.some((c) => c._tag === "Launch")).toBe(true)
    }
  })
})
