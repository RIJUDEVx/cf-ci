import { describe, expect, it } from "vitest"
import { branchPatternMatches, environmentGate, type GateInput } from "../src/gate.ts"
import type { Environment } from "../src/environments.ts"

const base: Environment = {
  id: 1,
  name: "production",
  rules: [],
  unknownRuleTypes: [],
  deploymentBranchPolicy: undefined,
  customBranchPolicies: [],
  customTagPolicies: [],
}

const input: GateInput = {
  ref: "refs/heads/main",
  sha: "a".repeat(40),
  branchProtected: true,
  actor: "octocat",
  approvals: [],
  now: 1_000_000,
}

describe("branchPatternMatches", () => {
  it.each([
    ["main", "main", true],
    ["release/*", "release/1.0", true],
    // `*` does not cross `/`: a nested path is not a release branch.
    ["release/*", "release/1/0", false],
    ["*", "main", true],
    ["*", "a/b", false],
    ["v?", "v1", true],
    ["v?", "v12", false],
    ["*.js", "a.js", true],
    ["[abc]", "[abc]", true],
  ])("pattern %j vs %j -> %j", (pattern, name, expected) => {
    expect(branchPatternMatches(pattern, name)).toBe(expected)
  })
})

describe("environmentGate", () => {
  it("allows when there are no rules at all", () => {
    expect(environmentGate(base, input)).toEqual({ tag: "Allowed" })
  })

  it("denies on unknown rule kinds, naming them, even when everything else passes", () => {
    const env: Environment = {
      ...base,
      rules: [{ kind: "unknown", ruleType: "future_rule_kind" }],
      unknownRuleTypes: ["future_rule_kind"],
    }
    expect(environmentGate(env, input)).toEqual({
      tag: "Denied",
      reason: "unknown protection rule kinds: future_rule_kind",
    })
  })

  it("protected_branches admits a protected branch and denies an unprotected one", () => {
    const env: Environment = { ...base, deploymentBranchPolicy: { protectedBranches: true, customBranchPolicies: false } }
    expect(environmentGate(env, input)).toEqual({ tag: "Allowed" })
    expect(environmentGate(env, { ...input, branchProtected: false })).toEqual({
      tag: "Denied",
      reason: "branch main is not protected",
    })
  })

  it("protected_branches never admits a tag", () => {
    const env: Environment = { ...base, deploymentBranchPolicy: { protectedBranches: true, customBranchPolicies: false } }
    expect(environmentGate(env, { ...input, ref: "refs/tags/v1.0.0" })).toMatchObject({ tag: "Denied" })
  })

  it("custom policies match branch names without crossing segments", () => {
    const env: Environment = {
      ...base,
      deploymentBranchPolicy: { protectedBranches: false, customBranchPolicies: true },
      customBranchPolicies: ["release/*"],
    }
    expect(environmentGate(env, { ...input, ref: "refs/heads/release/2.0" })).toEqual({ tag: "Allowed" })
    expect(environmentGate(env, { ...input, ref: "refs/heads/release/2/0" })).toMatchObject({ tag: "Denied" })
    expect(environmentGate(env, { ...input, ref: "refs/heads/main" })).toMatchObject({ tag: "Denied" })
  })

  it("custom tag policies admit tags, and tags are denied without one", () => {
    const env: Environment = {
      ...base,
      deploymentBranchPolicy: { protectedBranches: false, customBranchPolicies: true },
      customBranchPolicies: ["release/*"],
      customTagPolicies: ["v*"],
    }
    expect(environmentGate(env, { ...input, ref: "refs/tags/v1.0.0" })).toEqual({ tag: "Allowed" })
    expect(environmentGate({ ...env, customTagPolicies: [] }, { ...input, ref: "refs/tags/v1.0.0" })).toMatchObject({
      tag: "Denied",
    })
  })

  it("a non-branch non-tag ref is denied when a policy is present", () => {
    const env: Environment = { ...base, deploymentBranchPolicy: { protectedBranches: true, customBranchPolicies: false } }
    expect(environmentGate(env, { ...input, ref: "refs/pull/42/head" })).toMatchObject({ tag: "Denied" })
  })

  it("one approval from the list is enough; strangers do not count", () => {
    const env: Environment = {
      ...base,
      rules: [{ kind: "required_reviewers", reviewers: [{ type: "User", name: "monalisa", id: 1 }], preventSelfReview: false }],
    }
    expect(environmentGate(env, input)).toMatchObject({ tag: "NeedsApproval", remaining: 1 })
    const denied = environmentGate(env, { ...input, approvals: [{ login: "stranger", at: 1_000_000, teams: [] }] })
    expect(denied).toMatchObject({ tag: "NeedsApproval" })
    expect(environmentGate(env, { ...input, approvals: [{ login: "monalisa", at: 999_999, teams: [] }] })).toEqual({
      tag: "Allowed",
    })
  })

  it("a team approval counts through membership", () => {
    const env: Environment = {
      ...base,
      rules: [{ kind: "required_reviewers", reviewers: [{ type: "Team", name: "shippers", id: 7 }], preventSelfReview: false }],
    }
    const allowed = environmentGate(env, { ...input, approvals: [{ login: "octocat", at: 999_999, teams: ["shippers"] }] })
    expect(allowed).toEqual({ tag: "Allowed" })
    const denied = environmentGate(env, { ...input, approvals: [{ login: "octocat", at: 999_999, teams: ["other"] }] })
    expect(denied).toMatchObject({ tag: "NeedsApproval" })
  })

  it("prevent-self-review blocks the actor and says so", () => {
    const env: Environment = {
      ...base,
      rules: [{ kind: "required_reviewers", reviewers: [{ type: "User", name: "octocat", id: 7 }], preventSelfReview: true }],
    }
    expect(environmentGate(env, { ...input, approvals: [{ login: "octocat", at: 999_999, teams: [] }] })).toEqual({
      tag: "NeedsApproval",
      reviewers: ["octocat"],
      remaining: 1,
      selfReviewBlocked: true,
    })
  })

  it("a future approval never counts", () => {
    const env: Environment = {
      ...base,
      rules: [{ kind: "required_reviewers", reviewers: [{ type: "User", name: "monalisa", id: 1 }], preventSelfReview: false }],
    }
    expect(
      environmentGate(env, { ...input, approvals: [{ login: "monalisa", at: 1_000_001, teams: [] }] }),
    ).toMatchObject({ tag: "NeedsApproval", selfReviewBlocked: false })
  })

  it("the wait timer counts from when the job became ready", () => {
    const env: Environment = { ...base, rules: [{ kind: "wait_timer", minutes: 30 }] }
    expect(environmentGate(env, { ...input, readyAt: 0 })).toEqual({ tag: "WaitUntil", at: 1_800_000 })
    expect(environmentGate(env, { ...input, readyAt: 0, now: 1_800_000 })).toEqual({ tag: "Allowed" })
  })

  it("branch policy is checked before reviewers", () => {
    // An unprotected branch with a valid approval is still denied: policy first.
    const env: Environment = {
      ...base,
      deploymentBranchPolicy: { protectedBranches: true, customBranchPolicies: false },
      rules: [{ kind: "required_reviewers", reviewers: [{ type: "User", name: "monalisa", id: 1 }], preventSelfReview: false }],
    }
    expect(
      environmentGate(env, { ...input, branchProtected: false, approvals: [{ login: "monalisa", at: 1, teams: [] }] }),
    ).toMatchObject({ tag: "Denied" })
  })
})
