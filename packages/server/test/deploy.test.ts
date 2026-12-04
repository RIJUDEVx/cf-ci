/**
 * How deploys and secrets can fail silently or destructively, and what is tested here of it:
 * - code that is not on a protected branch is deployed, or gets a secret
 * - a secret leaves for a host, port or header nobody named, or becomes a variable that decides what runs
 * - half of a job's secrets are given
 * - a secret is stored in a log
 * - an environment without rules stands in for one that cannot be read, or that does not exist
 * - a person approves their own run
 * - a deploy that never started is shown as failed, or one nobody knows about as finished
 * Only a live run shows: one deployment per instance, a lock with one holder, a redirect without the header.
 */
import type { AdmissionRequest, PlanJob } from "@cf-ci/plan"
import type { Environment } from "@cf-ci/github"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import { describe, expect, it } from "vitest"
import { deploymentView, gateOf, secretMaterial, secretProblem, scrub } from "../src/deploy.ts"
import { Policy } from "../src/policy.ts"

const yes = { _tag: "Literal" as const, value: true }
const job = (o: Partial<PlanJob>): PlanJob => ({
  id: "p/ship" as never, effect: { _tag: "Once", lock: yes, environment: "production", requires: [] }, needs: [], when: yes, host: "sandbox", nestedContainers: false, pool: "default",
  image: { _tag: "Host" }, machine: { cpu: 1, memoryMiB: 1, diskMiB: 1 }, checkout: { _tag: "Commit", depth: 1 }, services: [], remoteCache: [], caches: [], secrets: [], env: {},
  network: { _tag: "Open" }, github: {}, privileged: false, continueOnError: false, timeoutMillis: 1, steps: [], source: { file: "ci/index.ts", line: 1 }, ...o,
})
const grant = (j: PlanJob, provenance: AdmissionRequest["provenance"] = "protected", code: AdmissionRequest["provenance"] = provenance) =>
  Effect.runPromiseExit(Policy.safe.grant({ repository: "a/b", pipeline: "p", provenance, code: { provenance: code, ref: "refs/heads/main", sha: "s" }, actor: { kind: "github", id: "x" }, event: "Push", job: j }))
const TOKEN = { _tag: "Env" as const, name: "TOKEN", as: "TOKEN" }
const restartable = { _tag: "Restartable" as const, infrastructureRetries: 2, failureRetries: 0, retryTags: [], backoffMillis: 0 }

describe("who may deploy, and what a deploy gets", () => {
  it("only protected code, defined by protected code", async () => {
    expect(Exit.isSuccess(await grant(job({})))).toBe(true)
    for (const [p, c] of [["member", "member"], ["fork", "fork"], ["protected", "member"], ["member", "protected"]] as const) expect(Exit.isFailure(await grant(job({}), p, c)), `${p} ${c}`).toBe(true)
  })
  it("secrets only for a run-once job of an environment", async () => {
    expect(Exit.isSuccess(await grant(job({ secrets: [TOKEN] })))).toBe(true)
    expect(Exit.isFailure(await grant(job({ secrets: [TOKEN], effect: restartable })))).toBe(true)
    expect(Exit.isFailure(await grant(job({ secrets: [TOKEN], effect: { _tag: "Once", lock: yes, requires: [] } })))).toBe(true)
  })
  it("no cache a test job may have written, and write access only when asked for", async () => {
    const g = await grant(job({}))
    expect(g).toMatchObject({ value: { cacheRead: [], github: { contents: "read" } } })
    expect(await grant(job({ github: { contents: "write" } }))).toMatchObject({ value: { github: { contents: "write" } } })
    expect(Exit.isFailure(await grant(job({ github: { contents: "write" }, effect: restartable })))).toBe(true)
  })
})

describe("secrets", () => {
  const injected = (host: string, header = "authorization", prefix = "Bearer ") => ({ _tag: "Injected" as const, name: "T", hosts: [host], header, prefix })
  const only = (...hosts: string[]) => ({ _tag: "Hosts" as const, hosts })
  it("a header goes only to an exact host the job is limited to", () => {
    expect(secretProblem(injected("api.x.com"), only("api.x.com"))).toBeUndefined()
    expect(secretProblem(injected("api.x.com"), { _tag: "Open" })).toBeDefined()
    expect(secretProblem(injected("api.x.com"), { _tag: "None" })).toBeDefined()
    expect(secretProblem(injected("api.x.com"), only("x.com"))).toBeDefined()
    for (const bad of ["*.x.com", "api.x.com:8443", "10.0.0.1", "localhost", "cf-ci.internal", "API.x.com", "", "x.com/"]) expect(secretProblem(injected(bad), only(bad)), bad).toBeDefined()
    expect(secretProblem({ ...injected("api.x.com"), hosts: [] }, only("api.x.com"))).toBeDefined()
  })
  it("never a header or variable that changes where a request goes or what runs", () => {
    for (const h of ["Host", "content-length", "Cookie", "x\r\ny", ""]) expect(secretProblem(injected("api.x.com", h), only("api.x.com")), h).toBeDefined()
    expect(secretProblem(injected("api.x.com", "x-key", "a\r\nb"), only("api.x.com"))).toBeDefined()
    for (const as of ["PATH", "NODE_OPTIONS", "LD_PRELOAD", "BASH_ENV", "CF_CI_URL", "A B", ""]) expect(secretProblem({ ...TOKEN, as }, { _tag: "None" }), as).toBeDefined()
  })
  it("all of them or none, for every host", () => {
    expect(secretMaterial([TOKEN, injected("a.x.com")], { TOKEN: "one" })).toBeUndefined()
    expect(secretMaterial([TOKEN, { ...injected("a.x.com"), hosts: ["a.x.com", "b.x.com"] }], { TOKEN: "one", T: "two" })).toEqual({
      env: { TOKEN: "one" }, redact: ["one", "two"],
      headers: [{ host: "a.x.com", header: "authorization", value: "Bearer two" }, { host: "b.x.com", header: "authorization", value: "Bearer two" }],
    })
  })
  it("no form of a secret is stored", () => {
    const secret = "p@ss/w0rd\"+é"
    const forms = [secret, Buffer.from(secret).toString("base64"), Buffer.from(secret).toString("base64url"), encodeURIComponent(secret), JSON.stringify(secret)]
    const out = scrub(forms.join(" "), ["short", secret])
    for (const f of forms.slice(0, 4)) expect(out).not.toContain(f)
    expect(out).not.toContain("w0rd")
    expect(scrub("abcdef123456 abcdef", ["abcdef", "abcdef123456"])).toBe("*** ***")
  })
})

describe("the gate", () => {
  const environment = (o: Partial<Environment>): Environment => ({ id: 1, name: "production", rules: [], unknownRuleTypes: [], deploymentBranchPolicy: undefined, customBranchPolicies: [], customTagPolicies: [], ...o })
  const ask = { ref: "refs/heads/main", sha: "s", kind: "push", actor: "ann", approvals: [], readyAt: 0, now: 1 }
  const reviewed = environment({ rules: [{ kind: "required_reviewers", preventSelfReview: true, reviewers: [{ type: "User", name: "ann", id: 1 }, { type: "User", name: "bo", id: 2 }] }] })
  it("what cannot be read is no, never yes", () => {
    expect(gateOf("production", { _tag: "Missing" }, ask).tag).toBe("Denied")
    expect(gateOf("production", { _tag: "Forbidden", message: "m" }, ask).tag).toBe("Denied")
    expect(gateOf("production", { _tag: "Found", environment: environment({ unknownRuleTypes: ["x"] }), branchProtected: true }, ask).tag).toBe("Denied")
    expect(gateOf("production", { _tag: "Found", environment: environment({}), branchProtected: true }, ask).tag).toBe("Allowed")
    expect(gateOf("production", { _tag: "Found", environment: environment({ deploymentBranchPolicy: { protectedBranches: true, customBranchPolicies: false } }), branchProtected: false }, ask).tag).toBe("Denied")
  })
  it("nobody approves their own run, also not behind the operator's token", () => {
    const found = { _tag: "Found" as const, environment: reviewed, branchProtected: true }
    const by = (login: string) => [{ login, at: 0, teams: [] }]
    expect(gateOf("production", found, { ...ask, approvals: by("Ann") }).tag).toBe("NeedsApproval")
    expect(gateOf("production", found, { ...ask, approvals: by("bo") }).tag).toBe("Allowed")
    expect(gateOf("production", found, { ...ask, kind: "manual", actor: "operator", approvals: by("ann") }).tag).toBe("Denied")
  })
})

it("what GitHub is shown: unknown is never finished, and never started is not failed", () => {
  const attempt = "a" as never
  expect(deploymentView({ _tag: "Unknown", attempt, since: 0 }, true)).toMatchObject({ state: "in_progress" })
  expect(deploymentView({ _tag: "Finished", status: "failure", outputs: {} }, false).state).toBe("error")
  expect(deploymentView({ _tag: "Finished", status: "cancelled", outputs: {} }, true).state).toBe("failure")
  expect(deploymentView({ _tag: "Attempting", attempt, number: 1, state: { _tag: "Intended" } }, false).state).toBe("queued")
})
