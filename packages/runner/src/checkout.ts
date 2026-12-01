import { sleep } from "./wire.ts"
import { existsSync } from "node:fs"
import { join } from "node:path"
import type { Redactor } from "./redact.ts"
import { runLogged } from "./process.ts"
import type { Spool } from "./spool.ts"
import { PHASE } from "./ids.ts"

export interface CheckoutOptions {
  readonly workdir: string
  readonly url: string
  readonly sha: string
  readonly depth: number
  /** The lease token. It travels in a GIT_CONFIG header, never in argv. */
  readonly lease: string
  readonly redactor: Redactor
  readonly spool: Spool
  readonly signal: AbortSignal
}

/**
 * Brings `workdir` to exactly `sha`. A repository restored from a base keeps its objects, so only the
 * missing commit is fetched. `git clean -ffd` omits `-x`, so installed dependencies (ignored files) survive.
 */
export async function checkout(options: CheckoutOptions): Promise<void> {
  const env = {
    PATH: process.env["PATH"] ?? "",
    HOME: process.env["HOME"] ?? "",
    LANG: process.env["LANG"] ?? "C",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.extraHeader",
    GIT_CONFIG_VALUE_0: `Authorization: Bearer ${options.lease}`,
  }
  const git = async (args: ReadonlyArray<string>): Promise<number | null> => {
    const result = await runLogged({
      file: "git",
      args,
      cwd: options.workdir,
      env,
      step: PHASE.checkout,
      redactor: options.redactor,
      spool: options.spool,
      signal: options.signal,
    })
    if (result.spawnError !== undefined) throw result.spawnError
    if (result.code !== 0) throw new Error(`git ${args[0] ?? ""} failed: ${result.code === null ? `signal ${result.signal}` : `exit ${result.code}`}`)
    return result.code
  }

  if (!existsSync(join(options.workdir, ".git"))) await git(["init", "--quiet"])
  const present = await runLogged({
    file: "git",
    args: ["rev-parse", "--quiet", "--verify", `${options.sha}^{commit}`],
    cwd: options.workdir,
    env,
    step: PHASE.checkout,
    redactor: options.redactor,
    spool: options.spool,
    signal: options.signal,
  })
  if (present.code !== 0) {
    const depth = options.depth > 0 ? [`--depth=${options.depth}`] : []
    // Nothing of the user's has run yet, so a failed fetch is safe to repeat.
    for (let attempt = 1; ; attempt++) {
      try {
        await git(["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", ...depth, options.url, options.sha])
        break
      } catch (error) {
        if (attempt === 5 || options.signal.aborted) throw error
        await sleep(250 * 2 ** attempt)
      }
    }
  }
  await git(["checkout", "--quiet", "--force", "--detach", options.sha])
  await git(["clean", "-ffdq"])
}
