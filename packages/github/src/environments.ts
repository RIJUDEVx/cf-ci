import * as Schema from "effect/Schema"

/**
 * Deployment environments: the GitHub-side gate for `Job.once`. The control
 * plane reads the environment live and enforces it itself (branch policy,
 * reviewers, prevent-self-review, wait timer; see `./gate.ts`), then calls
 * `createDeployment` with `required_contexts` and `auto_merge: false`.
 *
 * Shapes follow `GET /repos/{owner}/{repo}/environments/{name}`: protection
 * rules carry only a `type` plus the fields of their kind, and
 * `deployment_branch_policy` says which pattern list matters. Custom branch
 * name patterns come from `GET .../deployment-branch-policies`. Rule kinds we
 * do not know are kept as `unknown` so the gate can fail closed.
 */

export interface EnvironmentReviewer {
  readonly type: "User" | "Team"
  /** Login for a user reviewer, slug for a team reviewer. */
  readonly name: string
  readonly id: number
}

export type EnvironmentProtectionRule =
  | { readonly kind: "required_reviewers"; readonly reviewers: ReadonlyArray<EnvironmentReviewer>; readonly preventSelfReview: boolean }
  | { readonly kind: "wait_timer"; readonly minutes: number }
  | { readonly kind: "branch_policy" }
  | { readonly kind: "unknown"; readonly ruleType: string }

export interface DeploymentBranchPolicy {
  readonly protectedBranches: boolean
  readonly customBranchPolicies: boolean
}

export interface Environment {
  readonly id: number
  readonly name: string
  readonly rules: ReadonlyArray<EnvironmentProtectionRule>
  /** Rule `type` strings we do not recognise. Non-empty means the gate must deny. */
  readonly unknownRuleTypes: ReadonlyArray<string>
  readonly deploymentBranchPolicy: DeploymentBranchPolicy | undefined
  /** Name patterns from the deployment-branch-policies API (`*` does not cross `/`). */
  readonly customBranchPolicies: ReadonlyArray<string>
  /**
   * Patterns matched against tag names: the entries of the same list whose `type` is "tag".
   * Empty denies every tag whenever a policy is present.
   */
  readonly customTagPolicies: ReadonlyArray<string>
}

export interface EnvironmentVariable {
  readonly name: string
  readonly value: string
  readonly createdAt: string
  readonly updatedAt: string
}

/** An environment secret as GitHub returns it: names and dates only, never a value. */
export interface EnvironmentSecretName {
  readonly name: string
  readonly createdAt: string
  readonly updatedAt: string
}

// ---- Wire shapes: only the fields we use. Unknown rule kinds decode fine; their `type` is kept.

const ReviewerUser = Schema.Struct({
  login: Schema.String,
  id: Schema.Number,
})

const ReviewerTeam = Schema.Struct({
  slug: Schema.String,
  id: Schema.Number,
})

const ReviewerEntry = Schema.Struct({
  type: Schema.Literals(["User", "Team"]),
  reviewer: Schema.Union([ReviewerUser, ReviewerTeam]),
})

const ProtectionRule = Schema.Struct({
  id: Schema.Number,
  node_id: Schema.String,
  type: Schema.String,
  wait_timer: Schema.optionalKey(Schema.Number),
  prevent_self_review: Schema.optionalKey(Schema.Boolean),
  reviewers: Schema.optionalKey(Schema.Array(ReviewerEntry)),
})

const BranchPolicyWire = Schema.Union([
  Schema.Struct({ protected_branches: Schema.Boolean, custom_branch_policies: Schema.Boolean }),
  Schema.Null,
])

export const EnvironmentReply = Schema.Struct({
  id: Schema.Number,
  name: Schema.String,
  protection_rules: Schema.Array(ProtectionRule),
  deployment_branch_policy: BranchPolicyWire,
})

export const BranchPoliciesReply = Schema.Struct({
  total_count: Schema.Number,
  branch_policies: Schema.Array(Schema.Struct({ id: Schema.Number, name: Schema.String, type: Schema.optionalKey(Schema.String) })),
})

/** Rules enforced by another GitHub App. `GET environment` does not list them, so they are asked for. */
export const CustomRulesReply = Schema.Struct({
  total_count: Schema.Number,
  custom_deployment_protection_rules: Schema.Array(Schema.Struct({
    enabled: Schema.Boolean,
    app: Schema.Struct({ slug: Schema.String }),
  })),
})

export const EnvironmentVariablesReply = Schema.Struct({
  total_count: Schema.Number,
  variables: Schema.Array(Schema.Struct({
    name: Schema.String,
    value: Schema.String,
    created_at: Schema.String,
    updated_at: Schema.String,
  })),
})

export const EnvironmentSecretsReply = Schema.Struct({
  total_count: Schema.Number,
  secrets: Schema.Array(Schema.Struct({
    name: Schema.String,
    created_at: Schema.String,
    updated_at: Schema.String,
  })),
})

export const RepositoryVariablesReply = EnvironmentVariablesReply

const KNOWN_ENV_RULE_TYPES: ReadonlySet<string> = new Set(["required_reviewers", "wait_timer", "branch_policy"])

/** Normalizes one `GET environment` reply. Never throws: unknown rule kinds are kept, not dropped. */
export const decodeEnvironment = (
  reply: typeof EnvironmentReply.Type,
  customBranchPolicies: ReadonlyArray<string>,
  customTagPolicies: ReadonlyArray<string> = [],
  customRules: ReadonlyArray<string> = [],
): Environment => {
  const rules: Array<EnvironmentProtectionRule> = []
  const unknown: Array<string> = customRules.map((slug) => `custom:${slug}`)
  for (const rule of reply.protection_rules) {
    if (!KNOWN_ENV_RULE_TYPES.has(rule.type)) {
      rules.push({ kind: "unknown", ruleType: rule.type })
      unknown.push(rule.type)
      continue
    }
    if (rule.type === "required_reviewers") {
      const reviewers: Array<EnvironmentReviewer> = []
      for (const r of rule.reviewers ?? []) {
        if (r.type === "User" && "login" in r.reviewer) {
          reviewers.push({ type: "User", name: r.reviewer.login, id: r.reviewer.id })
        } else if (r.type === "Team" && "slug" in r.reviewer) {
          reviewers.push({ type: "Team", name: r.reviewer.slug, id: r.reviewer.id })
        }
      }
      rules.push({
        kind: "required_reviewers",
        reviewers,
        preventSelfReview: rule.prevent_self_review ?? false,
      })
    } else if (rule.type === "wait_timer") {
      rules.push({ kind: "wait_timer", minutes: rule.wait_timer ?? 0 })
    } else {
      rules.push({ kind: "branch_policy" })
    }
  }
  return {
    id: reply.id,
    name: reply.name,
    rules,
    unknownRuleTypes: [...new Set(unknown)],
    deploymentBranchPolicy: reply.deployment_branch_policy === null
      ? undefined
      : {
        protectedBranches: reply.deployment_branch_policy.protected_branches,
        customBranchPolicies: reply.deployment_branch_policy.custom_branch_policies,
      },
    customBranchPolicies: [...customBranchPolicies],
    customTagPolicies: [...customTagPolicies],
  }
}

/** Reviewer display names: logins for users, slugs for teams. */
export const reviewerNames = (reviewers: ReadonlyArray<EnvironmentReviewer>): ReadonlyArray<string> =>
  reviewers.map((r) => r.name)
