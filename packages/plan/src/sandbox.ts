import type * as Effect from "effect/Effect"
import type * as Option from "effect/Option"
import type * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import type * as Stream from "effect/Stream"
import type { AttemptId } from "./ids.ts"
import type { PlanJob, PlanNetwork } from "./plan.ts"

export type Liveness = "running" | "stopped" | "absent"
export interface Capabilities {
  /** "linux" runs the runner and any OCI image. "wasm" (Rivet agentOS) runs JS steps on `Image.host` only. */
  readonly kernel: "linux" | "wasm"
  readonly arch: ReadonlyArray<"amd64" | "arm64">
  readonly chroot: boolean // root + mount namespace: OCI images and services as root filesystems
  readonly egress: "deny" | "hosts" | "open-only" // strongest rule the platform enforces
  readonly injection: boolean // can set headers on outgoing HTTPS outside the sandbox
  readonly snapshot: boolean
  readonly maxMillis: number
  readonly maxMachine: PlanJob["machine"]
  readonly nestedContainers: boolean
}
export interface LaunchSpec {
  readonly attempt: AttemptId // idempotency key and label; launching twice yields at most one claim
  readonly machine: PlanJob["machine"]
  readonly from: Option.Option<SnapshotRef>
  readonly egress: typeof PlanNetwork.Type // control-plane host is always allowed
  readonly injections: ReadonlyArray<{ readonly host: string; readonly header: string; readonly value: Effect.Effect<Redacted.Redacted<string>, unknown> }>
  readonly deadlineMillis: number // enforced by the platform as well
  /** Only these two reach the sandbox's environment. Everything else arrives by `claim`. */
  readonly boot: { readonly url: string; readonly claimToken: Redacted.Redacted<string> }
}
export interface SnapshotRef { readonly platform: string; readonly value: Schema.Json; readonly expiresAt: number }
export class LaunchError extends Schema.TaggedError<LaunchError>()("LaunchError", {
  /** "full": this install's own limit on machines. It is a queue, not a failure. */
  kind: Schema.Literals(["full", "capacity", "rate-limited", "rejected", "ambiguous", "snapshot-gone"]), message: Schema.String,
}) {}
export class PlatformError extends Schema.TaggedError<PlatformError>()("PlatformError", { message: Schema.String }) {}

export interface SandboxPlatform {
  readonly name: string
  readonly capabilities: Capabilities
  readonly launch: (spec: LaunchSpec) => Effect.Effect<Schema.Json, LaunchError>
  /** Also re-arms whatever the platform forgets (Cloudflare: inactivity timeout, interception). Called every 30 s. */
  readonly touch: (sandbox: Schema.Json) => Effect.Effect<Liveness, PlatformError>
  /** Idempotent by attempt, so it also covers a launch whose reply was lost. */
  readonly destroy: (attempt: AttemptId) => Effect.Effect<void, PlatformError>
  /** Everything this install started. The sweeper destroys what no live attempt owns. */
  readonly list: Stream.Stream<{ readonly attempt: AttemptId; readonly startedAt: number }, PlatformError>
  readonly snapshot?: (sandbox: Schema.Json) => Effect.Effect<SnapshotRef, PlatformError>
}
