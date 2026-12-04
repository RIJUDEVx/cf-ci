import { env } from "cloudflare:workers"
import { controlPlane } from "@cf-ci/server"

// Comma-separated: CF_CI_REPOSITORIES and CF_CI_TOOLCHAIN_APT when the stack was deployed.
const list = (text: string): ReadonlyArray<string> => text.split(",").map((r) => r.trim()).filter((r) => r !== "")
const flag = (text?: string): boolean => {
  const raw = text?.trim().toLowerCase()
  return raw === "1" || raw === "true" || raw === "yes"
}
const { REPOSITORIES, TOOLCHAIN_APT, TOOLCHAIN_KEEP_DOCS } = env as {
  readonly REPOSITORIES: string
  readonly TOOLCHAIN_APT: string
  readonly TOOLCHAIN_KEEP_DOCS?: string
}

export { Attempt, Egress, Hub, Run, Vault } from "@cf-ci/server"
export default controlPlane({
  repositories: list(REPOSITORIES),
  locationHint: "apac",
  toolchain: { apt: list(TOOLCHAIN_APT), run: "", keepDocs: flag(TOOLCHAIN_KEEP_DOCS) },
})
