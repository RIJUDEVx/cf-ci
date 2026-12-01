import { runner, home } from "./generated/assets.ts"

/** Built by `pnpm build`: the runner bundle, and the packages the plan evaluator bundles against. */
export const assets: { readonly runner: string; readonly runnerDigest: string; readonly home: string; readonly homeDigest: string } = {
  runner: runner.body, runnerDigest: runner.sha256, home: home.body, homeDigest: home.sha256,
}
