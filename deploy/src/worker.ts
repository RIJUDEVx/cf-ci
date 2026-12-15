import { env } from "cloudflare:workers"
import { controlPlane, flush, type Env } from "@cf-ci/server"

// Comma-separated: CF_CI_REPOSITORIES and CF_CI_TOOLCHAIN_APT when the stack was deployed.
const list = (text: string): ReadonlyArray<string> => text.split(",").map((r) => r.trim()).filter((r) => r !== "")
const flag = (text?: string): boolean => {
  const raw = text?.trim().toLowerCase()
  return raw === "1" || raw === "true" || raw === "yes"
}
const { REPOSITORIES, PROTECTED_BRANCHES, TOOLCHAIN_APT, TOOLCHAIN_KEEP_DOCS, OTEL_EXPORTER_OTLP_ENDPOINT } = env as {
  readonly REPOSITORIES: string
  readonly PROTECTED_BRANCHES?: string
  readonly TOOLCHAIN_APT: string
  readonly TOOLCHAIN_KEEP_DOCS?: string
  readonly OTEL_EXPORTER_OTLP_ENDPOINT?: string
}
const protectedBranches = list(PROTECTED_BRANCHES ?? "")

export { Attempt, Egress, Hub, Run, Vault } from "@cf-ci/server"
const handler = controlPlane({
  repositories: list(REPOSITORIES),
  ...(protectedBranches.length > 0 ? { protectedBranches } : {}),
  locationHint: "apac",
  toolchain: { apt: list(TOOLCHAIN_APT), run: "", keepDocs: flag(TOOLCHAIN_KEEP_DOCS) },
})

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const response = await handler.fetch(request, env, ctx)
    if (OTEL_EXPORTER_OTLP_ENDPOINT !== undefined && OTEL_EXPORTER_OTLP_ENDPOINT !== "") {
      ctx.waitUntil(flush(OTEL_EXPORTER_OTLP_ENDPOINT))
    }
    return response
  },
}
