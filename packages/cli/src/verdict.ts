import type { JobStatus, RunStatus } from "@cf-ci/api"

/**
 * Exit codes of a verdict: 0 success, 1 failure, 2 no verdict (still running is not final, a person is needed, or the
 * API could not be asked). Anything the CLI cannot even parse exits with the framework's own code.
 */
export const EXIT_PASS = 0
export const EXIT_FAIL = 1
export const EXIT_NONE = 2

/** undefined: not final yet, keep waiting. */
export const runExit = (status: RunStatus): number | undefined => {
  switch (status) {
    case "success":
      return EXIT_PASS
    case "failure":
    case "cancelled":
    case "rejected":
      return EXIT_FAIL
    case "waiting":
      return EXIT_NONE
    case "queued":
    case "running":
      return undefined
  }
}

/** undefined: not final yet, keep waiting. `approval`, `unknown` and `skipped` need a person or never ran: no verdict. */
export const jobExit = (status: JobStatus): number | undefined => {
  switch (status) {
    case "success":
      return EXIT_PASS
    case "failure":
    case "cancelled":
      return EXIT_FAIL
    case "approval":
    case "unknown":
    case "skipped":
      return EXIT_NONE
    case "blocked":
    case "lock":
    case "lookup":
    case "starting":
    case "running":
      return undefined
  }
}
