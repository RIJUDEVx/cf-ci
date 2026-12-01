/**
 * The runner binary's entry. `--child` is the child process a step or an evaluation runs in: it loads no runner code
 * beyond its own (see child.ts). Anything else is the sandbox's main process: a job, or an evaluation (`CF_CI_MODE`).
 */
if (process.argv[2] === "--child") {
  const { runChild } = await import("./child.ts")
  await runChild()
} else {
  await import("./runner.ts")
}
