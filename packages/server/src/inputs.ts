import type * as Schema from "effect/Schema"

/**
 * Validation of pipeline `inputs` (manual dispatch bodies and webhook bodies)
 * against the pipeline's `inputs` JSON Schema.
 *
 * This covers exactly the subset the pipeline package can emit (checked against
 * `Schema.toJsonSchemaDocument` on effect 4.1.7): objects with `properties`,
 * `required` and `additionalProperties`; `type` string/number/integer/boolean/
 * null/array/object; `enum`; `const`; `default`; `items`; `minimum`/`maximum`
 * (which `Int` emits); `anyOf` (which `Number` emits for its non-finite form);
 * and inert metadata (`$schema`, `title`, `description`, `$comment`, an empty
 * `definitions`). Any other keyword fails closed: the validator reports the
 * keyword and the field instead of guessing what it meant.
 *
 * Two deliberate overrides of the schema text, both load-bearing for trust:
 * - the pipeline package always emits `additionalProperties: true`, but inputs
 *   are closed: a key outside `properties` is refused, so a webhook body cannot
 *   smuggle a value no pipeline field reads. (A `Record` emits
 *   `additionalProperties` as a schema instead; those values are validated
 *   against that schema, because a map's keys are data, not fields.)
 * - Effect does not record decoding defaults in the JSON Schema (a
 *   `withDecodingDefaultKey` property is simply absent from `required`), so a
 *   missing optional without a `default` keyword is omitted, not filled. Only
 *   an explicit `default` keyword is applied. A pipeline that needs its
 *   decoding default at run time needs a plan change to record it; see the report.
 */

export interface InputProblem {
  readonly field: string
  readonly message: string
}

export type InputResult =
  | { readonly ok: true; readonly value: Record<string, Schema.Json> }
  | { readonly ok: false; readonly problems: ReadonlyArray<InputProblem> }

const META = new Set(["$schema", "title", "description", "$comment"])
const SUPPORTED = new Set([
  "type", "properties", "required", "additionalProperties", "enum", "const", "default",
  "items", "minimum", "maximum", "anyOf",
])

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const isJson = (value: unknown): value is Schema.Json => {
  if (value === null) return true
  switch (typeof value) {
    case "string": case "number": case "boolean": return true
    case "object":
      return Array.isArray(value)
        ? value.every(isJson)
        : Object.values(value as Record<string, unknown>).every(isJson)
    default: return false
  }
}

const join = (path: string, key: string): string => (path === "" ? key : `${path}.${key}`)

const fail = (problems: Array<InputProblem>, field: string, message: string): void => {
  problems.push({ field: field === "" ? "(inputs)" : field, message })
}

/** Checks one value against one property schema. Returns the validated value, or undefined on failure. */
const checkValue = (schema: Record<string, unknown>, value: unknown, field: string, problems: Array<InputProblem>): Schema.Json | undefined => {
  for (const key of Object.keys(schema)) {
    if (SUPPORTED.has(key) || META.has(key)) continue
    fail(problems, field, `unsupported keyword ${JSON.stringify(key)}: the inputs schema cannot be checked, so the inputs are refused`)
    return undefined
  }
  if ("const" in schema) {
    if (!Object.is(schema["const"], value)) {
      fail(problems, field, `must be ${JSON.stringify(schema["const"])}`)
      return undefined
    }
    return value as Schema.Json
  }
  if ("enum" in schema) {
    const allowed = schema["enum"]
    if (!Array.isArray(allowed) || !allowed.some((e) => Object.is(e, value))) {
      fail(problems, field, `must be one of ${JSON.stringify(allowed)}`)
      return undefined
    }
    return value as Schema.Json
  }
  if ("anyOf" in schema) {
    const branches = schema["anyOf"]
    if (!Array.isArray(branches)) {
      fail(problems, field, "anyOf is not an array: the inputs schema cannot be checked")
      return undefined
    }
    for (const branch of branches) {
      if (!isObject(branch)) continue
      const trial: Array<InputProblem> = []
      const out = checkValue(branch, value, field, trial)
      if (trial.length === 0 && out !== undefined) return out
    }
    fail(problems, field, "does not match any allowed form")
    return undefined
  }
  const type = schema["type"]
  switch (type) {
    case "string":
      if (typeof value !== "string") {
        fail(problems, field, "must be a string")
        return undefined
      }
      return checkBounds(schema, value, field, problems)
    case "boolean":
      if (typeof value !== "boolean") {
        fail(problems, field, "must be a boolean")
        return undefined
      }
      return value
    case "null":
      if (value !== null) {
        fail(problems, field, "must be null")
        return undefined
      }
      return null
    case "number":
      if (typeof value !== "number") {
        fail(problems, field, "must be a number")
        return undefined
      }
      return checkBounds(schema, value, field, problems)
    case "integer":
      if (typeof value !== "number" || !Number.isSafeInteger(value)) {
        fail(problems, field, "must be an integer")
        return undefined
      }
      return checkBounds(schema, value, field, problems)
    case "array": {
      if (!Array.isArray(value)) {
        fail(problems, field, "must be an array")
        return undefined
      }
      const items = schema["items"]
      if (!isObject(items)) {
        fail(problems, field, "array without an items schema cannot be checked, so the inputs are refused")
        return undefined
      }
      const out: Array<Schema.Json> = []
      value.forEach((entry, index) => {
        const checked = checkValue(items, entry, `${field}[${index}]`, problems)
        if (checked !== undefined) out.push(checked)
      })
      return problems.some((p) => p.field === field || p.field.startsWith(`${field}[`)) ? undefined : out
    }
    case "object":
      if (!isObject(value)) {
        fail(problems, field, "must be an object")
        return undefined
      }
      return checkObject(schema, value, field, problems)
    case undefined:
      // No type, no enum/const/anyOf: metadata only. Accept any JSON value.
      return isJson(value) ? value : undefined
    default:
      fail(problems, field, `unsupported type ${JSON.stringify(type)}: the inputs schema cannot be checked`)
      return undefined
  }
}

const checkBounds = (schema: Record<string, unknown>, value: string | number, field: string, problems: Array<InputProblem>): Schema.Json | undefined => {
  if (typeof value !== "number") {
    if ("minimum" in schema || "maximum" in schema) {
      fail(problems, field, "minimum/maximum on a non-number cannot be checked, so the inputs are refused")
      return undefined
    }
    return value
  }
  for (const [key, bound] of [["minimum", "at least"], ["maximum", "at most"]] as const) {
    const limit = schema[key]
    if (limit === undefined) continue
    if (typeof limit !== "number") {
      fail(problems, field, `${key} is not a number: the inputs schema cannot be checked`)
      return undefined
    }
    if (key === "minimum" ? value < limit : value > limit) {
      fail(problems, field, `must be ${bound} ${limit}`)
      return undefined
    }
  }
  return value
}

const checkObject = (schema: Record<string, unknown>, value: Record<string, unknown>, path: string, problems: Array<InputProblem>): Record<string, Schema.Json> | undefined => {
  const properties = schema["properties"]
  if (!isObject(properties)) {
    fail(problems, path, "object without a properties schema cannot be checked, so the inputs are refused")
    return undefined
  }
  const required = schema["required"] ?? []
  if (!Array.isArray(required) || !required.every((r) => typeof r === "string")) {
    fail(problems, path, "required is not a list of names: the inputs schema cannot be checked")
    return undefined
  }
  const additional = schema["additionalProperties"]
  const openMap = isObject(additional) ? additional : undefined
  if (additional !== undefined && additional !== true && additional !== false && openMap === undefined) {
    fail(problems, path, "additionalProperties is neither a schema nor a boolean: the inputs schema cannot be checked")
    return undefined
  }
  const out: Record<string, Schema.Json> = {}
  const before = problems.length
  for (const key of Object.keys(properties)) {
    const prop = properties[key]
    if (!isObject(prop)) {
      fail(problems, join(path, key), "the property schema is not an object: the inputs schema cannot be checked")
      continue
    }
    const field = join(path, key)
    if (!(key in value) || value[key] === undefined) {
      if ("default" in prop) {
        const fallback = prop["default"]
        if (!isJson(fallback)) {
          fail(problems, field, "the default is not JSON: the inputs schema cannot be checked")
          continue
        }
        const checked = checkValue(prop, fallback, field, problems)
        if (checked !== undefined) out[key] = checked
        continue
      }
      if ((required as Array<string>).includes(key)) fail(problems, field, "is required")
      continue
    }
    const checked = checkValue(prop, value[key], field, problems)
    if (checked !== undefined) out[key] = checked
  }
  for (const key of Object.keys(value)) {
    if (key in properties) continue
    if (openMap !== undefined) {
      const checked = checkValue(openMap, value[key], join(path, key), problems)
      if (checked !== undefined) out[key] = checked
      continue
    }
    // Closed even when the schema says additionalProperties: true (the pipeline
    // package always emits it): unknown keys are data no field reads.
    fail(problems, join(path, key), "is not a declared input")
  }
  return problems.length === before ? out : undefined
}

/**
 * Validates raw inputs (a dispatch body, a webhook body) against a pipeline's
 * `inputs` JSON Schema. Total: malformed schemas and malformed inputs become
 * problems, never throws. Every problem names its field.
 */
export const validateInputs = (schema: unknown, inputs: unknown): InputResult => {
  const problems: Array<InputProblem> = []
  if (!isObject(schema)) {
    return { ok: false, problems: [{ field: "(schema)", message: "the inputs schema is not an object" }] }
  }
  // A pipeline that declares no inputs has an empty schema, and takes none.
  if (Object.keys(schema).length === 0) return validateInputs({ type: "object", properties: {} }, inputs)
  for (const key of Object.keys(schema)) {
    if (SUPPORTED.has(key) || META.has(key) || key === "definitions") continue
    return { ok: false, problems: [{ field: "(schema)", message: `unsupported keyword ${JSON.stringify(key)}: the inputs schema cannot be checked` }] }
  }
  if ("definitions" in schema) {
    const definitions = schema["definitions"]
    if (!isObject(definitions) || Object.keys(definitions).length > 0) {
      return { ok: false, problems: [{ field: "(schema)", message: "definitions with references cannot be checked, so the inputs are refused" }] }
    }
  }
  if (schema["type"] !== "object") {
    return { ok: false, problems: [{ field: "(schema)", message: "the top-level inputs schema is not an object" }] }
  }
  if (!isObject(inputs)) {
    return { ok: false, problems: [{ field: "(inputs)", message: "inputs must be an object" }] }
  }
  const value = checkObject(schema, inputs, "", problems)
  return value === undefined ? { ok: false, problems } : { ok: true, value }
}
