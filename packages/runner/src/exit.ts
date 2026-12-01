/** Exit codes the control plane reads. 0 = the job reached JobEnded and everything was delivered (the verdict travels as data). */
export const EXIT = {
  ok: 0,
  internal: 1,
  config: 2,
  program: 5,
  alreadyClaimed: 9,
  leaseLost: 10,
  terminated: 143,
} as const

/** A failure that ends the process with a specific code. */
export class Exit extends Error {
  readonly code: number
  constructor(code: number, message: string) {
    super(message)
    this.code = code
    this.name = "Exit"
  }
}
