import * as Schema from "effect/Schema"

/**
 * Deployments: the `Job.once` handle on GitHub. The control plane creates one
 * deployment per run-once job (never a second: a retry after a lost reply
 * lists by sha+environment and reuses the one carrying our payload), posts
 * `queued`/`in_progress`/`success`/`failure`/`error` statuses with log and
 * environment URLs, and ignores the echoed `deployment` webhook for its own
 * payloads. Anyone else's deployment fires `Trigger.deployment`.
 */

export type DeploymentState = "queued" | "in_progress" | "success" | "failure" | "error" | "inactive"

export interface DeploymentKey {
  readonly run: string
  readonly job: string
  /** The instance: matrix elements of one job deploy separately. Empty for a job without a matrix. */
  readonly key: string
}

/** Every deployment we create carries this payload, so the echo can be recognised and a lost reply retried safely. */
export const deploymentPayload = (key: DeploymentKey): { readonly cfci: DeploymentKey } => ({ cfci: key })

/** True when this is one of ours: the payload carries our `cfci` marker object. */
export const isOwnDeployment = (payload: unknown): payload is { readonly cfci: unknown } => {
  if (typeof payload !== "object" || payload === null) return false
  if (Array.isArray(payload)) return false
  return "cfci" in payload && typeof (payload as { readonly cfci?: unknown }).cfci === "object" &&
    (payload as { readonly cfci?: unknown }).cfci !== null
}

/** True when the payload carries exactly this run, job and instance. */
export const isSameDeployment = (payload: unknown, key: DeploymentKey): boolean => {
  if (!isOwnDeployment(payload)) return false
  const cfci = payload.cfci as { readonly run?: unknown; readonly job?: unknown; readonly key?: unknown }
  return cfci.run === key.run && cfci.job === key.job && cfci.key === key.key
}

export interface DeploymentInput {
  /** A branch, tag, or SHA. Pass the commit SHA: GitHub cannot create a deployment for a commit it does not have. */
  readonly ref: string
  readonly environment: string
  /** Commit status contexts that must be green. Empty means none; GitHub remains the judge of "checks passed". */
  readonly requiredContexts: ReadonlyArray<string>
  readonly key: DeploymentKey
  readonly description?: string
  readonly task?: string
  readonly transientEnvironment?: boolean
  readonly productionEnvironment?: boolean
}

export interface DeploymentStatusInput {
  readonly state: DeploymentState
  readonly description?: string
  /** Full URL to the deployment output. */
  readonly logUrl?: string
  /** Full URL of the deployed environment. */
  readonly environmentUrl?: string
  /** When false, earlier deployments for this environment stay active. */
  readonly autoInactive?: boolean
}

export interface DeploymentSummary {
  readonly id: number
  readonly sha: string
  readonly ref: string
  readonly environment: string
  readonly payload: unknown
  readonly creator: string | undefined
  readonly createdAt: string
}

export const DeploymentCreated = Schema.Struct({ id: Schema.Number })

const DeploymentWire = Schema.Struct({
  id: Schema.Number,
  sha: Schema.String,
  ref: Schema.String,
  environment: Schema.String,
  payload: Schema.Unknown,
  creator: Schema.NullOr(Schema.Struct({ login: Schema.String })),
  created_at: Schema.String,
})

export const DeploymentsReply = Schema.Array(DeploymentWire)

/** Newest first: the first entry carrying our run+job is the one a lost reply should reuse. */
export const findOwnDeployment = (
  deployments: ReadonlyArray<DeploymentSummary>,
  key: DeploymentKey,
): DeploymentSummary | undefined => deployments.find((d) => isSameDeployment(d.payload, key))

export const toDeploymentSummary = (wire: typeof DeploymentWire.Type): DeploymentSummary => ({
  id: wire.id,
  sha: wire.sha,
  ref: wire.ref,
  environment: wire.environment,
  payload: wire.payload,
  creator: wire.creator?.login,
  createdAt: wire.created_at,
})
