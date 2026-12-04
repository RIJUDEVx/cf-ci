import * as Schema from "effect/Schema"
import { NodeId } from "@cf-ci/plan"

/** Step ids the runner emits for its own phases. Plan step ids are the control plane's, and reach us through the claim. */
export const PHASE = {
  checkout: "cf-ci/checkout",
  base: "cf-ci/base",
  cacheRestore: "cf-ci/cache-restore",
  cacheSave: "cf-ci/cache-save",
  /** A dynamic split: one line per batch, so the balance between machines is readable afterwards. */
  batch: "cf-ci/batch",
} as const

export const nodeId = (id: string): typeof NodeId.Type => Schema.decodeUnknownSync(NodeId)(id)
