import { mkdtempSync, readdirSync, rmSync, writeFileSync, mkdirSync, readFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { tuneDisk } from "../src/fastdisk.ts"

// Failures this file is written to catch, in order of harm:
// 1. `tmpInMemory: false` is ignored and /tmp is mounted tmpfs anyway (or tmpInMemory is reported true when nothing was mounted).
// 2. Disk tuning runs when `CF_CI_TUNE_DISK !== "1"` (a laptop or test machine gets remounted / mounts tmpfs); default must be off.
// 3. Mounting tmpfs on a non-empty workspace hides restored `base` snapshot contents; existing files must survive (staged, copied back), or rolled back safely on mount failure.
// 4. `isBuilder` builders get a tmpfs workspace anyway.
// 5. Backwards compatibility broken: existing `tuneDisk(source)` single-argument callers fail to compile or change behavior.

const scratches: Array<string> = []
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "cf-ci-fastdisk-"))
  scratches.push(dir)
  return dir
}
afterEach(() => {
  while (scratches.length > 0) {
    const dir = scratches.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

it("tmpInMemory: false skips mounting tmpfs on /tmp and returns tmpInMemory: false", async () => {
  const result = await tuneDisk({ CF_CI_TUNE_DISK: "1" }, { tmpInMemory: false })
  expect(result.tmpInMemory).toBe(false)
  expect(result.workspaceInMemory).toBe(false)
})

it("is backwards compatible with a single-argument call", async () => {
  const result = await tuneDisk({})
  expect(result.tmpInMemory).toBe(false)
  expect(result.workspaceInMemory).toBe(false)
})

it("default behavior when CF_CI_TUNE_DISK !== '1' is everything off", async () => {
  for (const value of [undefined, "", "0", "true", "1x", "2", " 1"]) {
    const env = value === undefined ? {} : { CF_CI_TUNE_DISK: value }
    const workdir = scratch()
    const result = await tuneDisk(env, { tmpInMemory: false, workspaceInMemory: true, workdir, isBuilder: false })
    expect(result, `CF_CI_TUNE_DISK=${String(value)}`).toEqual({ tmpInMemory: false, workspaceInMemory: false })
  }
  // and a bare call
  expect(await tuneDisk({ CF_CI_TUNE_DISK: "0" })).toEqual({ tmpInMemory: false, workspaceInMemory: false })
})

it("does not mount a tmpfs workspace for builders", async () => {
  const workdir = scratch()
  writeFileSync(join(workdir, "keep.txt"), "precious\n")
  const result = await tuneDisk({ CF_CI_TUNE_DISK: "1" }, { workspaceInMemory: true, isBuilder: true, workdir })
  expect(result.workspaceInMemory).toBe(false)
  expect(readFileSync(join(workdir, "keep.txt"), "utf8")).toBe("precious\n")
})

it("does not mount a tmpfs workspace without workdir or workspaceInMemory", async () => {
  const workdir = scratch()
  writeFileSync(join(workdir, "keep.txt"), "precious\n")
  // workspaceInMemory not requested
  expect((await tuneDisk({ CF_CI_TUNE_DISK: "1" }, { workdir })).workspaceInMemory).toBe(false)
  // workdir omitted
  expect((await tuneDisk({ CF_CI_TUNE_DISK: "1" }, { workspaceInMemory: true })).workspaceInMemory).toBe(false)
  expect(readFileSync(join(workdir, "keep.txt"), "utf8")).toBe("precious\n")
})

// On a machine where tmpfs cannot be mounted, a non-empty workspace must come through untouched and no staging dir left behind.
it.skipIf(process.platform === "linux")("a non-empty workspace is preserved when the tmpfs mount cannot happen", async () => {
  const parent = scratch()
  const workdir = join(parent, "workspace")
  mkdirSync(workdir)
  writeFileSync(join(workdir, "restored.txt"), "from base snapshot\n")
  mkdirSync(join(workdir, "nested"))
  writeFileSync(join(workdir, "nested", "deep.txt"), "deep\n")
  writeFileSync(join(workdir, ".hidden"), "dot\n")

  const before = readdirSync(workdir).sort()
  const result = await tuneDisk({ CF_CI_TUNE_DISK: "1" }, { workspaceInMemory: true, workdir })

  expect(result.workspaceInMemory).toBe(false)
  // existing contents survived; no staging sibling left behind
  expect(readdirSync(workdir).sort()).toEqual(before)
  expect(readFileSync(join(workdir, "restored.txt"), "utf8")).toBe("from base snapshot\n")
  expect(readFileSync(join(workdir, "nested", "deep.txt"), "utf8")).toBe("deep\n")
  expect(readFileSync(join(workdir, ".hidden"), "utf8")).toBe("dot\n")
  expect(readdirSync(parent).filter((name) => name.includes("stage"))).toEqual([])
  expect(existsSync(workdir)).toBe(true)
})
