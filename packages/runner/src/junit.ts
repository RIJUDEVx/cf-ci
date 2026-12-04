import * as fsp from "node:fs/promises"
import { join, relative, resolve, sep } from "node:path"

/** Only the start of an oversized report is parsed: weights stay useful while memory stays bounded. */
const MAX_XML_LENGTH = 50 * 1024 * 1024
/** Only this many reports are read for one suite: a runaway glob must not stall the runner. */
const MAX_REPORT_FILES = 500

export interface JUnitCase {
  readonly id: string
  readonly file?: string
  readonly status: "passed" | "failed" | "skipped"
  readonly ms: number
}

export interface JUnitReport {
  readonly files: Record<string, number>
  readonly cases: Array<JUnitCase>
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
}

/** Attribute values with the predefined and numeric character references decoded; unknown ones are left alone. */
function decodeEntities(value: string): string {
  if (!value.includes("&")) return value
  return value.replace(/&(#[0-9]+|#[xX][0-9a-fA-F]+|[a-zA-Z]+);/g, (entity: string, body: string) => {
    const named: string | undefined = NAMED_ENTITIES[body]
    if (named !== undefined) return named
    if (body.startsWith("#")) {
      const hex = body[1] === "x" || body[1] === "X"
      const code = Number.parseInt(hex ? body.slice(2) : body.slice(1), hex ? 16 : 10)
      if (Number.isSafeInteger(code) && code >= 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code)
        } catch {
          return entity
        }
      }
    }
    return entity
  })
}

const ATTR_PATTERN = /([^\s"'<>/=]+)\s*=\s*("[^"]*"|'[^']*')/g

/** One tag's attributes (the text between the name and `>`); unquoted or unterminated values are skipped, not fatal. */
function parseAttrs(inner: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  ATTR_PATTERN.lastIndex = 0
  for (;;) {
    const match = ATTR_PATTERN.exec(inner)
    if (match === null) return attrs
    const name: string | undefined = match[1]
    if (name === undefined || name === "") continue
    attrs[name] = decodeEntities((match[2] ?? "").slice(1, -1))
  }
}

/** Index of the `>` closing the tag opened at `start`, skipping quoted `>`s; -1 when the tag is truncated. */
function tagEnd(xml: string, start: number): number {
  let quote: string | undefined
  for (let index = start + 1; index < xml.length; index++) {
    const ch = xml[index]
    if (quote !== undefined) {
      if (ch === quote) quote = undefined
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === ">") {
      return index
    }
  }
  return -1
}

/** An empty attribute is the same as an absent one: a `file=""` must not become a `""` key in `files`. */
function attr(attrs: Record<string, string>, key: string): string | undefined {
  const value: string | undefined = attrs[key]
  return value === undefined || value === "" ? undefined : value
}

/** Seconds in JUnit `time` to whole milliseconds; anything unparseable weighs nothing instead of poisoning the average. */
function toMs(raw: string | undefined): number {
  if (raw === undefined) return 0
  const seconds = Number(raw)
  if (!Number.isFinite(seconds) || seconds < 0) return 0
  return Math.round(seconds * 1000)
}

/** A testsuite name that looks like a path (vitest reports the file as the suite name); a bare suite name is not a file. */
function pathLikeName(name: string | undefined): string | undefined {
  if (name === undefined) return undefined
  return name.includes("/") || /\.(ts|tsx|js|jsx|mjs|cjs|py|rb|go|java|kt|rs|cs)$/.test(name) ? name : undefined
}

interface SuiteScope {
  file: string | undefined
  name: string | undefined
}

interface CaseScope {
  name: string | undefined
  classname: string | undefined
  file: string | undefined
  time: string | undefined
  failed: boolean
  skipped: boolean
}

function finishCase(scope: CaseScope, suite: SuiteScope | undefined): JUnitCase {
  const file = scope.file ?? suite?.file ?? pathLikeName(suite?.name)
  const base = file ?? scope.classname ?? suite?.name ?? ""
  const status = scope.failed ? "failed" : scope.skipped ? "skipped" : "passed"
  const done: JUnitCase = { id: `${base}::${scope.name ?? ""}`, status, ms: toMs(scope.time) }
  return file === undefined ? done : { ...done, file }
}

/**
 * Parses JUnit XML with a small tolerant scanner (no XML library): comments, CDATA and processing instructions are
 * skipped, tags are matched quote-aware, and anything unrecognised is ignored. Only closed testcases are reported,
 * so a truncated report keeps its earlier cases. Never throws.
 */
export function parseJUnit(xml: string): JUnitReport {
  const cases: JUnitCase[] = []
  try {
    scan(xml.length > MAX_XML_LENGTH ? xml.slice(0, MAX_XML_LENGTH) : xml, cases)
  } catch {
    // A report must never fail a passing job: the cases completed before the damage are still returned.
  }
  const files: Record<string, number> = {}
  for (const c of cases) {
    if (c.file !== undefined) files[c.file] = (files[c.file] ?? 0) + c.ms
  }
  return { files, cases }
}

function scan(xml: string, cases: JUnitCase[]): void {
  const suites: SuiteScope[] = []
  let open: CaseScope | undefined
  let index = 0
  while (index < xml.length) {
    const start = xml.indexOf("<", index)
    if (start === -1) break
    if (xml.startsWith("<!--", start)) {
      const end = xml.indexOf("-->", start + 4)
      if (end === -1) break
      index = end + 3
      continue
    }
    if (xml.startsWith("<![CDATA[", start)) {
      const end = xml.indexOf("]]>", start + 9)
      if (end === -1) break
      index = end + 3
      continue
    }
    const end = tagEnd(xml, start)
    if (end === -1) break
    const inner = xml.slice(start + 1, end).trim()
    index = end + 1
    if (inner === "" || inner.startsWith("?") || inner.startsWith("!")) continue
    if (inner.startsWith("/")) {
      const name = tagName(inner.slice(1))
      if (name === "testsuite") suites.pop()
      else if (name === "testcase" && open !== undefined) {
        cases.push(finishCase(open, suites[suites.length - 1]))
        open = undefined
      }
      continue
    }
    const selfClosing = inner.endsWith("/")
    const name = tagName(inner)
    if (name === "testsuite") {
      if (!selfClosing) {
        const attrs = parseAttrs(inner)
        suites.push({ file: attr(attrs, "file"), name: attr(attrs, "name") })
      }
    } else if (name === "testcase") {
      const attrs = parseAttrs(inner)
      const scope: CaseScope = {
        name: attr(attrs, "name"),
        classname: attr(attrs, "classname"),
        file: attr(attrs, "file"),
        time: attr(attrs, "time"),
        failed: false,
        skipped: false,
      }
      // A dangling open case is dropped when another opens: only closed cases are reported.
      if (selfClosing) cases.push(finishCase(scope, suites[suites.length - 1]))
      else open = scope
    } else if (name === "failure" || name === "error") {
      if (open !== undefined) open.failed = true
    } else if (name === "skipped") {
      if (open !== undefined) open.skipped = true
    }
  }
}

/** The element name: the tag text up to the first blank, `/` or (when untrimmed) `>`. */
function tagName(inner: string): string {
  const trimmed = inner.trimStart()
  const end = trimmed.search(/[\s/>]/)
  return end === -1 ? trimmed : trimmed.slice(0, end)
}

/** Reports under `root` matching `patterns`, parsed and merged. A missing root (or no matches) is an empty report. */
export async function readJUnit(root: string, patterns: ReadonlyArray<string>): Promise<JUnitReport> {
  const files: Record<string, number> = {}
  const cases: JUnitCase[] = []
  try {
    for (const file of (await listReports(root, patterns)).slice(0, MAX_REPORT_FILES)) {
      let content: string
      try {
        content = await fsp.readFile(file, "utf8")
      } catch {
        continue // an unreadable report is skipped, never fatal
      }
      const parsed = parseJUnit(content)
      for (const [path, ms] of Object.entries(parsed.files)) files[path] = (files[path] ?? 0) + ms
      cases.push(...parsed.cases)
    }
  } catch {
    // A missing or unreadable root is an empty report, not an error.
  }
  return { files, cases }
}

/** Absolute paths of the regular files matching `patterns` under `root`, deduplicated and sorted, never outside root. */
async function listReports(root: string, patterns: ReadonlyArray<string>): Promise<string[]> {
  if (patterns.length === 0) return []
  const realRoot = await fsp.realpath(root)
  const found = typeof fsp.glob === "function" ? await viaGlob(patterns, realRoot) : await viaWalk(patterns, realRoot)
  const seen = new Set<string>()
  const kept: string[] = []
  for (const abs of found) {
    const target = await realpathOrUndefined(abs)
    if (target === undefined || (target !== realRoot && !target.startsWith(realRoot + sep))) continue
    try {
      if (!(await fsp.stat(target)).isFile() || seen.has(target)) continue
    } catch {
      continue
    }
    seen.add(target)
    kept.push(target)
  }
  kept.sort()
  return kept
}

async function viaGlob(patterns: ReadonlyArray<string>, realRoot: string): Promise<string[]> {
  const out: string[] = []
  for await (const match of fsp.glob(patterns, { cwd: realRoot })) out.push(resolve(realRoot, match))
  return out
}

/** Fallback when this Node has no `fs/promises` glob: a recursive walk with a minimal `**`/`*`/`?` matcher. */
async function viaWalk(patterns: ReadonlyArray<string>, realRoot: string): Promise<string[]> {
  const matchers = patterns.map(globToRegExp)
  const out: string[] = []
  const matches = (abs: string): boolean => matchers.some((m) => m.test(relative(realRoot, abs).split(sep).join("/")))
  const walk = async (dir: string): Promise<void> => {
    let entries
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const abs = join(dir, entry.name)
      if (entry.isSymbolicLink()) continue // never descended through nor read through here; listReports admits only in-root targets
      if (entry.isDirectory()) await walk(abs)
      else if (entry.isFile() && matches(abs)) out.push(abs)
    }
  }
  await walk(realRoot)
  return out
}

/** A glob with `**` (any run of directories, or anything), `*` and `?` (both within one segment); the rest is literal. */
function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.split(sep).join("/").replace(/^\/+/, "")
  let out = "^"
  for (let index = 0; index < normalized.length; ) {
    const ch: string | undefined = normalized[index]
    if (ch === undefined) break
    if (ch === "*") {
      if (normalized[index + 1] === "*") {
        if (normalized[index + 2] === "/") {
          out += "(.*/)?"
          index += 3
        } else {
          out += ".*"
          index += 2
        }
      } else {
        out += "[^/]*"
        index += 1
      }
    } else if (ch === "?") {
      out += "[^/]"
      index += 1
    } else if ("+.^$()|[]{}\\".includes(ch)) {
      out += `\\${ch}`
      index += 1
    } else {
      out += ch
      index += 1
    }
  }
  return new RegExp(`${out}$`)
}

async function realpathOrUndefined(path: string): Promise<string | undefined> {
  try {
    return await fsp.realpath(path)
  } catch {
    return undefined
  }
}
