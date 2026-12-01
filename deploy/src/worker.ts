import { env } from "cloudflare:workers"
import { controlPlane } from "@cf-ci/server"

// "owner/name,owner/name": CF_CI_REPOSITORIES when the stack was deployed.
const repositories = (env as { readonly REPOSITORIES: string }).REPOSITORIES.split(",").map((r) => r.trim()).filter((r) => r !== "")

export { Attempt, Egress, Hub, Run } from "@cf-ci/server"
export default controlPlane({ repositories, locationHint: "apac" })
