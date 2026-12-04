import { mkdir } from "node:fs/promises"
import type { ChildProcess } from "node:child_process"
import { spawnGroup } from "./process.ts"

/**
 * Disables copy-on-write under each directory, so new files there are written without btrfs COW
 * fragmentation (measured ~10x sequential and ~2x random-write gain on job machines). New files inherit
 * the flag from their directory, so the checkout, build output, spool archives and tool caches all benefit.
 * Best effort: not btrfs, no chattr, or a read-only mount just runs as before.
 */
export async function noCopyOnWrite(dirs: ReadonlyArray<string>): Promise<void> {
  // Job machines are Linux on btrfs. Elsewhere (a developer's laptop, the test suite) walking HOME would take minutes.
  if (process.platform !== "linux") return
  await Promise.all(dirs.map((dir) => apply(dir).catch(() => undefined)))
}

/** Creates the directory, then flags it and every directory below it. Never throws. */
async function apply(dir: string): Promise<void> {
  try {
    await mkdir(dir, { recursive: true })
  } catch {
    // The flag cannot help where the directory cannot be made; the job runs as before.
  }
  try {
    // `-exec … {} +` batches the directories into as few chattr runs as fit, like xargs but with one process.
    const child = spawnGroup("find", [dir, "-xdev", "-type", "d", "-exec", "chattr", "+C", "{}", "+"], {
      stdio: ["ignore", "ignore", "ignore"],
    })
    await settled(child)
  } catch {
    // No find, no chattr, not btrfs: ignored.
  }
}

/** Settles once the child has exited, however it exited. */
function settled(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    child.once("error", () => resolve())
    child.once("close", () => resolve())
  })
}
