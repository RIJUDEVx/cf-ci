import type { SyncRequest } from "@cf-ci/plan"
import type { Redactor } from "./redact.ts"
import type { Spool } from "./spool.ts"
import { nodeId } from "./ids.ts"

type WireEvent = (typeof SyncRequest.Type)["events"][number]

/** Output per step and stream beyond this is discarded after one notice. */
export const OUTPUT_CAP_BYTES = 16 * 1024 * 1024

/**
 * One stdout or stderr stream of one step. Emits `Log` events whose `offset` is the raw byte offset of
 * the first byte in the event, so redaction never shifts an offset. Redaction holds back the bytes that
 * might begin a secret until the next chunk (or the end) proves they do not.
 */
export class LogStream {
  readonly #step: string
  readonly #fd: "stdout" | "stderr"
  readonly #redactor: Redactor
  readonly #spool: Spool
  #held: Buffer = Buffer.alloc(0)
  #offset = 0
  #received = 0
  #truncated = false

  constructor(step: string, fd: "stdout" | "stderr", redactor: Redactor, spool: Spool) {
    this.#step = step
    this.#fd = fd
    this.#redactor = redactor
    this.#spool = spool
  }

  async write(chunk: Buffer): Promise<void> {
    const room = OUTPUT_CAP_BYTES - this.#received
    const keep = chunk.length <= room ? chunk : chunk.subarray(0, Math.max(0, room))
    if (keep.length > 0) {
      this.#received += keep.length
      await this.#emit(keep, false)
    }
    if (keep.length < chunk.length && !this.#truncated) {
      this.#truncated = true
      await this.#spool.append(notice(`output truncated after ${OUTPUT_CAP_BYTES} bytes; the rest is discarded`))
    }
  }

  async end(): Promise<void> {
    await this.#emit(Buffer.alloc(0), true)
  }

  async #emit(chunk: Buffer, final: boolean): Promise<void> {
    const buffer = this.#held.length === 0 ? chunk : Buffer.concat([this.#held, chunk])
    const requested = final ? buffer.length : Math.max(0, buffer.length - this.#redactor.holdback)
    const { cut, out } = this.#redactor.apply(buffer, requested)
    this.#held = Buffer.from(buffer.subarray(cut))
    if (cut === 0) return
    const event: WireEvent = {
      _tag: "Log",
      step: nodeId(this.#step),
      fd: this.#fd,
      offset: this.#offset,
      data: out.toString("utf8"),
    }
    this.#offset += cut
    await this.#spool.append(event)
  }
}

/** A warning shown to the person reading the run, not part of the output bytes. */
export function notice(message: string): WireEvent {
  return { _tag: "Annotation", level: "warning", file: "", line: 0, message }
}
