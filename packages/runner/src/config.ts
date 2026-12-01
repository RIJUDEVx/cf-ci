import { Exit, EXIT } from "./exit.ts"

export interface Config {
  /** Control-plane base URL; `/claim`, `/evaluate/claim` and `/sync` are appended. */
  readonly url: string
  readonly claimToken: string
  /** Where steps run, and where an evaluation checks out. Default `/workspace`. */
  readonly workdir: string
  /** Scratch directory for the event spool and archives. Default: a fresh temp directory, removed on exit. */
  readonly spoolDir: string | undefined
  /** Optional: a bundle file for Program steps, instead of downloading the planned one. Still verified by digest. */
  readonly bundle: string | undefined
  /** Optional: write peak-memory and spool counters here on exit (used by the tests). */
  readonly statsFile: string | undefined
  /** `job` (default) runs a claimed job. `evaluate` evaluates a commit and posts its plan. */
  readonly mode: "job" | "evaluate"
  /** Where `effect`, `@cf-ci/pipeline`, `@cf-ci/plan` and `@effect/platform-node` resolve from when a bundle is built. Default `/opt/cf-ci`. */
  readonly home: string
}

export function readConfig(env: NodeJS.ProcessEnv): Config {
  const url = env["CF_CI_URL"]
  const claimToken = env["CF_CI_CLAIM_TOKEN"]
  if (!url || !claimToken) throw new Exit(EXIT.config, "CF_CI_URL and CF_CI_CLAIM_TOKEN are required")
  const mode = env["CF_CI_MODE"] || "job"
  if (mode !== "job" && mode !== "evaluate") throw new Exit(EXIT.config, `CF_CI_MODE must be "job" or "evaluate", not "${mode}"`)
  return {
    url: url.replace(/\/+$/, ""),
    claimToken,
    workdir: env["CF_CI_WORKDIR"] || "/workspace",
    spoolDir: env["CF_CI_SPOOL"] || undefined,
    bundle: env["CF_CI_BUNDLE"] || undefined,
    statsFile: env["CF_CI_STATS_FILE"] || undefined,
    mode,
    home: env["CF_CI_HOME"] || "/opt/cf-ci",
  }
}
