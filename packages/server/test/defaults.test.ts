import { describe as pipelines, Job, Pipeline, Repository, Step, Trigger } from "@cf-ci/pipeline"
import type { BundleDigest } from "@cf-ci/plan"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { validateInputs } from "../src/inputs.ts"

// The schema library keeps a default as code. A run that silently lost one would work on Absent instead.
it("a default written in the pipeline reaches a run nobody gave inputs", async () => {
  const nightly = Pipeline.make("nightly", {
    on: [Trigger.manual()],
    inputs: { tenant: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("all"))), dry: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))), app: Schema.optionalKey(Schema.Literals(["web", "api"])) },
  }, Effect.fn(function* ({ inputs }) { yield* Job.make("j", {}, Step.sh`echo ${inputs.tenant}`) }))
  const { plan } = await Effect.runPromise(pipelines(Repository.make({ pipelines: [nightly] }), { files: {}, bundle: "b" as BundleDigest }))
  const schema = plan.pipelines[0]!.inputs
  expect(validateInputs(schema, {})).toEqual({ ok: true, value: { tenant: "all", dry: false } })
  expect(validateInputs(schema, { tenant: "a", app: "web" })).toEqual({ ok: true, value: { tenant: "a", dry: false, app: "web" } })
  expect(validateInputs(schema, { app: "other" }).ok).toBe(false)
})
it("a pipeline without inputs runs, and refuses any it is given", () => {
  expect(validateInputs({}, {})).toEqual({ ok: true, value: {} })
  expect(validateInputs({}, { ref: "x" }).ok).toBe(false)
})

it("a deploy's lock and url may be plain text", async () => {
  const ship = Pipeline.make("ship", { on: [Trigger.manual()] }, Effect.fn(function* () { yield* Job.once("ship", { lock: "l", url: "https://example.com" }, Step.sh`true`) }))
  const { plan } = await Effect.runPromise(pipelines(Repository.make({ pipelines: [ship] }), { files: {}, bundle: "b" as BundleDigest }))
  expect(plan.pipelines[0]!.jobs[0]!.effect).toMatchObject({ lock: { value: "l" }, url: { value: "https://example.com" } })
})
