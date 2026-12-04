import { describe, expect, it } from "vitest"
import { validateInputs } from "../src/inputs.ts"

// Silent failures this guards, in order of harm:
// - an unknown key smuggled through a webhook body reaching a run's inputs unread by any field;
// - a wrong-typed value (a string where a number belongs) evaluated as Absent and silently skipping jobs;
// - a schema keyword the validator does not understand waved through instead of refused;
// - a missing required input starting a run that can never use it;
// - a default silently dropped, so a nightly runs with no tenant instead of "all".

// Shapes below are the JSON the pipeline package emits for these declarations
// (captured from Schema.toJsonSchemaDocument on effect 4.1.7), so the subset is
// the real one, not a mirror of the validator.
const nightly = {
  type: "object",
  properties: { tenant: { type: "string" } },
  additionalProperties: true,
}
const deploy = {
  type: "object",
  properties: {
    app: { type: "string", enum: ["web", "api"] },
    dryRun: { type: "boolean" },
    count: { type: "integer", minimum: -9007199254740991, maximum: 9007199254740991 },
    ratio: { anyOf: [{ type: "number" }, { type: "string", enum: ["Infinity", "-Infinity", "NaN"] }] },
    tags: { type: "array", items: { type: "string" } },
  },
  required: ["app", "dryRun", "count", "ratio", "tags"],
  additionalProperties: true,
}

describe("valid inputs", () => {
  it("accepts a full deploy body and passes it through unchanged", () => {
    const body = { app: "web", dryRun: false, count: 3, ratio: 0.5, tags: ["a"] }
    expect(validateInputs(deploy, body)).toEqual({ ok: true, value: body })
  })

  it("accepts the non-finite number form the pipeline package emits", () => {
    const body = { app: "api", dryRun: true, count: 0, ratio: "Infinity", tags: [] }
    expect(validateInputs(deploy, body)).toEqual({ ok: true, value: body })
  })

  it("omits a missing optional the schema records no default for", () => {
    // Effect does not record withDecodingDefaultKey in the JSON Schema, so the
    // server cannot fill it: absent stays absent, and the failure is visible here.
    expect(validateInputs(nightly, {})).toEqual({ ok: true, value: {} })
  })

  it("applies an explicit default keyword", () => {
    const schema = { type: "object", properties: { tenant: { type: "string", default: "all" } }, additionalProperties: true }
    expect(validateInputs(schema, {})).toEqual({ ok: true, value: { tenant: "all" } })
  })
})

describe("refusals name the field", () => {
  it("refuses an unknown key even though the schema says additionalProperties: true", () => {
    const result = validateInputs(nightly, { tenant: "x", image: "evil:1" })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.problems).toEqual([{ field: "image", message: "is not a declared input" }])
    }
  })

  it("refuses a wrong type, a missing required input and an out-of-range integer", () => {
    const body = { app: "web", dryRun: "yes", ratio: 1, tags: [] }
    const result = validateInputs(deploy, body)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.problems).toEqual([
        { field: "dryRun", message: "must be a boolean" },
        { field: "count", message: "is required" },
      ])
    }
    const big = validateInputs(deploy, { app: "web", dryRun: false, count: 2 ** 53, ratio: 1, tags: [] })
    expect(big.ok).toBe(false)
    if (!big.ok) expect(big.problems).toEqual([{ field: "count", message: "must be an integer" }])
  })

  it("refuses an enum violation and a bad array element with its index", () => {
    const badEnum = validateInputs(deploy, { app: "ios", dryRun: false, count: 1, ratio: 1, tags: [] })
    expect(badEnum.ok).toBe(false)
    if (!badEnum.ok) expect(badEnum.problems[0]?.field).toBe("app")
    const badItem = validateInputs(deploy, { app: "web", dryRun: false, count: 1, ratio: 1, tags: ["ok", 7] })
    expect(badItem.ok).toBe(false)
    if (!badItem.ok) expect(badItem.problems).toEqual([{ field: "tags[1]", message: "must be a string" }])
  })

  it("refuses a non-object body", () => {
    for (const body of [null, 7, "x", ["tenant"]]) {
      const result = validateInputs(nightly, body)
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.problems[0]?.field).toBe("(inputs)")
    }
  })
})

describe("fail closed on what is not understood", () => {
  it("refuses unknown keywords instead of guessing", () => {
    for (const properties of [
      { tenant: { type: "string", pattern: "^[a-z]+$" } },
      { tenant: { oneOf: [{ type: "string" }] } },
      { tenant: { $ref: "#/definitions/x" } },
    ]) {
      const result = validateInputs({ type: "object", properties, additionalProperties: true }, { tenant: "x" })
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.problems.length).toBe(1)
        expect(result.problems[0]?.message).toMatch(/unsupported keyword|references cannot be checked/)
      }
    }
  })

  it("never throws on malformed schemas or inputs", () => {
    expect(validateInputs(null, {}).ok).toBe(false)
    expect(validateInputs({ type: "object" }, {}).ok).toBe(false)
    expect(validateInputs({ type: "object", properties: 7 }, {}).ok).toBe(false)
    expect(validateInputs({ type: "object", properties: {}, required: "app" }, {}).ok).toBe(false)
    expect(validateInputs({ type: "object", properties: { a: { type: "nope" } } }, { a: 1 }).ok).toBe(false)
    expect(validateInputs({ type: "array" }, []).ok).toBe(false)
  })

  it("validates map values when additionalProperties carries a schema", () => {
    const schema = { type: "object", properties: {}, additionalProperties: { type: "string" } }
    expect(validateInputs(schema, { a: "x" })).toEqual({ ok: true, value: { a: "x" } })
    const bad = validateInputs(schema, { a: 7 })
    expect(bad.ok).toBe(false)
    if (!bad.ok) expect(bad.problems).toEqual([{ field: "a", message: "must be a string" }])
  })
})
