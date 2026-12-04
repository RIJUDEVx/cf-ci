import type { ExprNode } from "@cf-ci/plan"
import type { Json } from "effect/Schema"

/**
 * How the runner reads `ClaimReply.values`.
 *
 * The control plane evaluates every non-literal expression a job's steps mention and sends the results
 * in `values`. Each key is `${stepId}#${field}`, where `field` is a JSON Pointer (RFC 6901: `~` becomes
 * `~0`, `/` becomes `~1`) into the step:
 *
 *   `${id}#when`           the step's `when`
 *   `${id}#argv/<i>`       element i of an Exec `argv`
 *   `${id}#args/<i>`       element i of a Shell `args`
 *   `${id}#path`           an ArtifactPut `path`
 *   `${id}#from`           (unused: an ArtifactGet `from` is resolved by the control plane into the
 *                          claim's `artifacts` map, never into values, so a sandbox cannot forge it)
 *   `${id}#markdown`       a Summary `markdown`
 *   `${id}#input/<name>`   a Program `input` field
 *
 * A `Literal` expression is read from the plan itself, so it needs no key. A missing key means Absent.
 * For `when`, Absent means the default: run unless an earlier step failed. Any other Absent value fails the
 * step as unresolved. JSON has no Absent, so the control plane must send `false` for a `when` that
 * evaluates to Absent, and must not omit it.
 *
 * Values are JSON: a string, number or boolean is used as text for argv; anything else fails the step.
 */
export const valueKey = (stepId: string, ...field: ReadonlyArray<string | number>): string =>
  `${stepId}#${field.map((part) => String(part).replaceAll("~", "~0").replaceAll("/", "~1")).join("/")}`

/** The value of one expression, or `undefined` when it is Absent. */
export function resolveExpr(expr: ExprNode, key: string, values: Readonly<Record<string, Json>>): Json | undefined {
  if (expr._tag === "Literal") return expr.value
  return Object.hasOwn(values, key) ? values[key] : undefined
}
