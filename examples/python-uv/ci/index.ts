// Python + uv: sync the locked environment into a base, then run the test suite.
import * as Effect from "effect/Effect"
import { Base, Expr, Job, Network, Pipeline, Repository, Step, Trigger } from "@rijudevx/cf-ci/pipeline"

const deps = Base.make("deps", {
  key: Expr.filesHash("uv.lock"),
  steps: Step.sh`curl -LsSf https://astral.sh/uv/install.sh | sh && uv sync --frozen`,
})

const ci = Pipeline.make(
  "ci",
  { on: [Trigger.push({ branches: ["main"] }), Trigger.pullRequest({ branches: ["main"] })] },
  Effect.fn(function* () {
    const o = { base: deps, network: Network.registries } as const
    const check = yield* Job.make("check", o, Step.parallel(
      Step.sh`uv run ruff check .`,
      Step.sh`uv run mypy`,
    ))
    yield* Job.make("test", { ...o, needs: [check] }, Step.sh`uv run pytest`)
  }),
)

export default Repository.make({ pipelines: [ci], reads: ["pyproject.toml"] })
