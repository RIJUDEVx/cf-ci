import * as Schema from "effect/Schema"

/**
 * Path globs for FilesHash / FilesChanged. Supported: `*` (within a segment), `?` (one non-slash character),
 * `**` (a whole segment: `**\/` = zero or more directories, a trailing `**` = everything below), and `{a,b}`
 * alternation (nestable). Rejected, never guessed: a leading `!`, `[...]` classes, `**` glued to other text.
 *
 * Matching is a set-of-states simulation (Thompson-style), so cost is O(path length x pattern length) with no
 * backtracking: a hostile glob cannot make it slow.
 */

export class GlobError extends Schema.TaggedError<GlobError>()("GlobError", {
  glob: Schema.String,
  reason: Schema.String,
}) {}

/** A brace-free glob, as atoms. `n` atoms => states 0..n (boundary) and n+1+k (inside a `**\/` group at k). */
type Atom =
  | { readonly k: "lit"; readonly c: string }
  | { readonly k: "one" }
  | { readonly k: "seg" }
  | { readonly k: "any" }
  | { readonly k: "dirs" }

const MAX_ALTERNATIVES = 64

const expandBraces = (glob: string, budget: { count: number }): ReadonlyArray<string> => {
  const open = glob.indexOf("{")
  if (open < 0) {
    if (glob.includes("}")) throw new GlobError({ glob, reason: "unbalanced '}'" })
    budget.count++
    if (budget.count > MAX_ALTERNATIVES) throw new GlobError({ glob, reason: `more than ${MAX_ALTERNATIVES} alternatives` })
    return [glob]
  }
  let depth = 0
  let close = -1
  const commas: Array<number> = []
  for (let i = open; i < glob.length; i++) {
    const c = glob[i]
    if (c === "{") depth++
    else if (c === "}") {
      depth--
      if (depth === 0) {
        close = i
        break
      }
    } else if (c === "," && depth === 1) commas.push(i)
  }
  if (close < 0) throw new GlobError({ glob, reason: "unbalanced '{'" })
  const prefix = glob.slice(0, open)
  const suffix = glob.slice(close + 1)
  const bounds = [open, ...commas, close]
  const out: Array<string> = []
  for (let i = 0; i + 1 < bounds.length; i++) {
    const alternative = glob.slice(bounds[i]! + 1, bounds[i + 1])
    for (const expanded of expandBraces(prefix + alternative + suffix, budget)) out.push(expanded)
  }
  return out
}

const parseAtoms = (glob: string): ReadonlyArray<Atom> => {
  const atoms: Array<Atom> = []
  let i = 0
  while (i < glob.length) {
    const c = glob[i]!
    if (c === "*") {
      if (glob[i + 1] === "*") {
        const startsSegment = i === 0 || glob[i - 1] === "/"
        if (!startsSegment) throw new GlobError({ glob, reason: "'**' must start a path segment" })
        if (glob[i + 2] === "/") {
          atoms.push({ k: "dirs" })
          i += 3
          continue
        }
        if (i + 2 !== glob.length) throw new GlobError({ glob, reason: "'**' must end the pattern or be followed by '/'" })
        atoms.push({ k: "any" })
        i += 2
        continue
      }
      atoms.push({ k: "seg" })
      i++
      continue
    }
    if (c === "?") {
      atoms.push({ k: "one" })
      i++
      continue
    }
    if (c === "[" || c === "]") throw new GlobError({ glob, reason: "character classes are not supported" })
    atoms.push({ k: "lit", c })
    i++
  }
  return atoms
}

export interface CompiledGlob {
  readonly source: string
  readonly matches: (path: string) => boolean
}

const matchAtoms = (atoms: ReadonlyArray<Atom>, path: string): boolean => {
  const n = atoms.length
  const inner = (k: number) => n + 1 + k

  const closure = (states: Set<number>): Set<number> => {
    const work = [...states]
    while (work.length > 0) {
      const s = work.pop()!
      if (s >= n) continue
      const a = atoms[s]!
      if ((a.k === "seg" || a.k === "any" || a.k === "dirs") && !states.has(s + 1)) {
        states.add(s + 1)
        work.push(s + 1)
      }
    }
    return states
  }

  let current = closure(new Set([0]))
  for (const ch of path) {
    const next = new Set<number>()
    for (const s of current) {
      if (s > n) {
        const k = s - n - 1
        if (ch !== "/") next.add(s)
        else next.add(k)
        continue
      }
      if (s === n) continue
      const a = atoms[s]!
      switch (a.k) {
        case "lit":
          if (ch === a.c) next.add(s + 1)
          break
        case "one":
          if (ch !== "/") next.add(s + 1)
          break
        case "seg":
          if (ch !== "/") next.add(s)
          break
        case "any":
          next.add(s)
          break
        case "dirs":
          if (ch !== "/") next.add(inner(s))
          break
      }
    }
    current = closure(next)
    if (current.size === 0) return false
  }
  return current.has(n)
}

/** Compiles one glob (braces expanded). Throws `GlobError` for syntax this matcher does not support. */
export const compileGlob = (glob: string): CompiledGlob => {
  if (glob.startsWith("!")) throw new GlobError({ glob, reason: "negation with '!' is not supported; use `except`" })
  const alternatives = expandBraces(glob, { count: 0 }).map(parseAtoms)
  return {
    source: glob,
    matches: (path) => alternatives.some((atoms) => matchAtoms(atoms, path)),
  }
}

/** Compiles a list; the first invalid glob throws. Admission should call this so the oracle never sees one. */
export const compileGlobs = (globs: ReadonlyArray<string>): ReadonlyArray<CompiledGlob> => globs.map(compileGlob)
