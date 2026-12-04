import * as Schema from "effect/Schema"

/**
 * Every failure this package can produce. Shapes are constant: a fixed set of
 * tags with fixed fields, never a secret value, never a plaintext fragment.
 * Callers may log these freely; tests assert no value ever appears in one.
 */
export class VaultInvalid extends Schema.TaggedError<VaultInvalid>()("VaultInvalid", {
  /** Fixed machine-readable reason (e.g. "bad-name", "reserved-name", "too-large"). */
  reason: Schema.String,
}) {}

export class VaultDecryptFailed extends Schema.TaggedError<VaultDecryptFailed>()("VaultDecryptFailed", {}) {}

/** A named thing is absent. `kind` is "environment" (no data key) or "secret". */
export class VaultNotFound extends Schema.TaggedError<VaultNotFound>()("VaultNotFound", {
  kind: Schema.String,
}) {}

/** The storage backend threw. `reason` is the backend's message; keys name only repos, environments and names. */
export class VaultStoreFailed extends Schema.TaggedError<VaultStoreFailed>()("VaultStoreFailed", {
  reason: Schema.String,
}) {}

export type VaultError = VaultInvalid | VaultDecryptFailed | VaultNotFound | VaultStoreFailed
