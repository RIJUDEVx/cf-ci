import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"
import { appScript } from "../src/app.ts"
import { consoleCsp, consoleHtml, consoleScript, consoleScriptSha256, consoleStyleSha256 } from "../src/index.ts"
import { consoleStyle } from "../src/style.ts"

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("base64")

const between = (html: string, open: string, close: string): string => {
  const start = html.indexOf(open)
  const end = html.indexOf(close, start + open.length)
  if (start < 0 || end < 0) throw new Error("tag not found: " + open)
  return html.slice(start + open.length, end)
}

// Silent failure: the strict CSP is edited without its hashes, and the browser blocks the whole page with nothing
// shown to the operator. The hashes must be of the bytes the HTML actually serves.
describe("CSP hashes", () => {
  it("match the script and style text the HTML serves between its tags", () => {
    const served = between(consoleHtml, '<script type="module">', "</script>")
    const servedStyle = between(consoleHtml, "<style>", "</style>")
    expect(sha256(served)).toBe(consoleScriptSha256)
    expect(sha256(servedStyle)).toBe(consoleStyleSha256)
    expect(served).toBe(consoleScript)
    expect(servedStyle).toBe(consoleStyle)
  })

  it("put exactly those hashes in the policy and allow nothing else for scripts", () => {
    expect(consoleCsp).toContain("script-src 'sha256-" + consoleScriptSha256 + "'")
    expect(consoleCsp).toContain("style-src 'sha256-" + consoleStyleSha256 + "'")
    expect(consoleCsp).not.toMatch(/unsafe-inline|unsafe-eval|https?:/)
  })

  it("keep the script from closing its own tag or opening a comment, which would split the page", () => {
    expect(consoleScript).not.toMatch(/<\/script/i)
    expect(consoleStyle).not.toMatch(/<\/style/i)
    expect(consoleScript).not.toMatch(/<!--/)
  })
})

// Silent failure: a PR title, branch name or log line reaches the DOM as markup. Every value from the API must
// travel through textContent, or through an attribute the page builds itself. These are the sinks that would
// reintroduce markup or script from data.
describe("data reaches the page only as text", () => {
  const forbidden: Array<[string, RegExp]> = [
    ["innerHTML", /\binnerHTML\b/],
    ["outerHTML", /\bouterHTML\b/],
    ["insertAdjacentHTML", /insertAdjacentHTML/],
    ["document.write", /document\.write/],
    ["eval", /\beval\s*\(/],
    ["Function constructor", /new\s+Function\s*\(/],
    ["inline style attribute", /setAttribute\(\s*["']style["']/],
    ["cssText", /cssText/],
    ["javascript: URL", /javascript:/i],
  ]
  for (const [name, pattern] of forbidden) {
    it("never uses " + name, () => {
      expect(appScript).not.toMatch(pattern)
    })
  }

  it("builds every link as a fragment of this page", () => {
    const hrefs = [...appScript.matchAll(/href:\s*([^,}]+)/g)].map((m) => m[1] ?? "")
    expect(hrefs.length).toBeGreaterThan(0)
    for (const href of hrefs) expect(href).toMatch(/"#\/|routeHash/)
  })
})
