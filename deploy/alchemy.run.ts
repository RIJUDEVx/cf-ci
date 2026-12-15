import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"

const need = (name: string): string => {
  const v = process.env[name]
  if (v === undefined || v === "") throw new Error(`${name} is not set`)
  return v
}
const secret = (name: string) => Redacted.make(need(name))
const optSecret = (name: string) => {
  const v = process.env[name]
  return v !== undefined && v !== "" ? { [name]: Redacted.make(v) } : {}
}
const stage = process.env["CF_CI_STAGE"] ?? "dev"

// This policy has no instance cap of its own: `maxMachines` in the Worker's config is the cap on spend.
const Sandbox = Cloudflare.Container("Sandbox", { schedulingPolicy: "durable_object" })
const DAY = 24 * 3600
const Bucket = Cloudflare.R2.Bucket("Cache", {
  name: `cf-ci-${stage}`,
  lifecycleRules: [
    { id: "artifacts", prefix: "artifact/", deleteObjectsTransition: { condition: { type: "Age", maxAge: 14 * DAY } } },
    { id: "uploads", abortMultipartUploadsTransition: { condition: { type: "Age", maxAge: DAY } } },
  ],
})

const ControlPlane = Effect.gen(function* () {
  const bucket = yield* Bucket
  return yield* Cloudflare.Worker("ControlPlane", {
    name: `cf-ci-${stage}`,
    main: `${import.meta.dirname}/src/worker.ts`,
    compatibility: { date: "2026-11-01", flags: ["nodejs_compat", "enable_ctx_exports"] },
    codeUpdateStrategy: { mode: "deferred", maxDelay: "30 seconds" },
    env: {
      HUB: Cloudflare.DurableObject("Hub"),
      RUN: Cloudflare.DurableObject("Run"),
      ATTEMPT: Cloudflare.DurableObject("Attempt", { containers: [Sandbox] }),
      VAULT: Cloudflare.DurableObject("Vault"),
      BUCKET: bucket,
      // Dynamic Workers for `Job.compute`: a Run loads the pipeline bundle into one, with no bindings and no network.
      LOADER: Cloudflare.WorkerLoader("LOADER"),
      PUBLIC_URL: need("CF_CI_PUBLIC_URL"),
      REPOSITORIES: need("CF_CI_REPOSITORIES"),
      PROTECTED_BRANCHES: process.env["CF_CI_PROTECTED_BRANCHES"] ?? "",
      TOOLCHAIN_APT: process.env["CF_CI_TOOLCHAIN_APT"] ?? "",
      TOOLCHAIN_KEEP_DOCS: process.env["TOOLCHAIN_KEEP_DOCS"] ?? "",
      NOTIFY_WEBHOOKS: process.env["NOTIFY_WEBHOOKS"] ?? "",
      ...(process.env["CF_CI_CACHE_LIMIT_GB"] ? { CACHE_LIMIT_GB: process.env["CF_CI_CACHE_LIMIT_GB"] } : {}),
      GITHUB_APP_ID: process.env["GITHUB_APP_ID"] ?? "",
      ...optSecret("GITHUB_APP_KEY"),
      ...optSecret("GITHUB_WEBHOOK_SECRET"),
      ...optSecret("GITHUB_TOKEN"),
      SIGNING_KEY: secret("CF_CI_SIGNING_KEY"),
      OPERATOR_TOKEN: secret("CF_CI_OPERATOR_TOKEN"),
      VAULT_KEK: secret("CF_CI_VAULT_KEK"),
    },
  })
})

export default Alchemy.Stack("CfCi", { providers: Cloudflare.providers(), state: Alchemy.localState() }, Effect.gen(function* () {
  const worker = yield* ControlPlane
  return { url: worker.url }
}))
