/**
 * The queue of one dynamic `Job.split`, as the `Run` Durable Object holds it.
 *
 * The files of the split are batches, each held by at most one machine. The Run is the only writer, so a batch
 * cannot be handed to two machines, and every transition below is a function of the rows and one ask. Two defects
 * matter more than anything here, and each one costs a run its evidence:
 * - a batch handed out twice, or a batch returned to the queue after it ran: a file runs twice, or the report of a
 *   failing test is thrown away with the machine that found it;
 * - a repeated ask answered with a second batch: the machine that asked twice runs one batch and the other is held
 *   by a machine that will never run it, so those files never run at all.
 */

export interface Batch {
  readonly id: number
  readonly files: ReadonlyArray<string>
  /** The attempt holding it; null while it waits in the queue. */
  readonly attempt: string | null
  /** True once the attempt that held it reported: those files ran, and are never handed out again. */
  readonly done: boolean
}

export type Queue = ReadonlyArray<Batch>

export type BatchAnswer = { readonly done: true } | { readonly id: number; readonly files: ReadonlyArray<string> }

/**
 * The batch one ask gets, and the queue after it. `saved` is what an earlier ask with the same request id answered: a
 * batch, or `null` for done, and that answer repeats. A request is a machine's place in the queue, not a token to
 * spend again: answered twice, the second answer would be a batch the first machine cannot run while it waits for a
 * third, and the files of the batch in between would never run at all.
 *
 * Otherwise the oldest batch nobody holds, so the longest files start first and a machine that finishes early takes the
 * shortest work left. A batch that everyone holds ends the queue for this machine: `done`.
 */
export const takeBatch = (
  queue: Queue,
  ask: { readonly attempt: string; readonly saved: number | null | undefined },
): { readonly queue: Queue; readonly answer: BatchAnswer } => {
  if (ask.saved === null) return { queue, answer: { done: true } }
  const saved = ask.saved === undefined ? undefined : queue.find((row) => row.id === ask.saved)
  if (saved !== undefined) return { queue, answer: { id: saved.id, files: saved.files } }
  const next = queue.find((row) => !row.done && row.attempt === null)
  if (next === undefined) return { queue, answer: { done: true } }
  return {
    queue: queue.map((row) => (row.id === next.id ? { ...row, attempt: ask.attempt } : row)),
    answer: { id: next.id, files: next.files },
  }
}

/**
 * The attempt ended without a report: the batch it still held goes back for another machine. A batch it already
 * reported stays done, because re-running files that ran costs a machine and changes no verdict.
 */
export const lost = (queue: Queue, attempt: string): Queue =>
  queue.map((row) => (row.attempt === attempt && !row.done ? { ...row, attempt: null } : row))

/**
 * The batch this attempt held is finished: it asked for the next one, or it reported. No later machine runs those files.
 * A machine that is lost instead goes through `lost`, and a batch it handed back first is not this.
 */
export const settled = (queue: Queue, attempt: string): Queue =>
  queue.map((row) => (row.attempt === attempt && !row.done ? { ...row, done: true } : row))

/** The rows a transition changed, in queue order, for the ones that must be written. */
export const changedRows = (before: Queue, after: Queue): Queue =>
  after.filter((row, index) => row !== before[index])
