// Bundles the runner into one minified ESM file for the sandbox image: dist/runner.mjs.
//
// `esbuild` stays external: it ships a native binary, so it cannot live inside a single file. The image resolves it from
// the adjacent node_modules (`/opt/cf-ci/node_modules`), next to the runner. Everything else is bundled, including
// `effect` and `@cf-ci/*`: the runner's own use of them (plan decoding) needs no copy from the image.
//
// The in-bundle host (src/host/entry.ts) is embedded as text. Each user bundle concatenates it, so the sandbox needs
// no copy of the host's source, only the runner file and the shared node_modules.
import { build } from "esbuild"
import { readFileSync, statSync } from "node:fs"

await build({
  entryPoints: ["src/main.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  minify: true,
  legalComments: "none",
  outfile: "dist/runner.mjs",
  logLevel: "warning",
  external: ["esbuild"],
  define: { HOST_SOURCE: JSON.stringify(readFileSync("src/host/entry.ts", "utf8")) },
})

const bytes = statSync("dist/runner.mjs").size
console.log(`dist/runner.mjs: ${bytes} bytes (${(bytes / 1024).toFixed(1)} KiB)`)
