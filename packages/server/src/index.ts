import { setConfig, type Config } from "./config.ts"
import { Policy } from "./policy.ts"
import { handler } from "./worker.ts"

export { Attempt } from "./attempt.ts"
export { Hub } from "./hub.ts"
export { Run } from "./run.ts"
export { Vault } from "./vault.ts"
export { Egress } from "./worker.ts"
export { Policy } from "./policy.ts"
export { flush } from "./observability.ts"
export type { Config, Env } from "./config.ts"

/**
 * The control plane as a Worker. The operator's entry file calls this and re-exports the five classes:
 *
 *   export { Attempt, Hub, Run, Vault, Egress } from "@cf-ci/server"
 *   export default controlPlane({ repositories: ["acme/shop"] })
 */
export const controlPlane = (o: Partial<Config> & Pick<Config, "repositories">): typeof handler => {
  setConfig({ protectedBranches: ["main"], policy: Policy.safe, locationHint: "enam", maxMachines: 40, toolchain: { apt: [], run: "" }, earlyStart: true, ...o })
  return handler
}
