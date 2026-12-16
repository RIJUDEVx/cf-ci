import { createHash } from "node:crypto"
import { existsSync, lstatSync } from "node:fs"
import { realpath } from "node:fs/promises"
import { basename, join, relative, resolve, sep } from "node:path"
import * as esbuild from "esbuild"
import { hostSource } from "./host-source.ts"
import { spawnGroup, terminateGroup } from "./process.ts"
import { gatewayTrust } from "./trust.ts"

/**
 * Packages every bundle takes from the runner's home, never from the repository: one copy of each, bundled once,
 * so the pipeline and the host share an instance.
 */
const SHARED = /^(effect|@effect\/platform-node|@cf-ci\/(pipeline|plan)|@rijudevx\/cf-ci\/(pipeline|plan)|cf-ci\/(pipeline|plan))(\/|$)/

/**
 * The specifiers pipelines write (`@rijudevx/cf-ci/pipeline` from the single published package, and the earlier
 * `cf-ci/pipeline` spelling) resolve to the home's copies.
 */
const PIPELINE_SPECIFIER = (path: string): string => {
  for (const prefix of ["@rijudevx/cf-ci/", "cf-ci/"]) {
    if (path.startsWith(prefix)) {
      const rest = path.slice(prefix.length)
      if (rest === "pipeline" || rest.startsWith("pipeline/") || rest === "plan" || rest.startsWith("plan/")) {
        return `@cf-ci/${rest}`
      }
    }
  }
  return path
}

/** Marks a resolution this plugin started itself, so the plugin does not answer its own request. */
const RESOLVING = { cfCiResolving: true }

export interface Problem {
  readonly file: string
  readonly line: number
  readonly message: string
}

export interface BundleOptions {
  /** The checkout. `ci/index.ts` is its entry. */
  readonly tree: string
  /** Where `effect`, `@cf-ci/pipeline`, `@cf-ci/plan` and `@effect/platform-node` resolve from (`CF_CI_HOME`). */
  readonly home: string
  /** Scratch for the build's virtual output. Nothing is written into `tree`. */
  readonly scratch: string
  /** The contents of the repository's `reads`, keyed by declared name. The bundle is the only place a plan reads them from. */
  readonly files: Readonly<Record<string, string>>
}

/**
 * Bundles `ci/index.ts` with the host into one self-contained ESM file. The bundle imports nothing, and its source map is
 * inline with every source named relative to the tree or to `home`, so its bytes do not depend on where the tree lives.
 * The embedded `files` are written in name order, so the same reads give the same bytes. Returns the bytes, or the problems.
 */
export async function bundleTree(input: BundleOptions): Promise<Uint8Array | Problem[]> {
  // esbuild names sources by their real path. A tree under a symbolic link (macOS's /var) must be named by it too, or no
  // source is "inside the tree" and every name falls back to a bare file name.
  const options = { ...input, tree: await realpath(input.tree) }
  const entry = join(options.tree, "ci", "index.ts")
  if (!existsSync(entry)) return [{ file: "ci/index.ts", line: 0, message: "ci/index.ts does not exist" }]
  const embedded = Object.fromEntries(Object.entries(options.files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
  const contents = [
    `import repository from ${JSON.stringify(entry)};`,
    hostSource(),
    `export const cfCiHost = makeHost(repository, ${JSON.stringify(embedded)});`,
    "",
  ].join("\n")

  let build: esbuild.BuildResult
  try {
    build = await esbuild.build({
      stdin: { contents, resolveDir: options.home, sourcefile: "cf-ci-entry.ts", loader: "ts" },
      bundle: true,
      write: false,
      format: "esm",
      platform: "node",
      target: "node24",
      // Identifier renaming is not deterministic in esbuild for an input this size: the same tree bundled twice gave two
      // different names, so two evaluations disagreed on the bundle digest. Whitespace and syntax are minified; names are kept.
      minifyWhitespace: true,
      minifySyntax: true,
      minifyIdentifiers: false,
      legalComments: "none",
      sourcemap: "external",
      sourcesContent: false,
      outfile: join(options.scratch, "bundle.mjs"),
      absWorkingDir: options.scratch,
      tsconfigRaw: {},
      logLevel: "silent",
      plugins: [sharedPackages(options.home)],
    })
  } catch (error) {
    if (!isBuildFailure(error)) throw error
    return error.errors.map((message) => {
      const file = message.location?.file
      return {
        file: file === undefined ? "ci" : normalizeSource(resolve(options.scratch, file), options),
        line: message.location?.line ?? 0,
        message: message.text,
      }
    })
  }

  const code = build.outputFiles?.find((file) => file.path.endsWith(".mjs"))
  const map = build.outputFiles?.find((file) => file.path.endsWith(".map"))
  if (code === undefined || map === undefined) return [{ file: "ci", line: 0, message: "bundling produced no output" }]

  const parsed = JSON.parse(map.text) as { sources: string[]; mappings: string }
  const sources = parsed.sources.map((source) => normalizeSource(resolve(options.scratch, source), options))
  const inline = Buffer.from(JSON.stringify({ ...parsed, sources })).toString("base64")
  const body = code.text.replace(/\n?\/\/# sourceMappingURL=.*$/, "")
  return Buffer.from(`${body}\n//# sourceMappingURL=data:application/json;base64,${inline}\n`, "utf8")
}

/** A source's name in the map: a tree path under the tree, a package path for a pipeline or dependency, else its base name. */
function normalizeSource(absolute: string, options: { readonly tree: string }): string {
  if (absolute === options.tree || absolute.startsWith(options.tree + sep)) return relative(options.tree, absolute).split(sep).join("/")
  if (absolute.endsWith(`${sep}cf-ci-entry.ts`) || absolute.endsWith("/cf-ci-entry.ts")) return "cf-ci-entry.ts"
  const pipeline = absolute.indexOf("packages/pipeline/src/")
  if (pipeline !== -1) return absolute.slice(pipeline)
  const dependency = absolute.lastIndexOf("/node_modules/")
  if (dependency !== -1) return `node_modules/${absolute.slice(dependency + "/node_modules/".length)}`
  return `external/${basename(absolute)}`
}

function sharedPackages(home: string): esbuild.Plugin {
  return {
    name: "cf-ci-shared-packages",
    setup(build) {
      build.onResolve({ filter: SHARED }, async (args) => {
        if (args.pluginData === RESOLVING) return undefined
        const resolved = await build.resolve(PIPELINE_SPECIFIER(args.path), { kind: args.kind, resolveDir: home, pluginData: RESOLVING })
        if (resolved.errors.length > 0) return { errors: resolved.errors }
        return { path: resolved.path, external: resolved.external, namespace: resolved.namespace }
      })
    },
  }
}

interface BuildFailure {
  readonly errors: ReadonlyArray<{ readonly text: string; readonly location: { readonly file: string; readonly line: number } | null }>
}

function isBuildFailure(error: unknown): error is BuildFailure {
  return typeof error === "object" && error !== null && Array.isArray((error as { errors?: unknown }).errors)
}

/**
 * Installs `ci/`'s own dependencies from its lockfile, with install scripts off and no workspace. A repository with no
 * `ci/package.json` installs nothing. A `ci/package.json` with no lockfile is refused: nothing resolves unpinned.
 */
export async function installDependencies(ci: string, options: { readonly env: Readonly<Record<string, string>>; readonly timeoutMillis: number }): Promise<Problem[]> {
  const manifest = join(ci, "package.json")
  if (!existsSync(manifest) || lstatSync(manifest).isSymbolicLink()) return []
  const pnpm = existsSync(join(ci, "pnpm-lock.yaml"))
  if (!pnpm && !existsSync(join(ci, "package-lock.json"))) {
    return [{ file: "ci/package.json", line: 0, message: "ci/package.json has no lockfile; dependencies must be pinned by one" }]
  }
  const [file, args] = pnpm
    ? ["pnpm", ["install", "--frozen-lockfile", "--ignore-scripts", "--ignore-workspace"]]
    : ["npm", ["ci", "--ignore-scripts"]]
  const code = await runTool(file, args, ci, options)
  if (code === 0) return []
  return [{ file: "ci/package.json", line: 0, message: `dependency install failed (${code ?? "no exit code"})` }]
}

function runTool(file: string, args: ReadonlyArray<string>, cwd: string, options: { readonly env: Readonly<Record<string, string>>; readonly timeoutMillis: number }): Promise<number | null> {
  return new Promise((resolve) => {
    const child = spawnGroup(file, args, { cwd, env: { ...options.env }, stdio: ["ignore", "ignore", "ignore"] })
    const timer = setTimeout(() => terminateGroup(child), options.timeoutMillis)
    child.once("error", () => resolve(null))
    child.once("close", (code) => {
      clearTimeout(timer)
      resolve(code)
    })
  })
}

/** The environment a dependency install may see: the step allowlist only. Never a token. */
export function toolEnvironment(source: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = { CI: "true", TERM: "dumb" }
  for (const name of ["PATH", "HOME", "LANG"]) {
    const value = source[name]
    if (value !== undefined) env[name] = value
  }
  return Object.assign(env, gatewayTrust(source))
}

export function digestOf(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}
