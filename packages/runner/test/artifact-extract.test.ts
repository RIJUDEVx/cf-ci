/** Failure-first tests for artifact extraction in the runner.
 *
 *  Each test exists because the code can fail silently or destructively in
 *  exactly that way:
 *  1. An absolute entry name, or one that climbs out with `..`, writes outside `to`.
 *  2. A symbolic link (one the archive carries, or one already in `to`) redirects a later entry outside `to`.
 *  3. An existing directory where a file goes is replaced, or an existing file is followed.
 *  4. A hard link or a device is restored, giving the workspace a way to a file outside it.
 *  5. A truncated archive restores part of a tree and is reported as a success.
 *  6. `to` keeps files the archive does not name; files it does name are overwritten. */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { createArchive, extractArtifact } from "../src/archive.ts"
import { rawArchive, type RawEntry } from "./support/tar.ts"

const scratches: string[] = []

afterEach(() => {
  for (const dir of scratches.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function sandbox(): { readonly base: string; readonly dest: string; readonly outside: string } {
  const base = mkdtempSync(join(tmpdir(), "cf-ci-artifact-extract-"))
  scratches.push(base)
  const dest = join(base, "dest")
  mkdirSync(dest)
  const outside = join(base, "outside")
  mkdirSync(outside)
  return { base, dest, outside }
}

async function extract(entries: ReadonlyArray<RawEntry>, dest: string): Promise<void> {
  const file = join(dest, "..", `archive-${Math.random().toString(36).slice(2)}.tar.zst`)
  writeFileSync(file, rawArchive(entries))
  try {
    await extractArtifact({ file, dest })
  } finally {
    rmSync(file, { force: true })
  }
}

describe("artifact extraction", () => {
  it("a whole, valid tree extracts, and only that", async () => {
    const sb = sandbox()
    await extract([
      { name: "r.txt", body: "r\n" },
      { name: "nested/", typeflag: "5" },
      { name: "nested/b.txt", body: "b\n" },
    ], sb.dest)
    expect(readFileSync(join(sb.dest, "r.txt"), "utf8")).toBe("r\n")
    expect(readFileSync(join(sb.dest, "nested/b.txt"), "utf8")).toBe("b\n")
  })

  it("round-trips what the runner archives", async () => {
    const sb = sandbox()
    const source = join(sb.base, "source")
    mkdirSync(join(source, "out"), { recursive: true })
    writeFileSync(join(source, "out", "r.txt"), "r\n")
    const archive = join(sb.base, "a.tar.zst")
    await createArchive({ cwd: join(source, "out"), paths: ["r.txt"], out: archive })
    await extractArtifact({ file: archive, dest: sb.dest })
    expect(readFileSync(join(sb.dest, "r.txt"), "utf8")).toBe("r\n")
  })

  it("an absolute entry name is refused, and the file it names is not written", async () => {
    const sb = sandbox()
    const victim = join(sb.outside, "victim.txt")
    await expect(extract([{ name: victim, body: "pwned" }], sb.dest)).rejects.toThrow("absolute")
    expect(existsSync(victim)).toBe(false)
  })

  it("a name that climbs out with .. is refused", async () => {
    const sb = sandbox()
    await expect(extract([{ name: "../escape.txt", body: "pwned" }], sb.dest)).rejects.toThrow("..")
    await expect(extract([{ name: "a/../../escape.txt", body: "pwned" }], sb.dest)).rejects.toThrow()
  })

  it("a hard link is refused: it would name a file anywhere on the disk", async () => {
    const sb = sandbox()
    await expect(extract([{ name: "hard", typeflag: "1", linkname: "r.txt" }], sb.dest)).rejects.toThrow("may not carry")
  })

  it("a device entry is refused", async () => {
    const sb = sandbox()
    await expect(extract([{ name: "dev", typeflag: "3" }], sb.dest)).rejects.toThrow("may not carry")
  })

  it("a symbolic link with an absolute target is refused", async () => {
    const sb = sandbox()
    await expect(extract([{ name: "abs", typeflag: "2", linkname: sb.outside }], sb.dest)).rejects.toThrow("absolute")
  })

  it("a symbolic link whose target leaves the destination is refused", async () => {
    const sb = sandbox()
    await expect(extract([{ name: "link", typeflag: "2", linkname: "../outside" }], sb.dest)).rejects.toThrow("outside")
  })

  it("a symbolic link inside the destination is not written through: the entry after it is refused", async () => {
    const sb = sandbox()
    await expect(
      extract([
        { name: "sub", typeflag: "2", linkname: "." },
        { name: "sub/pwned.txt", body: "pwned" },
      ], sb.dest),
    ).rejects.toThrow("symbolic link")
  })

  it("a symbolic link already in the destination is never written through", async () => {
    const sb = sandbox()
    symlinkSync(sb.outside, join(sb.dest, "linked"))
    await expect(extract([{ name: "linked/x.txt", body: "pwned" }], sb.dest)).rejects.toThrow("nothing is written through it")
  })

  it("an existing link where a file lands is replaced: its target is left as it was", async () => {
    const sb = sandbox()
    const victim = join(sb.outside, "victim.txt")
    writeFileSync(victim, "victim\n")
    symlinkSync(victim, join(sb.dest, "f"))
    await extract([{ name: "f", body: "pwned" }], sb.dest)
    expect(readFileSync(victim, "utf8")).toBe("victim\n")
    expect(readFileSync(join(sb.dest, "f"), "utf8")).toBe("pwned")
  })

  it("an entry that would replace a directory is refused", async () => {
    const sb = sandbox()
    mkdirSync(join(sb.dest, "dir"))
    await expect(extract([{ name: "dir", body: "pwned" }], sb.dest)).rejects.toThrow("directory")
  })

  it("files the archive names are overwritten; other files are kept", async () => {
    const sb = sandbox()
    writeFileSync(join(sb.dest, "r.txt"), "stale\n")
    writeFileSync(join(sb.dest, "keep.txt"), "keep\n")
    await extract([{ name: "r.txt", body: "fresh\n" }], sb.dest)
    expect(readFileSync(join(sb.dest, "r.txt"), "utf8")).toBe("fresh\n")
    expect(readFileSync(join(sb.dest, "keep.txt"), "utf8")).toBe("keep\n")
  })

  it("a truncated archive is an error, not a partial success", async () => {
    const sb = sandbox()
    const whole = rawArchive([{ name: "a.txt", body: "a".repeat(4096) }, { name: "b.txt", body: "b".repeat(4096) }])
    const file = join(sb.base, "truncated.tar.zst")
    writeFileSync(file, whole.subarray(0, Math.floor(whole.length / 2)))
    await expect(extractArtifact({ file, dest: sb.dest })).rejects.toThrow()
  })
})
