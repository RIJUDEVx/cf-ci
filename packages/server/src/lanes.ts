/** Which deliveries must run in order, and which may run together. Pure: no IO
 *  and no clock. The hub filters retry-waiting rows before calling `next`,
 *  so a waiting row neither blocks its lane nor is overtaken by it. */

/** Everything `laneOf` reads. A full `DeliveryEvent` fits, as does the manual
 *  synthetic `{ kind: "manual", dispatch }`, which carries no sha or id. */
export interface LaneInput {
  readonly kind?: string | undefined
  readonly ref?: string | undefined
  readonly fork?: boolean | undefined
  readonly headSha?: string | undefined
  readonly deliveryId?: string | undefined
  readonly pullRequest?: {
    readonly number: number
    readonly headRef: string
    readonly headRepo: { readonly id: number; readonly fullName: string | undefined } | null
  } | undefined | null
  readonly dispatch?: string | undefined
}

/** The ordering key of one delivery. Same-lane deliveries never run together,
 *  and an earlier pending delivery of a lane runs before any later one. */
export const laneOf = (event: LaneInput): string => {
  // A push governs its ref, so it shares the lane with the same-repo pull
  // requests off that ref: they would otherwise race on the same branch.
  if (event.kind === "push") return event.ref ?? shaLane(event)
  if (event.kind === "pull_request" && event.pullRequest !== undefined && event.pullRequest !== null) {
    const pr = event.pullRequest
    // A fork's branch name means nothing in this repository, and a deleted
    // head repository has no ref at all: order by pull request number instead.
    if (event.fork === true || pr.headRepo === undefined || pr.headRepo === null) return `pull/${pr.number}`
    return pr.headRef ?? `pull/${pr.number}`
  }
  return shaLane(event)
}

const shaLane = (event: LaneInput): string => {
  if (event.headSha !== undefined && event.headSha !== "") return `sha:${event.headSha}`
  if (event.deliveryId !== undefined && event.deliveryId !== "") return `delivery:${event.deliveryId}`
  // A manual dispatch carries neither: its dispatch id names its delivery.
  if (event.dispatch !== undefined && event.dispatch !== "") return `manual:${event.dispatch}`
  return "delivery:unknown"
}

/** A delivery ready to start now: anything waiting for its retry time is
 *  already filtered out, so every row here may start subject to lanes. */
export interface PendingRow {
  readonly id: string
  readonly lane: string
}

/** Which pending rows, in arrival order, may start now: at most `limit`
 *  minus the lanes already running, never two of one lane, and never a row
 *  while an earlier pending row of its lane still waits. */
export const next = (pending: ReadonlyArray<PendingRow>, inFlight: ReadonlySet<string>, limit: number): ReadonlyArray<PendingRow> => {
  const slots = limit - inFlight.size
  if (slots <= 0) return []
  const seen = new Set<string>()
  const out: Array<PendingRow> = []
  for (const row of pending) {
    if (out.length >= slots) break
    if (seen.has(row.lane)) continue
    seen.add(row.lane)
    if (inFlight.has(row.lane)) continue
    out.push(row)
  }
  return out
}
