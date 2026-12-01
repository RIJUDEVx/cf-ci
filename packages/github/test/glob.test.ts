import { describe, expect, it } from "vitest"
import { compileGlob, GlobError } from "../src/glob.ts"

// A wrong answer here silently includes or excludes files from a cache key or a "docs-only" check.
const table: ReadonlyArray<readonly [glob: string, path: string, matches: boolean]> = [
  ["*.md", "README.md", true],
  ["*.md", "docs/README.md", false],
  ["docs/*", "docs/a.md", true],
  ["docs/*", "docs/a/b.md", false],
  ["**/*.md", "README.md", true],
  ["**/*.md", "a/b/c.md", true],
  ["**/*.md", "a/b/c.txt", false],
  ["a/**", "a/x/y.ts", true],
  ["a/**", "ab/x", false],
  ["a/**/b", "a/b", true],
  ["a/**/b", "a/x/y/b", true],
  ["a/**/b", "a/xb", false],
  ["**", "any/thing/at/all", true],
  ["?.ts", "a.ts", true],
  ["?.ts", "ab.ts", false],
  ["?.ts", "a/.ts", false],
  ["{src,test}/**", "test/x.ts", true],
  ["{src,test}/**", "docs/x.ts", false],
  ["*.{ts,tsx}", "a.tsx", true],
  ["*.{ts,{md,mdx}}", "a.mdx", true],
  ["{a,b}{c,d}", "bd", true],
  ["{a,b}{c,d}", "be", false],
  ["*", "a/b", false],
  ["a*b", "a/b", false],
  ["*", "", true],
]

describe("compileGlob", () => {
  it.each(table)("%s matches %s: %s", (glob, path, matches) => {
    expect(compileGlob(glob).matches(path)).toBe(matches)
  })

  it.each([
    ["!ci/**", "negation"],
    ["[ab].ts", "character class"],
    ["**.md", "** glued to text"],
    ["a/**b", "** glued to text"],
    ["a{b", "unbalanced {"],
    ["a}b", "unbalanced }"],
    ["{a,b}{c,d}{e,f}{g,h}{i,j}{k,l}{m,n}", "brace expansion over the limit"],
  ])("refuses %s (%s)", (glob) => {
    expect(() => compileGlob(glob)).toThrow(GlobError)
  })

  // A backtracking matcher takes exponential time on this pattern. The state-set matcher does not.
  it("does not backtrack catastrophically", () => {
    const glob = compileGlob("*a*a*a*a*a*a*a*a*a*a*a*a*b")
    const start = performance.now()
    expect(glob.matches("a".repeat(20_000))).toBe(false)
    expect(performance.now() - start).toBeLessThan(2_000)
  })
})
