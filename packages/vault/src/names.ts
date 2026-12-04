import * as Effect from "effect/Effect"
import { VaultInvalid } from "./errors.ts"

/**
 * Secret names and values: shape rules enforced at the boundary, before any
 * crypto or storage. GitHub environment secret names allow `[A-Za-z0-9_]`; we
 * require a leading letter or underscore and cap at 128 characters so names
 * stay usable as storage keys and environment variables.
 */

const NAME = /^[A-Z_][A-Z0-9_]{0,127}$/

/** Shell and loader variables a secret must never shadow. Patterns cover the dynamic-loader prefixes too. */
const RESERVED_EXACT: ReadonlySet<string> = new Set(["PATH", "HOME", "NODE_OPTIONS"])
const RESERVED_PREFIX: ReadonlyArray<string> = ["GITHUB_", "CF_CI_", "LD_", "DYLD_"]

/** Maximum secret value: 64 KiB, measured in UTF-8 bytes for text and raw bytes for binary. */
export const MAX_VALUE_BYTES = 64 * 1024

/** Rejects empty, over-long, mis-shaped and reserved names. The name itself is echoed in no error. */
export const assertValidName = (name: string): Effect.Effect<void, VaultInvalid> => {
  if (!NAME.test(name)) return Effect.fail(new VaultInvalid({ reason: "bad-name" }))
  if (RESERVED_EXACT.has(name)) return Effect.fail(new VaultInvalid({ reason: "reserved-name" }))
  if (RESERVED_PREFIX.some((p) => name.startsWith(p))) return Effect.fail(new VaultInvalid({ reason: "reserved-name" }))
  return Effect.void
}

/** Rejects values over 64 KiB. The value is echoed in no error. */
export const assertValidValue = (value: Uint8Array): Effect.Effect<void, VaultInvalid> => {
  if (value.length > MAX_VALUE_BYTES) return Effect.fail(new VaultInvalid({ reason: "too-large" }))
  return Effect.void
}
