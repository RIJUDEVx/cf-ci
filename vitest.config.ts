import { fileURLToPath } from "node:url"
import { defineConfig } from "vitest/config"

// Alias workspace packages to their sources, as the workspace exports do.
// This also lets files outside packages/ (examples/*/ci/index.ts, imported
// by packages/pipeline/test/examples.test.ts) resolve @cf-ci/* on a clean
// install, where root node_modules has no links for them.
const src = (name: string): string => fileURLToPath(new URL(`./packages/${name}/src/index.ts`, import.meta.url))

export default defineConfig({
  resolve: {
    alias: {
      "@cf-ci/api": src("api"),
      "@cf-ci/blobs": src("blobs"),
      "@cf-ci/cli": src("cli"),
      "@cf-ci/console": src("console"),
      "@cf-ci/github": src("github"),
      "@cf-ci/pipeline": src("pipeline"),
      "@cf-ci/plan": src("plan"),
      "@cf-ci/run": src("run"),
      "@cf-ci/runner": src("runner"),
      "@cf-ci/server": src("server"),
      "@cf-ci/vault": src("vault"),
      // The specifiers pipelines write, from the single published package.
      "@rijudevx/cf-ci/pipeline": src("pipeline"),
      "@rijudevx/cf-ci/plan": src("plan"),
      "cf-ci/pipeline": src("pipeline"),
      "cf-ci/plan": src("plan"),
    },
  },
  test: { include: ["packages/*/test/**/*.test.ts"] },
})
