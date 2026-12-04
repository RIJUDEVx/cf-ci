import { compileGlobs, type CompiledGlob } from "./glob.ts"
import { sha256Hex } from "./sha256.ts"

/** Structurally identical to `FilesOracle` in @cf-ci/plan (no dependency on it). */
export interface FilesOracle {
  readonly hash: (globs: ReadonlyArray<string>) => string
  readonly changed: (globs: ReadonlyArray<string>, except: ReadonlyArray<string>) => boolean
  readonly list: (globs: ReadonlyArray<string>) => ReadonlyArray<string> | null
}

/** A recursive git tree listing for `commit`. `truncated` is GitHub's flag; it is never hidden. */
export interface TreeListing {
  readonly commit: string
  readonly truncated: boolean
  readonly entries: ReadonlyArray<{ readonly path: string; readonly type: "blob" | "tree" | "commit"; readonly sha: string }>
}

/** Paths a change touched (both sides of a rename). `truncated`: GitHub capped the list. */
export interface ChangedListing {
  readonly truncated: boolean
  readonly paths: ReadonlyArray<string>
}

const anyMatch = (globs: ReadonlyArray<CompiledGlob>, path: string): boolean => globs.some((g) => g.matches(path))

/**
 * Keys over the tree. `hash` = sha256 over the sorted `path\0sha\n` lines of matching files (blobs, and submodule
 * commits, whose change must also change the key). A truncated tree cannot be hashed completely, so its hash
 * embeds the commit: it can never equal another commit's key, and a partial listing never gives a cache hit.
 *
 * `changed` is true when a changed path matches `globs` and not `except`, or when the list was truncated.
 * Invalid globs throw `GlobError`; admission validates them with `compileGlobs` before the evaluator runs.
 */
export const filesOracle = (input: { readonly tree: TreeListing; readonly changed: ChangedListing }): FilesOracle => ({
  hash: (globs) => {
    const compiled = compileGlobs(globs)
    if (input.tree.truncated) {
      return `truncated:${input.tree.commit}:${sha256Hex(globs.join("\n"))}`
    }
    const lines = input.tree.entries
      .filter((e) => (e.type === "blob" || e.type === "commit") && anyMatch(compiled, e.path))
      .map((e) => ({ path: e.path, sha: e.sha }))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
      .map((e) => `${e.path}\0${e.sha}\n`)
      .join("")
    return sha256Hex(lines)
  },
  changed: (globs, except) => {
    if (input.changed.truncated) return true
    const include = compileGlobs(globs)
    const exclude = compileGlobs(except)
    return input.changed.paths.some((p) => anyMatch(include, p) && !anyMatch(exclude, p))
  },
  // Same match semantics as `hash`, but the paths themselves, sorted. null when the list would be partial (a
  // truncated tree, or more than 10,000 matches): a split over part of the tests would pass without running the rest.
  list: (globs) => {
    if (input.tree.truncated) return null
    const compiled = compileGlobs(globs)
    const paths = input.tree.entries
      .filter((e) => (e.type === "blob" || e.type === "commit") && anyMatch(compiled, e.path))
      .map((e) => e.path)
    return paths.length > 10_000 ? null : paths.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  },
})
