import { downloadVerified } from "./archive.ts"
import { sleep } from "./wire.ts"
import { existsSync } from "node:fs"
import { mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { LogStream } from "./logstream.ts"
import type { Redactor } from "./redact.ts"
import { runLogged, spawnGroup, terminateGroup } from "./process.ts"
import type { Spool } from "./spool.ts"
import { PHASE } from "./ids.ts"

/** A pack the control plane made for this commit while the machine booted: a presigned GET, its digest and its size. */
export interface CheckoutPack {
  readonly url: string
  readonly sha256: string
  readonly bytes: number
}

export interface CheckoutOptions {
  readonly workdir: string
  readonly url: string
  readonly sha: string
  readonly depth: number
  /** The lease token. It travels in a GIT_CONFIG header, never in argv. */
  readonly lease: string
  /** Only ever for `depth: 1`: a pack of one commit, which makes that commit shallow and nothing else. */
  readonly pack?: CheckoutPack | undefined
  readonly redactor: Redactor
  readonly spool: Spool
  readonly signal: AbortSignal
}

/** A shallow file holding the boundaries the base already had plus the one this fetch adds. The temporary name is
 *  not git's own `shallow.lock`, so a crash here never stops a later git from writing the file. */
const markShallow = async (workdir: string, sha: string): Promise<void> => {
  const file = join(workdir, ".git", "shallow")
  const known = (await readFile(file, "utf8").catch(() => "")).split("\n").map((line) => line.trim()).filter((line) => line !== "")
  if (known.includes(sha)) return
  const temporary = join(workdir, ".git", "cf-ci-shallow")
  await writeFile(temporary, `${[...known, sha].sort().join("\n")}\n`)
  await rename(temporary, file)
}

const mib = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(1)} MiB`

/**
 * Brings `workdir` to exactly `sha`. A repository restored from a base keeps its objects, so only the
 * missing commit is fetched. `git clean -ffd` omits `-x`, so installed dependencies (ignored files) survive.
 *
 * A claim may carry a pack of that commit, made while the machine booted: importing it costs no GitHub round
 * trip. The pack is only ever speed, so a truncated one, a download that fails, a pack without the commit or a
 * checkout that fails on its objects all fall back to the fetch below. The commit checked out is always the
 * claim's `sha`, never whatever a pack happened to contain.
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
  const log = new LogStream(PHASE.checkout, "stdout", options.redactor, options.spool)
  const run = (args: ReadonlyArray<string>) => runLogged({
    file: "git",
    args,
    cwd: options.workdir,
    env,
    step: PHASE.checkout,
    redactor: options.redactor,
    spool: options.spool,
    signal: options.signal,
  })
  const git = async (args: ReadonlyArray<string>): Promise<number | null> => {
    const result = await run(args)
    if (result.spawnError !== undefined) throw result.spawnError
    if (result.code !== 0) throw new Error(`git ${args.find((a) => a !== "-c" && !a.startsWith("http.")) ?? ""} failed: ${result.code === null ? `signal ${result.signal}` : `exit ${result.code}`}`)
    return result.code
  }
  /** Whether the commit is already here: `rev-parse --quiet` is silent when it is not, and prints it when it is. */
  const present = async (): Promise<boolean> => (await run(["rev-parse", "--quiet", "--verify", `${options.sha}^{commit}`])).code === 0
  /** After an import: `cat-file` is silent when the object is there, where `rev-parse` would print it into this log. */
  const imported = async (): Promise<boolean> => (await run(["cat-file", "-e", `${options.sha}^{commit}`])).code === 0
  const target = async (): Promise<void> => {
    await git(["checkout", "--quiet", "--force", "--detach", options.sha])
    await git(["clean", "-ffdq"])
  }
  const fetch = async (): Promise<void> => {
    const depth = options.depth > 0 ? [`--depth=${options.depth}`] : []
    // Nothing of the user's has run yet, so a failed fetch is safe to repeat. A connection that goes quiet is given up
    // soon at first, and then later each time: a large repository may be quiet while its pack is made. Every attempt
    // is bounded, the last ones at the longest wait: an attempt with no limit is a job that hangs.
    const quiet = [5, 10, 30]
    for (let attempt = 1; ; attempt++) {
      const patience = quiet[Math.min(attempt - 1, quiet.length - 1)]
      try {
        await git(["-c", "http.lowSpeedLimit=1", "-c", `http.lowSpeedTime=${patience}`, "fetch", "--quiet", "--no-tags", "--no-recurse-submodules", ...depth, options.url, options.sha])
        return
      } catch (error) {
        if (attempt === 5 || options.signal.aborted) throw error
        await sleep(250 * 2 ** attempt)
      }
    }
  }
  /**
   * `git index-pack` prints the pack's own hash on stdout, which is not this step's output; its stderr is the only
   * thing that says why an index failed, and that is what a fallback reports.
   */
  const indexPack = (path: string): Promise<{ readonly code: number | null; readonly failure: string }> => new Promise((resolve) => {
    const child = spawnGroup("git", ["index-pack", path], { cwd: options.workdir, env, stdio: ["ignore", "ignore", "pipe"] })
    let failure = ""
    const onAbort = (): void => terminateGroup(child)
    if (options.signal.aborted) onAbort()
    else options.signal.addEventListener("abort", onAbort, { once: true })
    child.stderr?.on("data", (chunk: Buffer) => { failure = (failure + chunk.toString("utf8")).slice(-2000) })
    const settle = (code: number | null): void => {
      options.signal.removeEventListener("abort", onAbort)
      resolve({ code, failure })
    }
    child.once("error", () => settle(null))
    child.once("close", (code) => settle(code))
  })
  /**
   * Imports the pack, checks the commit out and marks the boundary `git fetch --depth=1` would have marked.
   * Any failure removes the pack again and is reported: the caller fetches instead.
   */
  const importPack = async (pack: CheckoutPack): Promise<{ readonly imported: true } | { readonly failed: string }> => {
    const partial = join(options.workdir, ".git", "checkout-pack.part")
    const started = performance.now()
    let placed: string | undefined
    try {
      await downloadVerified(pack.url, partial, pack.sha256)
      const handle = await open(partial, "r")
      try {
        const { size } = await handle.stat()
        if (size < 32) throw new Error("too short to hold a pack header and trailer")
        // A pack names itself: the last 20 bytes are its sha1 over every byte before them.
        const trailer = Buffer.alloc(20)
        await handle.read(trailer, 0, 20, size - 20)
        const name = `pack-${trailer.toString("hex")}.pack`
        const dest = join(options.workdir, ".git", "objects", "pack", name)
        await mkdir(dirname(dest), { recursive: true })
        await rename(partial, dest)
        placed = dest
        const indexed = await indexPack(join(".git", "objects", "pack", name))
        if (indexed.code !== 0) throw new Error(indexed.failure.split("\n").find((line) => line.trim() !== "") ?? "index-pack failed")
      } finally {
        await handle.close()
      }
      if (!(await imported())) throw new Error("the pack does not hold the claimed commit")
      await markShallow(options.workdir, options.sha)
      await target()
      await log.write(Buffer.from(`checkout: ${mib(pack.bytes)} pack imported in ${((performance.now() - started) / 1000).toFixed(2)} s\n`))
      return { imported: true }
    } catch (error) {
      // A pack that is not indexed, or whose objects cannot be checked out, is clutter in the object database.
      if (placed !== undefined) await Promise.all([placed, placed.replace(/\.pack$/, ".idx"), placed.replace(/\.pack$/, ".rev")].map((file) => rm(file, { force: true })))
      await rm(partial, { force: true })
      return { failed: (error instanceof Error ? error.message : String(error)).slice(0, 300) }
    }
  }

  if (!existsSync(join(options.workdir, ".git"))) await git(["init", "--quiet"])
  if (!(await present())) {
    const pack = options.pack !== undefined && options.depth === 1 ? options.pack : undefined
    if (pack !== undefined) {
      const attempt = await importPack(pack)
      if ("imported" in attempt) {
        await log.end()
        return
      }
      await log.write(Buffer.from(`checkout: pack unusable (${attempt.failed}); fetched instead\n`))
    }
    const started = performance.now()
    await fetch()
    await log.write(Buffer.from(`checkout: fetched in ${((performance.now() - started) / 1000).toFixed(2)} s\n`))
  }
  await target()
  await log.end()
}
