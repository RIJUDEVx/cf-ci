import * as Schema from "effect/Schema"
import { ClaimReply, ClaimRequest, EvaluateClaim, EvaluateResult } from "@cf-ci/plan"
import { Exit, EXIT } from "./exit.ts"

/** Capped exponential backoff: 250 ms doubling to 10 s. */
export const backoffMillis = (attempt: number): number => Math.min(10_000, 250 * 2 ** Math.min(attempt, 10))

export function endpoint(base: string, path: string): string {
  return `${base}/${path}`
}

export const sleep = (millis: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, millis))

/**
 * Posts a claim and returns the JSON body. 409 means another process owns the claim: exit 9. Network errors and 5xx
 * retry forever, with backoff, because a claim is the point of no return and the runner must not give up on it.
 */
export async function postClaim(base: string, path: string, token: string, nonce: string, bootMillis: number): Promise<unknown> {
  const body = JSON.stringify(Schema.decodeUnknownSync(ClaimRequest)({ nonce, bootMillis }))
  for (let attempt = 0; ; attempt++) {
    let response: Response
    try {
      response = await fetch(endpoint(base, path), {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body,
      })
    } catch {
      await sleep(backoffMillis(attempt))
      continue
    }
    if (response.status === 409) throw new Exit(EXIT.alreadyClaimed, "attempt already claimed by another runner")
    if (response.status >= 500) {
      await sleep(backoffMillis(attempt))
      continue
    }
    if (!response.ok) throw new Exit(EXIT.config, `claim refused: HTTP ${response.status}`)
    return response.json()
  }
}

/** `POST /claim`, decoded. */
export async function claimJob(base: string, token: string, nonce: string, bootMillis: number): Promise<ClaimReply> {
  return Schema.decodeUnknownSync(ClaimReply)(await postClaim(base, "claim", token, nonce, bootMillis))
}

export async function claimEvaluate(base: string, token: string, nonce: string, bootMillis: number): Promise<EvaluateClaim> {
  return Schema.decodeUnknownSync(EvaluateClaim)(await postClaim(base, "evaluate/claim", token, nonce, bootMillis))
}

/**
 * Posts the evaluation's outcome under the lease. Network errors and 5xx retry with backoff. Any other refusal means the
 * control plane will not take this result, which is a runner error (exit 1).
 */
export async function postEvaluateResult(base: string, lease: string, body: EvaluateResult): Promise<void> {
  const json = JSON.stringify(Schema.encodeSync(EvaluateResult)(body))
  for (let attempt = 0; ; attempt++) {
    let response: Response
    try {
      response = await fetch(endpoint(base, "evaluate/result"), {
        method: "POST",
        headers: { authorization: `Bearer ${lease}`, "content-type": "application/json" },
        body: json,
      })
    } catch {
      await sleep(backoffMillis(attempt))
      continue
    }
    if (response.status >= 500) {
      await sleep(backoffMillis(attempt))
      continue
    }
    if (!response.ok) throw new Exit(EXIT.internal, `evaluation result refused: HTTP ${response.status}`)
    return
  }
}
