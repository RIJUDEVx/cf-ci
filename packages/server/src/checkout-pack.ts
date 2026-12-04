import { metaOf, type Bucket } from "@cf-ci/blobs"
import { fetchPack, noRedirectTransport } from "@cf-ci/github"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Redacted from "effect/Redacted"
import { sha256 } from "./util.ts"

/**
 * The pack a machine's checkout needs, made while the machine boots. One GitHub round trip plus the pack
 * GitHub makes costs about what the runner's own fetch would, so the only gain is that it happens beside the
 * boot instead of after it; the runner then takes the pack from R2 in one hop.
 */
export interface StoredPack {
  readonly object: string
  readonly sha256: string
  readonly bytes: number
}

/**
 * How long a launch holds its claim for the pack, from launch. The runner asks for its claim about 0.6-0.75 s
 * after launch (start, boot, load); a pack that is not ready by then would reach it later than its own fetch
 * would have finished, so it is dropped and the runner fetches.
 */
export const PACK_WAIT_MILLIS = 700

/**
 * Fetches the pack and stores it. Undefined on any failure — too large, GitHub refused, R2 refused — and the
 * claim then carries no pack, so the runner fetches the commit itself exactly as it did before.
 */
export const makeCheckoutPack = async (input: {
  readonly bucket: Bucket
  readonly repository: string
  readonly sha: string
  readonly depth: number
  readonly token: (contents: "read" | "write") => Effect.Effect<Redacted.Redacted<string>, unknown>
}): Promise<StoredPack | undefined> => {
  // Under `artifact/`, whose lifecycle rule deletes it after 14 days: a pack is worth one run, and nothing reads a
  // stale one because only a claim names it. Keyed by repository, commit and depth, so a re-run finds it already made.
  const object = `artifact/${await sha256(`checkout-pack\n${input.repository}\n${input.sha}\n${input.depth}`)}/checkout.pack`
  const held = await input.bucket.head(object).catch(() => null)
  const known = held === null ? undefined : metaOf(held)["sha256"]
  if (held !== null && known !== undefined && known !== "") return { object, sha256: known, bytes: held.size }
  const exit = await Effect.runPromiseExit(
    fetchPack({ repository: input.repository, sha: input.sha, depth: input.depth, token: input.token }).pipe(
      Effect.provide(noRedirectTransport),
    ),
  )
  if (Exit.isFailure(exit)) return undefined
  const pack = exit.value
  const digest = await sha256(pack)
  const stored = await input.bucket.put(object, pack, {
    customMetadata: { sha256: digest, uploadedAt: String(Date.now()) },
    httpMetadata: { contentType: "application/octet-stream" },
  }).catch(() => null)
  return stored === null ? undefined : { object, sha256: digest, bytes: stored.size }
}
