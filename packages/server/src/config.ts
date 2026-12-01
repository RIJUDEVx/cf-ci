import type { AdmissionRequest, Denied, Grant } from "@cf-ci/plan"
import type * as Effect from "effect/Effect"

export type Provenance = AdmissionRequest["provenance"]

export interface Policy {
  readonly grant: (request: AdmissionRequest) => Effect.Effect<Grant, Denied>
  /** Which commit's `ci/` governs a pull request. */
  readonly definition: (provenance: Provenance) => "head" | "base"
}

export interface Config {
  /** "owner/name". Deliveries for any other repository are dropped. */
  readonly repositories: ReadonlyArray<string>
  readonly protectedBranches: ReadonlyArray<string>
  readonly policy: Policy
  /** Every Durable Object is created here, so restores land where snapshots are warm. */
  readonly locationHint: DurableObjectLocationHint
  /** Most machines at once, of every kind. A launch over it waits and retries. The cap on spend. */
  readonly maxMachines: number
  /** Extra Debian packages and a shell script for the toolchain disk every job starts on. */
  readonly toolchain: { readonly apt: ReadonlyArray<string>; readonly run: string }
}

/** Bindings the operator's stack provides. */
export interface Env {
  readonly HUB: DurableObjectNamespace<import("./hub.ts").Hub>
  readonly RUN: DurableObjectNamespace<import("./run.ts").Run>
  readonly ATTEMPT: DurableObjectNamespace<import("./attempt.ts").Attempt>
  readonly BUCKET: R2Bucket
  readonly PUBLIC_URL: string
  readonly GITHUB_APP_ID: string
  readonly GITHUB_APP_KEY: string
  readonly GITHUB_WEBHOOK_SECRET: string
  readonly SIGNING_KEY: string
  readonly OPERATOR_TOKEN: string
}

let current: Config | undefined
/** Set once when the Worker's module loads; every Durable Object class in the same module reads it. */
export const setConfig = (config: Config): void => { current = config }
export const config = (): Config => {
  if (current === undefined) throw new Error("cf-ci: controlPlane(config) was not called")
  return current
}
