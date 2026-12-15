// Assembles the single published `cf-ci` npm package from the workspace
// packages' built dist folders (see `pnpm build:packages`).
//
// The monorepo keeps its @cf-ci/* names internally. The published package
// bundles plan/api/vault/pipeline/cli under dist/<name>/ with subpath
// exports (cf-ci/pipeline, cf-ci/plan, ...) and the cf-ci bin, so users
// install one package instead of five. Cross-package imports in the built
// JS are rewritten to relative paths between those folders.
//
// Types ship as source: `Pipeline.make`'s generic overloads do not survive
// declaration emit (a consumer typecheck against the d.ts fails where the
// same code against src passes), so each package's src/ is also copied to
// dist-src/<name>/ and the exports' "types" condition points there. Source
// specifiers are rewritten the same way, to .ts paths. Consumers need
// `allowImportingTsExtensions` for editor typechecking, as documented.
import { chmodSync, cpSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const PACKAGES = ["plan", "api", "vault", "pipeline", "cli"]
const outRoot = join(root, "packages", "cf-ci", "dist")
const srcRoot = join(root, "packages", "cf-ci", "dist-src")

const SPECIFIER = /((?:\bfrom|\bimport\s*\()\s*["'])@cf-ci\/(plan|api|vault|pipeline|cli)((?:\/[^"']*)?)(["'])/g

const rewrite = (file, targetRoot, extension) => {
  const text = readFileSync(file, "utf8")
  const rewritten = text.replace(SPECIFIER, (_match, prefix, name, subpath, quote) => {
    const target = join(targetRoot, name, subpath === "" ? `index${extension}` : `${subpath.slice(1)}${extension}`)
    const rel = relative(dirname(file), target).split(sep).join("/")
    return `${prefix}${rel.startsWith(".") ? rel : `./${rel}`}${quote}`
  })
  if (rewritten !== text) writeFileSync(file, rewritten)
}

const walk = (dir, extension, targetRoot) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) walk(path, extension, targetRoot)
    else if (path.endsWith(extension)) rewrite(path, targetRoot, extension)
  }
}

rmSync(outRoot, { recursive: true, force: true })
rmSync(srcRoot, { recursive: true, force: true })
for (const name of PACKAGES) {
  const dist = join(root, "packages", name, "dist")
  if (!existsSync(join(dist, "index.js"))) {
    throw new Error(`packages/${name}/dist is missing: run pnpm build:packages first`)
  }
  cpSync(dist, join(outRoot, name), { recursive: true })
  cpSync(join(root, "packages", name, "src"), join(srcRoot, name), { recursive: true })
}
for (const name of PACKAGES) {
  walk(join(outRoot, name), ".js", outRoot)
  walk(join(outRoot, name), ".d.ts", outRoot)
  walk(join(srcRoot, name), ".ts", srcRoot)
}
chmodSync(join(outRoot, "cli", "bin.js"), 0o755)
console.log(`cf-ci package assembled: ${PACKAGES.map((n) => `dist/${n} + dist-src/${n}`).join(", ")}`)
