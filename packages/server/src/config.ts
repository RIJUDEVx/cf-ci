import type { AdmissionRequest, Denied, Grant } from "@cf-ci/plan"
import type * as Effect from "effect/Effect"
import type { ComputeLoader } from "./compute.ts"

export type Provenance = AdmissionRequest["provenance"]

export interface Policy {
  readonly grant: (request: AdmissionRequest) => Effect.Effect<Grant, Denied>
  /** Which commit's `ci/` governs a pull request. */
  readonly definition: (provenance: Provenance) => "head" | "base"
}

export interface ToolchainSpec {
  readonly apt: ReadonlyArray<string>
  readonly run: string
  /** Keep Debian docs, manpages, info pages, and locales in the toolchain snapshot (default false). */
  readonly keepDocs?: boolean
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
  /** Start harmless pull-request pipelines on the push, before the synchronize arrives. False keeps the shadow rows only. */
  readonly earlyStart: boolean
  /** Extra Debian packages and a shell script for the toolchain disk every job starts on. */
  readonly toolchain: ToolchainSpec
}

/** Bindings the operator's stack provides. */
export interface Env {
  readonly HUB: DurableObjectNamespace<import("./hub.ts").Hub>
  readonly RUN: DurableObjectNamespace<import("./run.ts").Run>
  readonly ATTEMPT: DurableObjectNamespace<import("./attempt.ts").Attempt>
  readonly VAULT: DurableObjectNamespace<import("./vault.ts").Vault>
  readonly BUCKET: R2Bucket
  /** Dynamic Workers for `Job.compute`, started by a Run and given no bindings. */
  readonly LOADER: ComputeLoader
  readonly PUBLIC_URL: string
  /** Personal access token when running without a GitHub App installation. */
  readonly GITHUB_TOKEN?: string
  readonly GITHUB_APP_ID?: string
  readonly GITHUB_APP_KEY?: string
  readonly GITHUB_WEBHOOK_SECRET?: string
  readonly SIGNING_KEY: string
  readonly OPERATOR_TOKEN: string
  /** 32 random bytes, base64. Losing it loses every stored secret. */
  readonly VAULT_KEK: string
  /** Gigabytes of file-cache plus Turborepo objects kept per repository. Optional: unset means the default in `cacheLimitBytes`. */
  readonly CACHE_LIMIT_GB?: string
  /** Webhook URLs for run/job notifications. Optional. */
  readonly NOTIFY_WEBHOOKS?: string
  /** Set to "1" or "true" to keep Debian docs and manpages in the toolchain snapshot. Optional. */
  readonly TOOLCHAIN_KEEP_DOCS?: string
}

/** Whether the toolchain snapshot keeps Debian docs/manpages (`toolchain.keepDocs` or `TOOLCHAIN_KEEP_DOCS`). */
export const toolchainKeepDocs = (env?: Pick<Env, "TOOLCHAIN_KEEP_DOCS">, tc: Pick<ToolchainSpec, "keepDocs"> = config().toolchain): boolean => {
  if (tc.keepDocs === true) return true
  const raw = env?.TOOLCHAIN_KEEP_DOCS?.trim().toLowerCase()
  return raw === "1" || raw === "true" || raw === "yes"
}

/** Per-repository cache cap in bytes, from `CF_CI_CACHE_LIMIT_GB` (gigabytes, default 10). Unset, empty and unparsable all mean the default: a misread limit must never evict everything or nothing. */
export const cacheLimitBytes = (env: Env): number => {
  const gb = Number(env.CACHE_LIMIT_GB ?? "")
  return Number.isFinite(gb) && gb > 0 ? Math.floor(gb * 1024 ** 3) : 10 * 1024 ** 3
}

let current: Config | undefined
/** Set once when the Worker's module loads; every Durable Object class in the same module reads it. */
export const setConfig = (config: Config): void => { current = config }
export const config = (): Config => {
  if (current === undefined) throw new Error("cf-ci: controlPlane(config) was not called")
  return current
}
