import { describe, expect, it } from "vitest"
import { filesOracle, type TreeListing } from "../src/files.ts"

const entries = [
  { path: "app/src/index.ts", type: "blob", sha: "1111" },
  { path: "docs/readme.md", type: "blob", sha: "2222" },
  { path: "app/vendor", type: "commit", sha: "3333" },
] as const

const tree = (commit: string, truncated: boolean, list: TreeListing["entries"] = entries): TreeListing => ({
  commit,
  truncated,
  entries: list,
})
const noChange = { truncated: false, paths: [] as ReadonlyArray<string> }

describe("filesOracle.hash", () => {
  // A partial listing hashed like a full one would let two different trees share a cache entry.
  it("never gives two truncated trees the same key, even with identical listed entries", () => {
    const a = filesOracle({ tree: tree("commit-a", true), changed: noChange }).hash(["app/**"])
    const b = filesOracle({ tree: tree("commit-b", true), changed: noChange }).hash(["app/**"])
    expect(a).not.toBe(b)
  })

  it("never gives a truncated tree the key of a complete tree with the same entries", () => {
    const complete = filesOracle({ tree: tree("commit-a", false), changed: noChange }).hash(["app/**"])
    const truncated = filesOracle({ tree: tree("commit-a", true), changed: noChange }).hash(["app/**"])
    expect(truncated).not.toBe(complete)
  })

  it("keys a complete tree on the matching blobs, not on directory order", () => {
    const forward = filesOracle({ tree: tree("c", false), changed: noChange }).hash(["**"])
    const reversed = filesOracle({ tree: tree("c", false, [...entries].reverse()), changed: noChange }).hash(["**"])
    expect(forward).toBe(reversed)
  })

  it("changes when a matching blob changes and not when a non-matching one does", () => {
    const base = filesOracle({ tree: tree("c", false), changed: noChange }).hash(["app/**"])
    const docChanged = filesOracle({
      tree: tree("c", false, entries.map((e) => (e.path === "docs/readme.md" ? { ...e, sha: "9999" } : e))),
      changed: noChange,
    }).hash(["app/**"])
    const appChanged = filesOracle({
      tree: tree("c", false, entries.map((e) => (e.path === "app/src/index.ts" ? { ...e, sha: "9999" } : e))),
      changed: noChange,
    }).hash(["app/**"])
    expect(docChanged).toBe(base)
    expect(appChanged).not.toBe(base)
  })

  it("fails loudly on an invalid glob rather than hashing nothing", () => {
    expect(() => filesOracle({ tree: tree("c", false), changed: noChange }).hash(["!app/**"])).toThrow()
  })
})

describe("filesOracle.changed", () => {
  it("is true for a truncated change list, whatever the globs", () => {
    const oracle = filesOracle({ tree: tree("c", false), changed: { truncated: true, paths: [] } })
    expect(oracle.changed(["docs/**"], ["docs/**"])).toBe(true)
  })

  it("is true when a changed path matches and is not excepted", () => {
    const oracle = filesOracle({ tree: tree("c", false), changed: { truncated: false, paths: ["docs/a.md", "app/x.ts"] } })
    expect(oracle.changed(["**"], ["docs/**"])).toBe(true)
  })

  it("is false when every changed path is excepted (docs-only)", () => {
    const oracle = filesOracle({ tree: tree("c", false), changed: { truncated: false, paths: ["docs/a.md", "README.md"] } })
    expect(oracle.changed(["**"], ["docs/**", "*.md"])).toBe(false)
  })
})
