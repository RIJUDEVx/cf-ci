import { describe, expect, it } from "vitest"
import type * as Schema from "effect/Schema"
import { evaluate } from "../src/index.ts"
import type { Evaluated, EvaluateEnv, FilesOracle } from "../src/index.ts"
import type { ExprNode } from "../src/index.ts"

// Ways evaluation can go wrong, as a table: Absent must be contagious except
// through orElse and Status; and/or short-circuit with a decisive boolean;
// type mismatches give Absent, never a throw.

const files: FilesOracle = {
  hash: (globs) => `hash:${globs.join(",")}`,
  changed: (globs) => globs.some((g) => g.includes("src")),
  list: (globs) => globs.filter((g) => g.includes("src")).map((g) => `file:${g}`),
}

const baseEnv = (overrides?: Partial<EvaluateEnv>): EvaluateEnv => ({
  event: {},
  inputs: {},
  outputs: () => undefined,
  statuses: () => undefined,
  files,
  timings: () => ({}),
  ...overrides,
})

const lit = (value: Schema.Json): ExprNode => ({ _tag: "Literal", value })
const op = (name: "eq" | "lt" | "gt" | "and" | "or" | "not" | "in" | "length" | "concat" | "orElse" | "collect" | "startsWith", args: ReadonlyArray<ExprNode>): ExprNode => ({
  _tag: "Op",
  op: name,
  args: [...args],
})
const absentNode: ExprNode = { _tag: "Input", name: "missing" }

const isAbsent = (evaluated: Evaluated): boolean => evaluated._tag === "Absent"
const valueOf = (evaluated: Evaluated): Schema.Json => {
  if (evaluated._tag !== "Value") throw new Error(`expected Value, got Absent: ${evaluated.because}`)
  return evaluated.value
}

describe("leaves", () => {
  it("evaluates literals", () => {
    expect(valueOf(evaluate(lit(42), baseEnv()))).toBe(42)
  })

  it("reads ready outputs and reports missing ones Absent", () => {
    const env = baseEnv({ outputs: (step) => (step === "check/a/out" ? [1, 2] : undefined) })
    expect(valueOf(evaluate({ _tag: "Output", step: "check/a/out" }, env))).toEqual([1, 2])
    expect(isAbsent(evaluate({ _tag: "Output", step: "check/a/other" }, env))).toBe(true)
  })

  it("Status absorbs the unknown into unknown", () => {
    const env = baseEnv({ statuses: (job) => (job === "check/a" ? "success" : undefined) })
    expect(valueOf(evaluate({ _tag: "Status", job: "check/a" }, env))).toBe("success")
    expect(valueOf(evaluate({ _tag: "Status", job: "check/gone" }, env))).toBe("unknown")
    // Even an Absent-looking job never yields Absent through Status.
    expect(isAbsent(evaluate({ _tag: "Status", job: "check/gone" }, env))).toBe(false)
  })

  it("resolves dotted event fields and reports missing ones Absent", () => {
    const env = baseEnv({ event: { sha: "abc", pullRequest: { title: "hi", labels: ["a", "b"] } } })
    expect(valueOf(evaluate({ _tag: "Event", field: "pullRequest.title" }, env))).toBe("hi")
    expect(valueOf(evaluate({ _tag: "Event", field: "pullRequest.labels" }, env))).toEqual(["a", "b"])
    expect(isAbsent(evaluate({ _tag: "Event", field: "pullRequest.draft" }, env))).toBe(true)
    expect(isAbsent(evaluate({ _tag: "Event", field: "deployment.id" }, env))).toBe(true)
  })

  it("reads inputs and reports missing ones Absent", () => {
    const env = baseEnv({ inputs: { app: "web" } })
    expect(valueOf(evaluate({ _tag: "Input", name: "app" }, env))).toBe("web")
    expect(isAbsent(evaluate(absentNode, env))).toBe(true)
  })

  it("reads the matrix element when one is in scope", () => {
    expect(valueOf(evaluate({ _tag: "Element" }, baseEnv({ element: { name: "x" } })))).toEqual({ name: "x" })
    expect(isAbsent(evaluate({ _tag: "Element" }, baseEnv()))).toBe(true)
  })

  it("answers file facts from the oracle, never Absent", () => {
    const env = baseEnv()
    expect(valueOf(evaluate({ _tag: "FilesHash", globs: ["a", "b"] }, env))).toBe("hash:a,b")
    expect(valueOf(evaluate({ _tag: "FilesChanged", globs: ["src/**"], except: [] }, env))).toBe(true)
    expect(valueOf(evaluate({ _tag: "FilesChanged", globs: ["docs/**"], except: [] }, env))).toBe(false)
  })
})

describe("Get", () => {
  const env = baseEnv()
  it("walks objects and arrays", () => {
    expect(valueOf(evaluate({ _tag: "Get", of: lit({ a: { b: 1 } }), key: "a" }, env))).toEqual({ b: 1 })
    expect(valueOf(evaluate({ _tag: "Get", of: lit(["x", "y"]), key: "1" }, env))).toBe("y")
  })

  it("gives Absent for missing keys, bad indices and non-indexables", () => {
    expect(isAbsent(evaluate({ _tag: "Get", of: lit({ a: 1 }), key: "b" }, env))).toBe(true)
    expect(isAbsent(evaluate({ _tag: "Get", of: lit(["x"]), key: "5" }, env))).toBe(true)
    expect(isAbsent(evaluate({ _tag: "Get", of: lit(7), key: "x" }, env))).toBe(true)
    expect(isAbsent(evaluate({ _tag: "Get", of: lit("s"), key: "0" }, env))).toBe(true)
    expect(isAbsent(evaluate({ _tag: "Get", of: absentNode, key: "a" }, env))).toBe(true)
  })
})

describe("and/or short-circuit", () => {
  const env = baseEnv()
  const t = lit(true)
  const f = lit(false)
  const a = absentNode

  it("and: false wins over Absent, otherwise Absent wins over true", () => {
    expect(valueOf(evaluate(op("and", [f, a]), env))).toBe(false)
    expect(valueOf(evaluate(op("and", [a, f]), env))).toBe(false)
    expect(isAbsent(evaluate(op("and", [t, a]), env))).toBe(true)
    expect(isAbsent(evaluate(op("and", [a, t]), env))).toBe(true)
    expect(valueOf(evaluate(op("and", [t, t]), env))).toBe(true)
    expect(valueOf(evaluate(op("and", []), env))).toBe(true)
    expect(isAbsent(evaluate(op("and", [t, lit(1)]), env))).toBe(true)
  })

  it("or: true wins over Absent, otherwise Absent wins over false", () => {
    expect(valueOf(evaluate(op("or", [t, a]), env))).toBe(true)
    expect(valueOf(evaluate(op("or", [a, t]), env))).toBe(true)
    expect(isAbsent(evaluate(op("or", [f, a]), env))).toBe(true)
    expect(isAbsent(evaluate(op("or", [a, f]), env))).toBe(true)
    expect(valueOf(evaluate(op("or", [f, f]), env))).toBe(false)
    expect(valueOf(evaluate(op("or", []), env))).toBe(false)
  })
})

describe("operators", () => {
  const env = baseEnv()

  it("not negates booleans, Absent otherwise", () => {
    expect(valueOf(evaluate(op("not", [lit(true)]), env))).toBe(false)
    expect(isAbsent(evaluate(op("not", [absentNode]), env))).toBe(true)
    expect(isAbsent(evaluate(op("not", [lit(1)]), env))).toBe(true)
    expect(isAbsent(evaluate(op("not", []), env))).toBe(true)
    expect(isAbsent(evaluate(op("not", [lit(true), lit(false)]), env))).toBe(true)
  })

  it("eq compares by value across types, Absent only on Absent", () => {
    expect(valueOf(evaluate(op("eq", [lit(1), lit(1)]), env))).toBe(true)
    expect(valueOf(evaluate(op("eq", [lit(1), lit("1")]), env))).toBe(false)
    expect(valueOf(evaluate(op("eq", [lit({ a: [1] }), lit({ a: [1] })]), env))).toBe(true)
    expect(isAbsent(evaluate(op("eq", [absentNode, lit(1)]), env))).toBe(true)
  })

  it("lt/gt compare numbers, Absent otherwise", () => {
    expect(valueOf(evaluate(op("gt", [lit(2), lit(1)]), env))).toBe(true)
    expect(valueOf(evaluate(op("lt", [lit(2), lit(1)]), env))).toBe(false)
    expect(isAbsent(evaluate(op("lt", [lit("b"), lit("a")]), env))).toBe(true)
    expect(isAbsent(evaluate(op("gt", [absentNode, lit(1)]), env))).toBe(true)
  })

  it("in tests membership in an array", () => {
    expect(valueOf(evaluate(op("in", [lit("a"), lit(["a", "b"])]), env))).toBe(true)
    expect(valueOf(evaluate(op("in", [lit("z"), lit(["a", "b"])]), env))).toBe(false)
    expect(isAbsent(evaluate(op("in", [lit("a"), lit("ab")]), env))).toBe(true)
    expect(isAbsent(evaluate(op("in", [absentNode, lit([])]), env))).toBe(true)
  })

  it("length counts arrays and strings", () => {
    expect(valueOf(evaluate(op("length", [lit([1, 2, 3])]), env))).toBe(3)
    expect(valueOf(evaluate(op("length", [lit("hi")]), env))).toBe(2)
    expect(isAbsent(evaluate(op("length", [lit(4)]), env))).toBe(true)
    expect(isAbsent(evaluate(op("length", [absentNode]), env))).toBe(true)
  })

  it("concat joins primitives, Absent on objects", () => {
    expect(valueOf(evaluate(op("concat", [lit("a-"), lit(1), lit(true)]), env))).toBe("a-1true")
    expect(isAbsent(evaluate(op("concat", [lit({}), lit("x")]), env))).toBe(true)
    expect(isAbsent(evaluate(op("concat", [absentNode, lit("x")]), env))).toBe(true)
  })

  it("orElse absorbs Absent", () => {
    expect(valueOf(evaluate(op("orElse", [lit(1), lit(2)]), env))).toBe(1)
    expect(valueOf(evaluate(op("orElse", [absentNode, lit(2)]), env))).toBe(2)
    expect(isAbsent(evaluate(op("orElse", [absentNode, absentNode]), env))).toBe(true)
  })

  it("startsWith compares strings", () => {
    expect(valueOf(evaluate(op("startsWith", [lit("[All] x"), lit("[All]")]), env))).toBe(true)
    expect(valueOf(evaluate(op("startsWith", [lit("x"), lit("[All]")]), env))).toBe(false)
    expect(isAbsent(evaluate(op("startsWith", [lit(1), lit("x")]), env))).toBe(true)
  })

  it("collect gathers matrix outputs", () => {
    const target: ExprNode = { _tag: "Output", step: "check/m/out" }
    const withCollect = baseEnv({ collect: (step) => (step === "check/m/out" ? [1, 2, 3] : undefined) })
    expect(valueOf(evaluate(op("collect", [target]), withCollect))).toEqual([1, 2, 3])
    const single = baseEnv({ outputs: (step) => (step === "check/m/out" ? 9 : undefined) })
    expect(valueOf(evaluate(op("collect", [target]), single))).toEqual([9])
    expect(isAbsent(evaluate(op("collect", [target]), baseEnv()))).toBe(true)
    expect(isAbsent(evaluate(op("collect", [lit(1)]), withCollect))).toBe(true)
  })

  it("never throws on deep input: depth over the cap is Absent", () => {
    let deep: ExprNode = lit(true)
    for (let i = 0; i < 5000; i++) deep = { _tag: "Get", of: deep, key: "x" }
    expect(isAbsent(evaluate(deep, baseEnv()))).toBe(true)
  })
})
