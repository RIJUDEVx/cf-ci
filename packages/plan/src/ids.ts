import * as Schema from "effect/Schema"

export const PlanDigest = Schema.String.pipe(Schema.brand("PlanDigest")) // sha256 of canonical JSON
export type PlanDigest = typeof PlanDigest.Type
export const BundleDigest = Schema.String.pipe(Schema.brand("BundleDigest"))
export type BundleDigest = typeof BundleDigest.Type
export const NodeId = Schema.String.pipe(Schema.brand("NodeId")) // "check/install/affected"
export type NodeId = typeof NodeId.Type
export const AttemptId = Schema.String.pipe(Schema.brand("AttemptId"))
export type AttemptId = typeof AttemptId.Type
export const RunId = Schema.String.pipe(Schema.brand("RunId"))
export type RunId = typeof RunId.Type
