import type * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import type { PlanJob, PlanTrigger } from "./plan.ts"
import { PlanNetwork, PlanSecret } from "./plan.ts"

/** Where the DEFINITION came from. Not who pressed the button. */
export type Provenance = "protected" | "member" | "fork"

export interface AdmissionRequest {
  readonly repository: string
  readonly pipeline: string
  readonly provenance: Provenance
  /** Where the CODE a job checks out came from. Secrets need this AND `provenance` to be allowed. */
  readonly code: { readonly provenance: Provenance; readonly ref: string; readonly sha: string }
  readonly actor: { readonly kind: "github" | "access" | "webhook" | "schedule"; readonly id: string }
  readonly event: typeof PlanTrigger.Type["_tag"]
  readonly job: PlanJob
}
/** Everything a job may do. The executor can only do what is in here; nothing consults the plan again. */
export const Grant = Schema.Struct({
  environments: Schema.Array(Schema.String),
  secrets: Schema.Array(PlanSecret),
  secretFallback: Schema.Literals(["reject", "env"]),
  network: PlanNetwork,
  cacheRead: Schema.Array(Schema.String), // scopes, ordered
  cacheWrite: Schema.Option(Schema.String),
  github: Schema.Record(Schema.String, Schema.Literals(["read", "write"])),
  privileged: Schema.Boolean,
  start: Schema.Literals(["automatic", "needs-approval"]),
  maxMillis: Schema.Int,
})
export type Grant = typeof Grant.Type
export class Denied extends Schema.TaggedError<Denied>()("Denied", { reason: Schema.String }) {}
export interface Policy {
  readonly grant: (request: AdmissionRequest) => Effect.Effect<Grant, Denied>
  /** Which commit's plan governs a pull request. Default: head for member, base for fork. */
  readonly definition?: (p: Provenance, pipeline: string) => "head" | "base"
}
