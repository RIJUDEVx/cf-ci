import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { archiveCache, cacheRoots, resolveCachePath, restoreCache, type Roots } from "../src/cache.ts"
import { rawArchive, type RawEntry } from "./support/tar.ts"

// Failures this file is written to catch, in order of harm:
// 1. A restored archive writes a file outside the declared paths: an absolute name, a `..`, or another declared-looking name.
// 2. A restored archive writes through a symbolic link, one it carries or one already in the workspace, into a directory it does not own.
// 3. A restore replaces a link and writes the link's target.
// 4. A hard link or a device is restored, and gives the workspace a way to a file outside it.
// 5. A truncated archive restores part of a tree and is reported as a success.
// 6. A cache path resolves against the wrong root: an absolute path as a workspace path, or `~` as the workspace.

const scratches: string[] = []

afterEach(() => {
  for (const dir of scratches.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface Sandbox {
  readonly base: string
  readonly workdir: string
  readonly home: string
  readonly outside: string
  readonly roots: Roots
}

function sandbox(): Sandbox {
  const base = mkdtempSync(join(tmpdir(), "cf-ci-cache-"))
  scratches.push(base)
  const workdir = join(base, "work")
  const home = join(base, "home")
  const outside = join(base, "outside")
  mkdirSync(workdir)
  mkdirSync(home)
  mkdirSync(outside)
  return { base, workdir, home, outside, roots: cacheRoots(workdir, home) }
}

/** Writes `entries` as an archive and restores it, declaring `declared` as this cache's paths. */
async function restore(sb: Sandbox, entries: ReadonlyArray<RawEntry>, declared: ReadonlyArray<string> = ["node_modules/.cache"]): Promise<void> {
  const file = join(sb.base, `archive-${Math.random().toString(36).slice(2)}.tar.zst`)
  writeFileSync(file, rawArchive(entries))
  await restoreCache({ file, roots: sb.roots, declared: declared.map((path) => resolveCachePath(path, sb.roots)) })
}

describe("cache paths", () => {
  it("a relative path is the workspace's, ~/ is the home directory's, and a leading / is the file system's", () => {
    const sb = sandbox()
    expect(resolveCachePath("node_modules/.cache", sb.roots)).toEqual({ root: "w", rel: "node_modules/.cache", abs: join(sb.workdir, "node_modules/.cache") })
    expect(resolveCachePath("~/.cache/turbo", sb.roots)).toEqual({ root: "h", rel: ".cache/turbo", abs: join(sb.home, ".cache/turbo") })
    expect(resolveCachePath("/root/.cache/turbo", sb.roots)).toEqual({ root: "a", rel: "root/.cache/turbo", abs: "/root/.cache/turbo" })
    expect(resolveCachePath("./node_modules//.cache/", sb.roots).rel).toBe("node_modules/.cache")
  })

  it("a path that climbs out with .., or names its root itself, is refused", () => {
    const sb = sandbox()
    for (const declared of ["../x", "node_modules/../../x", "~/../x", "/root/../../etc", "~", "~/", "/", ".", ""]) {
      expect(() => resolveCachePath(declared, sb.roots), declared).toThrow()
    }
  })
})

describe("archive and restore", () => {
  it("workspace, home and absolute paths each come back where they were saved, and nothing else does", async () => {
    const sb = sandbox()
    // Its parent is missing on restore, as on a fresh machine.
    const absolute = join(sb.outside, "fresh", "parent", "abs-cache")
    mkdirSync(join(sb.workdir, "node_modules/.cache"), { recursive: true })
    writeFileSync(join(sb.workdir, "node_modules/.cache/w.txt"), "workspace\n")
    mkdirSync(join(sb.home, ".cache/turbo"), { recursive: true })
    writeFileSync(join(sb.home, ".cache/turbo/h.txt"), "home\n")
    mkdirSync(absolute, { recursive: true })
    writeFileSync(join(absolute, "a.txt"), "absolute\n")
    writeFileSync(join(sb.workdir, "undeclared.txt"), "not cached\n")

    const declared = ["node_modules/.cache", "~/.cache/turbo", absolute]
    const paths = declared.map((path) => resolveCachePath(path, sb.roots))
    const archive = join(sb.base, "saved.tar.zst")
    const digest = await archiveCache({ paths, roots: sb.roots, stage: join(sb.base, "stage"), out: archive })
    expect(digest?.bytes).toBeGreaterThan(0)

    rmSync(join(sb.workdir, "node_modules"), { recursive: true })
    rmSync(join(sb.home, ".cache"), { recursive: true })
    rmSync(join(sb.outside, "fresh"), { recursive: true })
    rmSync(join(sb.workdir, "undeclared.txt"))
    await restoreCache({ file: archive, roots: sb.roots, declared: paths })

    expect(readFileSync(join(sb.workdir, "node_modules/.cache/w.txt"), "utf8")).toBe("workspace\n")
    expect(readFileSync(join(sb.home, ".cache/turbo/h.txt"), "utf8")).toBe("home\n")
    expect(readFileSync(join(absolute, "a.txt"), "utf8")).toBe("absolute\n")
    expect(existsSync(join(sb.workdir, "undeclared.txt"))).toBe(false)
  })

  it("a declared path that exists nowhere is not archived; none existing means no archive", async () => {
    const sb = sandbox()
    const paths = [resolveCachePath("node_modules/.cache", sb.roots)]
    expect(await archiveCache({ paths, roots: sb.roots, stage: join(sb.base, "stage"), out: join(sb.base, "none.tar.zst") })).toBeUndefined()
    expect(existsSync(join(sb.base, "stage"))).toBe(false)
  })

  it("saving leaves the workspace intact: the staging links are removed one by one, not followed", async () => {
    const sb = sandbox()
    mkdirSync(join(sb.workdir, "node_modules/.cache"), { recursive: true })
    writeFileSync(join(sb.workdir, "node_modules/.cache/x.txt"), "keep\n")
    const paths = [resolveCachePath("node_modules/.cache", sb.roots)]
    await archiveCache({ paths, roots: sb.roots, stage: join(sb.base, "stage"), out: join(sb.base, "kept.tar.zst") })
    expect(readFileSync(join(sb.workdir, "node_modules/.cache/x.txt"), "utf8")).toBe("keep\n")
    expect(existsSync(join(sb.base, "stage"))).toBe(false)
  })
})

describe("hostile archives", () => {
  it("an absolute entry name is refused, and the file it names is not written", async () => {
    const sb = sandbox()
    const victim = join(sb.outside, "victim.txt")
    await expect(restore(sb, [{ name: victim, body: "pwned" }])).rejects.toThrow("names no cache root")
    expect(existsSync(victim)).toBe(false)
  })

  it("a name that climbs out with .. is refused, whichever root it starts from", async () => {
    const sb = sandbox()
    const escaped = join(dirname(sb.workdir), "escape.txt")
    await expect(restore(sb, [{ name: "w/node_modules/.cache/../../../escape.txt", body: "pwned" }])).rejects.toThrow("..")
    expect(existsSync(escaped)).toBe(false)
  })

  it("an entry outside the declared paths is refused, even under the workspace root", async () => {
    const sb = sandbox()
    await expect(restore(sb, [{ name: "w/src/evil.txt", body: "pwned" }])).rejects.toThrow("outside the declared paths")
    expect(existsSync(join(sb.workdir, "src/evil.txt"))).toBe(false)
  })

  it("a symbolic link whose target leaves its declared path is refused", async () => {
    const sb = sandbox()
    await expect(restore(sb, [{ name: "w/node_modules/.cache/link", typeflag: "2", linkname: "../../../outside" }])).rejects.toThrow("points outside")
    expect(existsSync(join(sb.workdir, "node_modules/.cache/link"))).toBe(false)
  })

  it("a symbolic link inside the declared path is not written through: the entry after it is refused", async () => {
    const sb = sandbox()
    await expect(
      restore(sb, [
        { name: "w/node_modules/.cache/sub", typeflag: "2", linkname: "." },
        { name: "w/node_modules/.cache/sub/pwned.txt", body: "pwned" },
      ]),
    ).rejects.toThrow("symbolic link")
    expect(existsSync(join(sb.workdir, "node_modules/.cache/pwned.txt"))).toBe(false)
  })

  it("an absolute symbolic link target is refused", async () => {
    const sb = sandbox()
    await expect(restore(sb, [{ name: "w/node_modules/.cache/abs", typeflag: "2", linkname: sb.outside }])).rejects.toThrow("absolute or empty")
  })

  it("a symbolic link already in the workspace is never written through, even when the archive says so", async () => {
    const sb = sandbox()
    symlinkSync(sb.outside, join(sb.workdir, "node_modules"))
    await expect(restore(sb, [{ name: "w/node_modules/.cache/x.txt", body: "pwned" }])).rejects.toThrow("nothing is written through it")
    expect(existsSync(join(sb.outside, ".cache/x.txt"))).toBe(false)
  })

  it("an existing link where a file is restored is replaced: its target is left as it was", async () => {
    const sb = sandbox()
    const victim = join(sb.outside, "victim.txt")
    writeFileSync(victim, "victim\n")
    mkdirSync(join(sb.workdir, "node_modules/.cache"), { recursive: true })
    symlinkSync(victim, join(sb.workdir, "node_modules/.cache/f"))
    await restore(sb, [{ name: "w/node_modules/.cache/f", body: "pwned" }])
    expect(readFileSync(victim, "utf8")).toBe("victim\n")
    expect(readFileSync(join(sb.workdir, "node_modules/.cache/f"), "utf8")).toBe("pwned")
  })

  it("a hard link is refused: it would name a file anywhere on the disk", async () => {
    const sb = sandbox()
    await expect(restore(sb, [{ name: "w/node_modules/.cache/hard", typeflag: "1", linkname: "/etc/hosts" }])).rejects.toThrow("may not carry")
    expect(existsSync(join(sb.workdir, "node_modules/.cache/hard"))).toBe(false)
  })

  it("a device entry is refused", async () => {
    const sb = sandbox()
    await expect(restore(sb, [{ name: "w/node_modules/.cache/dev", typeflag: "3" }])).rejects.toThrow("may not carry")
  })

  it("a truncated archive is an error, not a partial success", async () => {
    const sb = sandbox()
    const whole = rawArchive([{ name: "w/node_modules/.cache/a.txt", body: "a".repeat(4096) }, { name: "w/node_modules/.cache/b.txt", body: "b".repeat(4096) }])
    const file = join(sb.base, "truncated.tar.zst")
    writeFileSync(file, whole.subarray(0, Math.floor(whole.length / 2)))
    await expect(restoreCache({ file, roots: sb.roots, declared: [resolveCachePath("node_modules/.cache", sb.roots)] })).rejects.toThrow()
  })

  it("a file queued for its concurrent write never reaches a link an entry after it plants", async () => {
    const sb = sandbox()
    mkdirSync(join(sb.workdir, "node_modules/.cache"), { recursive: true })
    writeFileSync(join(sb.workdir, "node_modules/.cache/inner.txt"), "inner\n")
    // Every body is small enough to buffer, so each file's write is still outstanding when the link that replaces
    // it plants: the writes go to the handles their ordered checks opened, never through the links into inner.txt.
    // A restore that opens or checks out of archive order trips over its own entries and fails here.
    const entries: RawEntry[] = []
    for (let index = 0; index < 20; index++) {
      entries.push({ name: `w/node_modules/.cache/s${index}`, body: "x".repeat(512 * 1024) })
      entries.push({ name: `w/node_modules/.cache/s${index}`, typeflag: "2", linkname: "inner.txt" })
    }
    await restore(sb, entries)
    expect(readFileSync(join(sb.workdir, "node_modules/.cache/inner.txt"), "utf8")).toBe("inner\n")
    for (let index = 0; index < 20; index++) {
      expect(readlinkSync(join(sb.workdir, `node_modules/.cache/s${index}`))).toBe("inner.txt")
    }
  })

  it("an archive with a whole, valid tree restores that tree, and only that", async () => {
    const sb = sandbox()
    await restore(sb, [
      { name: "w/node_modules/.cache/", typeflag: "5" },
      { name: "w/node_modules/.cache/a.txt", body: "a\n" },
      { name: "w/node_modules/.cache/nested/b.txt", body: "b\n" },
    ])
    expect(readFileSync(join(sb.workdir, "node_modules/.cache/nested/b.txt"), "utf8")).toBe("b\n")
    expect(existsSync(join(sb.workdir, "node_modules/other"))).toBe(false)
  })
})
