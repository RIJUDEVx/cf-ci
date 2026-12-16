// Node + pnpm: install once into a reusable base, then lint, test in shards, build.
import * as Effect from "effect/Effect"
import { Base, Expr, Job, Network, Pipeline, Repository, Step, Trigger } from "@rijudevx/cf-ci/pipeline"

const deps = Base.make("deps", {
  key: Expr.filesHash("pnpm-lock.yaml"),
  steps: Step.sh`npm i -g pnpm && pnpm install --frozen-lockfile`,
})

const ci = Pipeline.make(
  "ci",
  { on: [Trigger.push({ branches: ["main"] }), Trigger.pullRequest({ branches: ["main"] })] },
  Effect.fn(function* () {
    const o = { base: deps, network: Network.registries } as const
    const check = yield* Job.make("check", o, Step.parallel(
      Step.sh`pnpm lint`,
      Step.sh`pnpm typecheck`,
    ))
    const test = yield* Job.split(
      "test",
      { ...o, shards: 4, files: ["test/**/*.test.ts"], junit: ["reports/*.xml"] },
      (s) => Step.sh`vitest run --reporter=junit --outputFile=reports/${s.index}.xml ${s.files}`,
    )
    yield* Job.make("build", { ...o, needs: [check, test] }, Step.sh`pnpm build`)
  }),
)

export default Repository.make({ pipelines: [ci], reads: ["package.json"] })
