import type * as Schema from "effect/Schema"
import { canonicalJson } from "./decode.ts"
import type { ExprNode, ExprOp } from "./expr.ts"
import type { FilesOracle } from "./state.ts"

/**
 * Total evaluation of one expression node. Returns a JSON value or `Absent`
 * (its producer was skipped, failed, or is gone). `Absent` is contagious;
 * only `orElse` and `Status` absorb it. `and`/`or` short-circuit in the
 * value sense: an `and` containing a false is false even with an Absent
 * elsewhere, an `or` containing a true is true, otherwise Absent wins. A
 * type-mismatched operator gives Absent, never throws.
 *
 * `collect` gathers matrix outputs: its argument must be an `Output` node,
 * resolved through `env.collect` (all instances) or, failing that, through
 * `env.outputs` (a single value).
 *
 * The evaluator is a pure function of `(node, env)`: it performs no I/O, the
 * `FilesOracle` answers are computed by the caller before stepping.
 */

export type Evaluated =
  | { readonly _tag: "Value"; readonly value: Schema.Json }
  | { readonly _tag: "Absent"; readonly because: string }

export interface EvaluateEnv {
  readonly event: Readonly<Record<string, Schema.Json>>
  readonly inputs: Readonly<Record<string, Schema.Json>>
  /** Step output by full step id (`"pipeline/job/step"`); undefined when not ready. */
  readonly outputs: (step: string) => Schema.Json | undefined
  /** Job status by full job id; undefined means the job has no status yet. */
  readonly statuses: (job: string) => string | undefined
  /** All instance outputs of a matrix step; undefined when the caller cannot list them. */
  readonly collect?: (step: string) => ReadonlyArray<Schema.Json> | undefined
  readonly element?: Schema.Json
  readonly files: FilesOracle
}

/** Recursion guard: decoded plans stay far below this; deeper input yields Absent, not a crash. */
const MAX_DEPTH = 1000

const value = (v: Schema.Json): Evaluated => ({ _tag: "Value", value: v })
const absent = (because: string): Evaluated => ({ _tag: "Absent", because })

const isRecord = (v: Schema.Json): v is { readonly [key: string]: Schema.Json } =>
  typeof v === "object" && v !== null && !Array.isArray(v)

const jsonEqual = (a: Schema.Json, b: Schema.Json): boolean => canonicalJson(a) === canonicalJson(b)

const resolvePath = (root: Schema.Json, field: string): Schema.Json | undefined => {
  let current: Schema.Json = root
  for (const segment of field.split(".")) {
    if (isRecord(current)) {
      if (!(segment in current)) return undefined
      current = current[segment] as Schema.Json
    } else if (Array.isArray(current)) {
      if (!/^(0|[1-9][0-9]*)$/.test(segment)) return undefined
      const index = Number(segment)
      if (index >= current.length) return undefined
      current = current[index] as Schema.Json
    } else {
      return undefined
    }
  }
  return current
}

export const evaluate = (node: ExprNode, env: EvaluateEnv): Evaluated => run(node, env, 0)

const run = (node: ExprNode, env: EvaluateEnv, depth: number): Evaluated => {
  if (depth > MAX_DEPTH) return absent("expression too deep")
  const next = (child: ExprNode): Evaluated => run(child, env, depth + 1)
  switch (node._tag) {
    case "Literal":
      return value(node.value)
    case "Output": {
      const found = env.outputs(node.step)
      return found === undefined ? absent(`output ${node.step} is not ready`) : value(found)
    }
    case "Status":
      // Absorbing: a status is always answerable; unknown jobs read as "unknown".
      return value((env.statuses(node.job) ?? "unknown") as Schema.Json)
    case "Event": {
      const found = resolvePath(env.event, node.field)
      return found === undefined ? absent(`event field ${node.field} is absent`) : value(found)
    }
    case "Input": {
      if (!(node.name in env.inputs)) return absent(`input ${node.name} is absent`)
      return value(env.inputs[node.name] as Schema.Json)
    }
    case "Element":
      return env.element === undefined ? absent("no matrix element in scope") : value(env.element)
    case "FilesHash":
      return value(env.files.hash(node.globs) as Schema.Json)
    case "FilesChanged":
      return value(env.files.changed(node.globs, node.except) as Schema.Json)
    case "Get": {
      const of = next(node.of)
      if (of._tag === "Absent") return of
      if (isRecord(of.value)) {
        if (!(node.key in of.value)) return absent(`key ${node.key} is absent`)
        return value(of.value[node.key] as Schema.Json)
      }
      if (Array.isArray(of.value) && /^(0|[1-9][0-9]*)$/.test(node.key)) {
        const index = Number(node.key)
        if (index >= of.value.length) return absent(`index ${node.key} is out of range`)
        return value(of.value[index] as Schema.Json)
      }
      return absent("get of a non-indexable value")
    }
    case "Op":
      return runOp(node.op, node.args, env, depth)
  }
}

const runOp = (
  op: typeof ExprOp.Type,
  args: ReadonlyArray<ExprNode>,
  env: EvaluateEnv,
  depth: number,
): Evaluated => {
  const next = (child: ExprNode): Evaluated => run(child, env, depth + 1)
  switch (op) {
    case "and": {
      let sawAbsent = false
      for (const arg of args) {
        const r = next(arg)
        if (r._tag === "Absent") {
          sawAbsent = true
          continue
        }
        if (typeof r.value !== "boolean") {
          sawAbsent = true
          continue
        }
        if (!r.value) return value(false)
      }
      return sawAbsent ? absent("and of absent or non-boolean") : value(true)
    }
    case "or": {
      let sawAbsent = false
      for (const arg of args) {
        const r = next(arg)
        if (r._tag === "Absent") {
          sawAbsent = true
          continue
        }
        if (typeof r.value !== "boolean") {
          sawAbsent = true
          continue
        }
        if (r.value) return value(true)
      }
      return sawAbsent ? absent("or of absent or non-boolean") : value(false)
    }
    case "not": {
      if (args.length !== 1) return absent("not takes one argument")
      const r = next(args[0] as ExprNode)
      if (r._tag === "Absent" || typeof r.value !== "boolean") return absent("not of absent or non-boolean")
      return value(!r.value)
    }
    case "eq": {
      if (args.length !== 2) return absent("eq takes two arguments")
      const a = next(args[0] as ExprNode)
      const b = next(args[1] as ExprNode)
      if (a._tag === "Absent" || b._tag === "Absent") return absent("eq of absent")
      return value(jsonEqual(a.value, b.value))
    }
    case "lt":
    case "gt": {
      if (args.length !== 2) return absent(`${op} takes two arguments`)
      const a = next(args[0] as ExprNode)
      const b = next(args[1] as ExprNode)
      if (a._tag === "Absent" || b._tag === "Absent") return absent(`${op} of absent`)
      if (typeof a.value !== "number" || typeof b.value !== "number") return absent(`${op} of non-numbers`)
      return value(op === "lt" ? a.value < b.value : a.value > b.value)
    }
    case "in": {
      if (args.length !== 2) return absent("in takes two arguments")
      const item = next(args[0] as ExprNode)
      const list = next(args[1] as ExprNode)
      if (item._tag === "Absent" || list._tag === "Absent") return absent("in of absent")
      if (!Array.isArray(list.value)) return absent("in of a non-array")
      return value(list.value.some((entry) => jsonEqual(entry, item.value)))
    }
    case "length": {
      if (args.length !== 1) return absent("length takes one argument")
      const r = next(args[0] as ExprNode)
      if (r._tag === "Absent") return r
      if (Array.isArray(r.value)) return value(r.value.length)
      if (typeof r.value === "string") return value(r.value.length)
      return absent("length of a non-array")
    }
    case "concat": {
      let out = ""
      for (const arg of args) {
        const r = next(arg)
        if (r._tag === "Absent") return r
        if (typeof r.value !== "string" && typeof r.value !== "number" && typeof r.value !== "boolean") {
          return absent("concat of a non-primitive")
        }
        out += String(r.value)
      }
      return value(out)
    }
    case "orElse": {
      if (args.length !== 2) return absent("orElse takes two arguments")
      const first = next(args[0] as ExprNode)
      return first._tag === "Value" ? first : next(args[1] as ExprNode)
    }
    case "collect": {
      if (args.length !== 1) return absent("collect takes one argument")
      const target = args[0] as ExprNode
      if (target._tag !== "Output") return absent("collect of a non-output")
      const gathered = env.collect?.(target.step)
      if (gathered !== undefined) return value([...gathered])
      const single = env.outputs(target.step)
      if (single !== undefined) return value([single])
      return absent(`no outputs to collect for ${target.step}`)
    }
    case "startsWith": {
      if (args.length !== 2) return absent("startsWith takes two arguments")
      const a = next(args[0] as ExprNode)
      const b = next(args[1] as ExprNode)
      if (a._tag === "Absent" || b._tag === "Absent") return absent("startsWith of absent")
      if (typeof a.value !== "string" || typeof b.value !== "string") return absent("startsWith of non-strings")
      return value(a.value.startsWith(b.value))
    }
  }
}
