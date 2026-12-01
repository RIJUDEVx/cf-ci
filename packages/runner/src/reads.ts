import { lstat, readFile, realpath, stat } from "node:fs/promises"
import { join, sep } from "node:path"
import type { Problem } from "./bundle.ts"

/** Plan files this large are refused: the same cap decodePlan applies to the plan itself. */
export const MAX_READ_BYTES = 1024 * 1024

/**
 * The `reads` files, read from the checkout at `root`, to be embedded in the bundle. A path that leaves `root`, or a
 * symbolic link on the way, is a problem, not a missing file. A file that does not exist is simply absent: describe
 * reports it only if a pipeline reads it. Returns the contents keyed by the declared name, in the order given.
 */
export async function readDeclaredReads(root: string, reads: ReadonlyArray<string>): Promise<{ files: Record<string, string>; problems: Problem[] }> {
  const files: Record<string, string> = {}
  const problems: Problem[] = []
  const realRoot = await realpath(root)
  for (const name of reads) {
    const parts = name.split("/")
    if (name === "" || name.startsWith("/") || name.includes("\0") || parts.some((part) => part === "" || part === "." || part === "..")) {
      problems.push({ file: name, line: 0, message: "reads entries must be relative paths inside the repository" })
      continue
    }
    let current = root
    let missing = false
    let unsafe: string | undefined
    for (const [index, part] of parts.entries()) {
      current = join(current, part)
      let info
      try {
        info = await lstat(current)
      } catch {
        missing = true
        break
      }
      if (info.isSymbolicLink()) {
        unsafe = "is a symbolic link"
        break
      }
      if (index < parts.length - 1 && !info.isDirectory()) {
        missing = true
        break
      }
    }
    if (missing) continue
    if (unsafe !== undefined) {
      problems.push({ file: name, line: 0, message: `reads entry ${unsafe}; it may not be read` })
      continue
    }
    const info = await stat(current)
    if (!info.isFile()) {
      problems.push({ file: name, line: 0, message: "reads entry is not a regular file" })
      continue
    }
    const target = await realpath(current)
    if (!target.startsWith(realRoot + sep)) {
      problems.push({ file: name, line: 0, message: "reads entry resolves outside the repository" })
      continue
    }
    if (info.size > MAX_READ_BYTES) {
      problems.push({ file: name, line: 0, message: `reads entry is larger than ${MAX_READ_BYTES} bytes` })
      continue
    }
    files[name] = await readFile(target, "utf8")
  }
  return { files, problems }
}
