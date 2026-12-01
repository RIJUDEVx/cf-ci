import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

/** The runner package: its node_modules hold the shared copies (`effect`, `@cf-ci/pipeline`, ...). The `home` of a test. */
export const HOME = resolve(dirname(fileURLToPath(import.meta.url)), "../..")

/** A fresh directory holding `files` (relative paths to contents). Each call is a different directory. */
export function treeWith(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "cf-ci-tree-"))
  for (const [name, content] of Object.entries(files)) {
    const path = join(root, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
  }
  return root
}

/** A repository whose one pipeline runs one shell job. The smallest plan that proves the evaluator. */
export const SIMPLE_CI = `
import * as Effect from "effect/Effect"
import { Job, Pipeline, Repository, Step, Trigger } from "@cf-ci/pipeline"

export default Repository.make({
  pipelines: [
    Pipeline.make("check", { on: [Trigger.pullRequest()] }, Effect.fn(function* () {
      yield* Job.make("build", {}, Step.sh\`echo build\`)
    })),
  ],
  reads: ["package.json"],
})
`
