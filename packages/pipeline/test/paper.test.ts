// Paper test: a monorepo's CI and deploy conditions as plans. Compiles only; nothing runs.
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as HttpClient from "effect/http/HttpClient"
import * as FileSystem from "effect/FileSystem"
import { Expr, Image, Job, Pipeline, Service, Step, Trigger, JobContext, Secret } from "../src/index.ts"
const node = Image.oci("node:24")
const apps = [
  { id: "shop", title: "[Shop]", label: "area: shop", paths: ["shop/**"], db: true, docker: false },
  { id: "docs", title: "[Docs]", label: "area: docs", paths: ["docs/**"], db: false, docker: true },
] as const
export const gate = Pipeline.make("Quality Gate", { on: [Trigger.pullRequest()], checks: "job" }, Effect.fn(function* ({ event }) {
  const pr = event.pullRequest
  const code = Expr.and(Expr.not(pr.draft), Expr.filesChanged(["**"], { except: ["**/*.md", ".repos/**"] }))
  yield* Effect.forEach(apps, (a) => Job.make(`gate-${a.id}`, {
    image: node,
    when: Expr.and(code, Expr.or(Expr.startsWith(pr.title, "[All]"), Expr.startsWith(pr.title, a.title), Expr.has(pr.labels, a.label), Expr.filesChanged([...a.paths]))),
    services: a.db ? [Service.oci("pg", { image: "pgvector/pgvector:pg18", ready: Service.tcp(5432) })] : [],
    timeout: "10 minutes",
  }, Step.sh`pnpm install --frozen-lockfile && pnpm check ${a.id}`))
}))
class ApiFailed extends Schema.TaggedError<ApiFailed>()("ApiFailed", { message: Schema.String }) {}
export const release = Pipeline.make("release", {
  on: [Trigger.deployment({ environments: ["Shop QA", "Shop Production"] }), Trigger.manual()],
  inputs: { app: Schema.String, tag: Schema.String },
}, Effect.fn(function* ({ event, inputs }) {
  const verdict = yield* Job.compute("same-tree-verdict", {
    input: { sha: event.sha, app: inputs.app }, success: Schema.Struct({ reused: Schema.Boolean }), error: ApiFailed,
    github: { statuses: "read" },
    execute: Effect.fn(function* ({ sha }) { const c = yield* JobContext; yield* HttpClient.HttpClient; return { reused: c.sha === sha } }),
  })
  const targets = [{ app: "shop", stage: "qa", env: "Shop QA" }, { app: "shop", stage: "prod", env: "Shop Production" }] as const
  yield* Effect.forEach(targets, (t) => Effect.gen(function* () {
    const mine = Expr.and(Expr.eq(inputs.app, t.app), Expr.eq(event.deployment.environment, t.env))
    const g = yield* Job.make(`gate-${t.app}-${t.stage}`, { image: node, when: Expr.and(mine, Expr.not(verdict.out.reused)) }, Step.sh`pnpm check ${t.app}`)
    yield* Job.once(`ship-${t.app}-${t.stage}`, {
      image: node, needs: [g], when: Expr.and(mine, Expr.or(verdict.out.reused, Expr.eq(g.status, "success"))),
      environment: t.env, lock: `release-${t.app}-${t.stage}`, requires: [`${t.app} / Quality Gate`],
      checkout: { ref: inputs.tag, depth: 0 }, github: { contents: "write" },
      secrets: { cf: Secret.bearer("CLOUDFLARE_API_TOKEN", { hosts: ["api.cloudflare.com"] }) },
    }, Step.sh`pnpm release ${t.app} ${t.stage} ${inputs.tag} --yes`)
  }))
}))
// Misuse that must not compile:
void Job.compute("bad-disk", { success: Schema.String,
  // @ts-expect-error a compute body cannot use the file system
  // @effect-diagnostics-next-line missingEffectContext:off -- intentional compile-time misuse
  execute: Effect.fn(function* () { const fs = yield* FileSystem.FileSystem; return yield* Effect.orDie(fs.readFileString("x")) }) })
// @ts-expect-error run-once jobs cannot retry
void Job.once("bad-retry", { lock: "x", retry: { times: 1 } }, Step.sh`true`)
import { expect, it } from "vitest"
// @ts-expect-error an Expr is not a boolean
const badWhen = Job.make("bad-when", { when: false && verdictLike() === true }, Step.sh`true`)
void badWhen
declare function verdictLike(): Expr<boolean>

it("paper pipelines are defined", () => {
  expect(gate.name).toBe("Quality Gate")
  expect(release.name).toBe("release")
})
