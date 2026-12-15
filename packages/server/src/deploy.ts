import type { InstanceKey, PlanJob, PlanSecret } from "@cf-ci/plan"
import { environmentGate, type Environment, type GateApproval, type GateResult } from "@cf-ci/github"
import type { InstanceState } from "@cf-ci/plan"

/** Pure decisions about deploys and secrets: no clock, no I/O. The Run, the Hub and the policy do what these say. */

// ── Secrets ──────────────────────────────────────────────────────────────────

const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/
const HEADER = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const NEVER = new Set(["host", "content-length", "transfer-encoding", "connection", "upgrade", "cookie", "expect", "te", "trailer"])
/** A process that could choose these would choose what runs, or undo what cf-ci set. */
const RESERVED = /^(CF_CI_.*|GITHUB_.*|PATH|HOME|NODE_OPTIONS|BASH_ENV|ENV|LD_.*|DYLD_.*)$/

/** Why a secret may not be given the way the job asks, or undefined. */
export const secretProblem = (s: typeof PlanSecret.Type, network: PlanJob["network"]): string | undefined => {
  if (s._tag === "Env") return /^[A-Za-z_][A-Za-z0-9_]*$/.test(s.as) && !RESERVED.test(s.as) ? undefined : `${s.as} is not a variable a secret may be put in`
  if (!HEADER.test(s.header) || NEVER.has(s.header.toLowerCase())) return `${s.header} is not a header a secret may be put in`
  if (s.prefix.length > 32 || !/^[ -~]*$/.test(s.prefix)) return "its prefix is not short printable text"
  if (s.hosts.length === 0) return "it names no host"
  for (const h of s.hosts) {
    if (!HOSTNAME.test(h) || h.endsWith(".internal")) return `${h} is not an exact host name`
    // The header is added on the way out, and only a host the job is limited to passes that way.
    if (network._tag !== "Hosts" || !network.hosts.includes(h)) return `it is added to requests for ${h}, so the job's network has to be Network.hosts("${h}")`
  }
  return undefined
}

export interface SecretMaterial {
  readonly env: Readonly<Record<string, string>>
  readonly headers: ReadonlyArray<{ readonly host: string; readonly header: string; readonly value: string }>
  readonly redact: ReadonlyArray<string>
}
export const NO_SECRETS: SecretMaterial = { env: {}, headers: [], redact: [] }

/** Undefined when a value is missing: never a job with half of its secrets. */
export const secretMaterial = (secrets: ReadonlyArray<typeof PlanSecret.Type>, values: Readonly<Record<string, string>>): SecretMaterial | undefined => {
  const env: Record<string, string> = {}
  const headers: Array<SecretMaterial["headers"][number]> = []
  for (const s of secrets) {
    const value = values[s.name]
    if (value === undefined) return undefined
    if (s._tag === "Env") env[s.as] = value
    else for (const host of s.hosts) headers.push({ host, header: s.header, value: `${s.prefix}${value}` })
  }
  return { env, headers, redact: [...new Set(Object.values(values))] }
}

/** The runner redacts first. This is the second wall: nothing it let through in one piece is stored. */
export const scrub = (text: string, secrets: ReadonlyArray<string>): string => {
  let out = text
  for (const value of [...secrets].sort((a, b) => b.length - a.length)) {
    if (value.length < 6) continue
    const bytes = new TextEncoder().encode(value)
    const base64 = btoa(String.fromCharCode(...bytes))
    for (const form of [value, base64, base64.replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", ""), encodeURIComponent(value), JSON.stringify(value).slice(1, -1)]) out = out.replaceAll(form, "***")
  }
  return out
}

// ── The environment gate ─────────────────────────────────────────────────────

/** What the Hub found out about an environment. Anything it could not find out is thrown, and asked again. */
export type EnvironmentFacts =
  | { readonly _tag: "Found"; readonly environment: Environment; readonly branchProtected: boolean }
  | { readonly _tag: "Missing" }
  | { readonly _tag: "Forbidden"; readonly message: string }

export const gateOf = (name: string, facts: EnvironmentFacts, o: {
  readonly ref: string; readonly sha: string; readonly kind: string; readonly actor: string
  readonly approvals: ReadonlyArray<GateApproval>; readonly readyAt: number; readonly now: number
}): GateResult => {
  // GitHub would create it, without rules.
  if (facts._tag === "Missing") return { tag: "Denied", reason: `environment ${name} does not exist on GitHub` }
  if (facts._tag === "Forbidden") return { tag: "Denied", reason: `the GitHub token may not read environment ${name}: ${facts.message}` }
  // Nobody can tell which person is behind the operator's token, so it cannot be told that they did not approve their own run.
  const selfReview = facts.environment.rules.some((r) => r.kind === "required_reviewers" && r.preventSelfReview)
  if (selfReview && o.kind === "manual") return { tag: "Denied", reason: `environment ${name} forbids approving one's own run, and a run started by the operator has no GitHub user: push, or create a deployment` }
  return environmentGate(facts.environment, { ref: o.ref, sha: o.sha, branchProtected: facts.branchProtected, actor: o.actor, approvals: o.approvals, readyAt: o.readyAt, now: o.now })
}

// ── Deployments ──────────────────────────────────────────────────────────────

export interface DeploymentView { readonly state: "queued" | "in_progress" | "success" | "failure" | "error"; readonly description: string }
/** What GitHub should show for an instance. A projection: it is compared with what was last posted, never queued. */
export const deploymentView = (s: InstanceState, claimed: boolean): DeploymentView => {
  if (s._tag === "Unknown") return { state: "in_progress", description: "unknown: needs a person" }
  if (s._tag === "Attempting") return s.state._tag === "Claimed" || s.state._tag === "Reported" ? { state: "in_progress", description: "running" } : { state: "queued", description: "starting" }
  if (s._tag !== "Finished") return { state: "queued", description: "waiting" }
  if (s.status === "success") return { state: "success", description: "succeeded" }
  return claimed ? { state: "failure", description: s.status } : { state: "error", description: `${s.status} before it started` }
}

export const httpsUrl = (url: unknown): string | undefined => {
  if (typeof url !== "string") return undefined
  try { return new URL(url).protocol === "https:" ? url : undefined } catch { return undefined }
}

/** A job's instance as the key of things kept about it. */
export const about = (what: string, i: InstanceKey): string => `${what}:${JSON.stringify([i.job, i.key])}`
