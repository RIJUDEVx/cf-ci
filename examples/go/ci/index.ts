// Go: vet and test on every push and pull request; binary build needs the checks.
import * as Effect from "effect/Effect"
import { Base, Expr, Job, Network, Pipeline, Repository, Step, Trigger } from "@rijudevx/cf-ci/pipeline"

const mod = Base.make("mod", {
  key: Expr.filesHash("go.sum"),
  steps: Step.sh`go mod download`,
})

const ci = Pipeline.make(
  "ci",
  { on: [Trigger.push({ branches: ["main"] }), Trigger.pullRequest({ branches: ["main"] })] },
  Effect.fn(function* () {
    const o = { base: mod, network: Network.registries } as const
    const check = yield* Job.make("check", o, Step.parallel(
      Step.sh`go vet ./...`,
      Step.sh`gofmt -l .`,
    ))
    const test = yield* Job.make("test", { ...o, needs: [check] }, Step.sh`go test ./...`)
    yield* Job.make("build", { ...o, needs: [test] }, Step.sh`go build ./...`)
  }),
)

export default Repository.make({ pipelines: [ci], reads: ["go.mod"] })
