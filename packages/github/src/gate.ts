import type { Environment } from "./environments.ts"

/**
 * Pure environment gate. The control plane calls this with the live GitHub
 * environment (see `./environments.ts`) before creating a deployment. Order
 * follows the rationale: branch policy first, then reviewers (with
 * prevent-self-review), then the wait timer. GitHub semantics:
 * - ONE approving reviewer from the required list is enough.
 * - prevent-self-review discards approvals from the run's actor.
 * - The wait timer counts from when the job became ready (`readyAt`); without
 *   it the timer counts from now (fail closed: the full wait applies).
 * - `protected_branches` admits only a branch ref on a protected branch.
 *   Custom policies match the branch or tag name with GitHub's fnmatch-like
 *   rules: `*` matches any run of characters except `/`, `?` one non-`/`
 *   character. Tags never satisfy `protected_branches`.
 * - Any unknown protection rule kind denies: a rule we cannot read is a rule
 *   we cannot enforce.
 *
 * Pure: no clock, no I/O. `now` and `readyAt` are epoch milliseconds.
 */

export interface GateApproval {
  readonly login: string
  /** Epoch milliseconds the approval was given. Approvals from the future never count. */
  readonly at: number
  /** Team slugs the approver belongs to (from the team-membership check). */
  readonly teams: ReadonlyArray<string>
}

export interface GateInput {
  /** `refs/heads/<branch>`, `refs/tags/<tag>`, or a bare ref from a deployment event. */
  readonly ref: string
  readonly sha: string
  /** Whether the branch ref is protected (from the branch/ruleset check). */
  readonly branchProtected: boolean
  /** Login that triggered the run. Their own approvals never count when prevent-self-review holds. */
  readonly actor: string
  readonly approvals: ReadonlyArray<GateApproval>
  /** When the job became ready (wait timer starts here). Defaults to `now`. */
  readonly readyAt?: number
  readonly now: number
}

export type GateResult =
  | { readonly tag: "Allowed" }
  | { readonly tag: "NeedsApproval"; readonly reviewers: ReadonlyArray<string>; readonly remaining: number; readonly selfReviewBlocked: boolean }
  | { readonly tag: "WaitUntil"; readonly at: number }
  | { readonly tag: "Denied"; readonly reason: string }

/** `*` matches any run of non-`/`, `?` one non-`/`, everything else literally. Full-string match. */
export const branchPatternMatches = (pattern: string, name: string): boolean => {
  let regex = "^"
  for (const char of pattern) {
    if (char === "*") regex += "[^/]*"
    else if (char === "?") regex += "[^/]"
    else regex += char.replace(/[.*+?^${}()|[\]\\]/, "\\$&")
  }
  regex += "$"
  return new RegExp(regex).test(name)
}

const splitRef = (ref: string): { readonly kind: "branch" | "tag" | "other"; readonly name: string } => {
  if (ref.startsWith("refs/heads/")) return { kind: "branch", name: ref.slice("refs/heads/".length) }
  if (ref.startsWith("refs/tags/")) return { kind: "tag", name: ref.slice("refs/tags/".length) }
  return { kind: "other", name: ref }
}

/** GitHub logins are case-insensitive. */
const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

export const environmentGate = (environment: Environment, input: GateInput): GateResult => {
  if (environment.unknownRuleTypes.length > 0) {
    return { tag: "Denied", reason: `unknown protection rule kinds: ${[...environment.unknownRuleTypes].sort().join(", ")}` }
  }

  const policy = environment.deploymentBranchPolicy
  if (policy !== undefined) {
    const { kind, name } = splitRef(input.ref)
    if (kind === "other" || name === "") {
      return { tag: "Denied", reason: `ref ${input.ref} is not a branch or tag` }
    }
    if (kind === "tag") {
      // Tags are never "protected branches"; only an explicit tag pattern admits them.
      if (!environment.customTagPolicies.some((p) => branchPatternMatches(p, name))) {
        return { tag: "Denied", reason: `tag ${name} matches no deployment policy` }
      }
    } else if (policy.protectedBranches) {
      if (!input.branchProtected) return { tag: "Denied", reason: `branch ${name} is not protected` }
    } else if (policy.customBranchPolicies) {
      if (!environment.customBranchPolicies.some((p) => branchPatternMatches(p, name))) {
        return { tag: "Denied", reason: `branch ${name} matches no deployment policy` }
      }
    }
    // Both flags false: the policy restricts nothing.
  }

  let required: Environment["rules"][number] | undefined
  let waitMinutes: number | undefined
  for (const rule of environment.rules) {
    if (rule.kind === "required_reviewers") required = rule
    else if (rule.kind === "wait_timer") waitMinutes = rule.minutes
  }

  if (required !== undefined && required.kind === "required_reviewers") {
    const preventSelf = required.preventSelfReview
    let selfBlocked = false
    const satisfied = input.approvals.some((approval) => {
      if (approval.at > input.now) return false
      if (same(approval.login, input.actor) && preventSelf) {
        // It would have counted without prevent-self-review.
        if (
          required.kind === "required_reviewers" &&
          (required.reviewers.some((r) => r.type === "User" && same(r.name, approval.login)) ||
            required.reviewers.some((r) => r.type === "Team" && approval.teams.includes(r.name)))
        ) {
          selfBlocked = true
        }
        return false
      }
      return required.kind === "required_reviewers" &&
        (required.reviewers.some((r) => r.type === "User" && same(r.name, approval.login)) ||
          required.reviewers.some((r) => r.type === "Team" && approval.teams.includes(r.name)))
    })
    if (!satisfied) {
      return {
        tag: "NeedsApproval",
        reviewers: required.reviewers.map((r) => r.name),
        remaining: 1,
        selfReviewBlocked: selfBlocked,
      }
    }
  }

  if (waitMinutes !== undefined && waitMinutes > 0) {
    const readyAt = input.readyAt ?? input.now
    const at = readyAt + waitMinutes * 60_000
    if (input.now < at) return { tag: "WaitUntil", at }
  }

  return { tag: "Allowed" }
}
