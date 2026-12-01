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
const stage = process.env["CF_CI_STAGE"] ?? "dev"

// This policy has no instance cap of its own: `maxMachines` in the Worker's config is the cap on spend.
const Sandbox = Cloudflare.Container("Sandbox", { schedulingPolicy: "durable_object" })
const Bucket = Cloudflare.R2.Bucket("Cache", { name: `cf-ci-${stage}` })

const ControlPlane = Effect.gen(function* () {
  const bucket = yield* Bucket
  return yield* Cloudflare.Worker("ControlPlane", {
    name: `cf-ci-${stage}`,
    main: `${import.meta.dirname}/src/worker.ts`,
    compatibility: { date: "2026-11-01", flags: ["nodejs_compat", "enable_ctx_exports"] },
    env: {
      HUB: Cloudflare.DurableObject("Hub"),
      RUN: Cloudflare.DurableObject("Run"),
      ATTEMPT: Cloudflare.DurableObject("Attempt", { containers: [Sandbox] }),
      BUCKET: bucket,
      PUBLIC_URL: need("CF_CI_PUBLIC_URL"),
      REPOSITORIES: need("CF_CI_REPOSITORIES"),
      GITHUB_APP_ID: need("GITHUB_APP_ID"),
      GITHUB_APP_KEY: secret("GITHUB_APP_KEY"),
      GITHUB_WEBHOOK_SECRET: secret("GITHUB_WEBHOOK_SECRET"),
      SIGNING_KEY: secret("CF_CI_SIGNING_KEY"),
      OPERATOR_TOKEN: secret("CF_CI_OPERATOR_TOKEN"),
    },
  })
})

export default Alchemy.Stack("CfCi", { providers: Cloudflare.providers(), state: Alchemy.localState() }, Effect.gen(function* () {
  const worker = yield* ControlPlane
  return { url: worker.url }
}))
