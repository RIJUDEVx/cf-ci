import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { checkout } from "../src/checkout.ts"
import { Redactor } from "../src/redact.ts"
import { Spool } from "../src/spool.ts"
import { Plane } from "./support/plane.ts"
import { CLAIM_TOKEN, claim, commitFiles, gitFixture, gitIn, job, shell, startRunner, streamText } from "./support/harness.ts"

// A pack made while the machine booted is only ever speed: these tests make it wrong in the ways it can be wrong
// in flight and check that the job still ends on the claim's commit.
//
// What they guard, each silent and destructive:
// - a truncated pack that is imported anyway leaves a repository that cannot check out;
// - a pack of another commit, trusted because it arrived, checks out code nobody asked to run;
// - a pack imported without its shallow boundary hides history the next step may need.

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex")

/** A pack holding everything reachable from `sha`, made by git itself: the same kind of pack GitHub sends. */
const packOf = (dir: string, sha: string): Buffer => {
  const objects = gitIn(dir, ["rev-list", "--objects", sha]).split("\n").filter((line) => line !== "").map((line) => line.split(" ")[0]).join("\n")
  return execFileSync("git", ["pack-objects", "--stdout"], { cwd: dir, input: objects, maxBuffer: 64 * 1024 * 1024 })
}

const dir = (): string => mkdtempSync(join(tmpdir(), "cf-ci-checkout-"))

/** A spool of this checkout alone, and its events once the checkout is done. */
const spoolAt = async (path: string): Promise<{ readonly spool: Spool; readonly events: () => ReadonlyArray<{ readonly _tag: string; readonly step?: string; readonly fd?: string; readonly data?: string }> }> => {
  const spool = await Spool.open(path, () => undefined)
  return {
    spool,
    events: () => readFileSync(path, "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as { readonly _tag: string }),
  }
}

describe("checkout with a pack from the claim", () => {
  const planes: Plane[] = []
  const spools: Spool[] = []
  afterEach(async () => {
    for (const s of spools.splice(0)) await s.close()
    for (const p of planes.splice(0)) await p.close()
  })

  const openSpool = async (path: string) => {
    const opened = await spoolAt(path)
    spools.push(opened.spool)
    return opened
  }

  /** Only a checkout needs a plane: the pack and the git URL are served from it. */
  const plane = async (): Promise<Plane> => {
    const p = new Plane(CLAIM_TOKEN, claim({ job: job([]) }))
    planes.push(p)
    await p.listen()
    return p
  }

  it("falls back to the fetch when the pack is truncated, and still checks out the claimed commit", { timeout: 120_000 }, async () => {
    const repo = gitFixture({ "a.txt": "a\n" })
    const sha = commitFiles(repo.dir, { "b.txt": "b\n" })
    const p = await plane()
    p.addGitRepo("repo", repo.dir)
    const bytes = packOf(repo.dir, sha)
    p.addTruncatedCacheObject("truncated-pack", bytes)
    const workdir = dir()
    const spool = await openSpool(join(dir(), "events.jsonl"))

    await checkout({
      workdir, url: `${p.origin}/git/repo`, sha, depth: 1, lease: "lease-token-9c1e",
      pack: { url: `${p.origin}/cache/truncated-pack`, sha256: sha256(bytes), bytes: bytes.length },
      redactor: new Redactor([]), spool: spool.spool, signal: new AbortController().signal,
    })

    expect(gitIn(workdir, ["rev-parse", "HEAD"]).trim()).toBe(sha)
    expect(gitIn(workdir, ["ls-files"]).trim()).toBe("a.txt\nb.txt")
    expect(spool.events().some((event) => event._tag === "Log" && String(event.data).includes("pack unusable"))).toBe(true)
  })

  it("never checks out what the pack holds when the claim names another commit", { timeout: 120_000 }, async () => {
    const repo = gitFixture({ "a.txt": "a\n" })
    const claimed = commitFiles(repo.dir, { "b.txt": "b\n" })
    // A sibling branch: the pack of `other` holds the base commit and nothing of the claimed one.
    gitIn(repo.dir, ["checkout", "--quiet", "-b", "side", repo.sha])
    const other = commitFiles(repo.dir, { "c.txt": "c\n" })
    const p = await plane()
    p.addGitRepo("repo", repo.dir)
    // A valid pack, of the wrong commit: importing it must not be trusted just because it arrived.
    const bytes = packOf(repo.dir, other)
    p.addCacheObject("other-pack", bytes)
    const workdir = dir()

    await checkout({
      workdir, url: `${p.origin}/git/repo`, sha: claimed, depth: 1, lease: "lease-token-9c1e",
      pack: { url: `${p.origin}/cache/other-pack`, sha256: sha256(bytes), bytes: bytes.length },
      redactor: new Redactor([]), spool: (await openSpool(join(dir(), "events.jsonl"))).spool, signal: new AbortController().signal,
    })

    expect(gitIn(workdir, ["rev-parse", "HEAD"]).trim()).toBe(claimed)
    expect(gitIn(workdir, ["ls-files"]).trim()).toBe("a.txt\nb.txt")
  })

  it("imports the pack when it is the claimed commit, with the shallow boundary a depth-1 fetch would write", { timeout: 120_000 }, async () => {
    const repo = gitFixture({ "a.txt": "a\n" })
    const sha = commitFiles(repo.dir, { "b.txt": "b\n" })
    const p = await plane()
    // No repository registered at the git URL: only an imported pack can get this checkout right.
    const bytes = packOf(repo.dir, sha)
    p.addCacheObject("good-pack", bytes)
    const workdir = dir()
    const spool = await openSpool(join(dir(), "events.jsonl"))

    await checkout({
      workdir, url: `${p.origin}/git/repo`, sha, depth: 1, lease: "lease-token-9c1e",
      pack: { url: `${p.origin}/cache/good-pack`, sha256: sha256(bytes), bytes: bytes.length },
      redactor: new Redactor([]), spool: spool.spool, signal: new AbortController().signal,
    })

    expect(gitIn(workdir, ["rev-parse", "HEAD"]).trim()).toBe(sha)
    expect(gitIn(workdir, ["ls-files"]).trim()).toBe("a.txt\nb.txt")
    expect(readFileSync(join(workdir, ".git", "shallow"), "utf8").trim()).toBe(sha)
    expect(spool.events().some((event) => event._tag === "Log" && String(event.data).includes("pack imported"))).toBe(true)
  })

  // A base snapshot usually holds an older checkout, whose own boundary must survive the import: losing it makes
  // the next step's history commands fail on a parent that the shallow file no longer names.
  it("keeps the boundary the base already had when it imports the pack", { timeout: 120_000 }, async () => {
    const repo = gitFixture({ "a.txt": "a\n" })
    const base = commitFiles(repo.dir, { "b.txt": "b\n" })
    const sha = commitFiles(repo.dir, { "c.txt": "c\n" })
    const p = await plane()
    const bytes = packOf(repo.dir, sha)
    p.addCacheObject("next-pack", bytes)
    const workdir = dir()
    gitIn(workdir, ["init", "--quiet"])
    gitIn(workdir, ["fetch", "--quiet", "--depth=1", repo.dir, base])
    gitIn(workdir, ["checkout", "--quiet", "--detach", base])

    await checkout({
      workdir, url: `${p.origin}/git/repo`, sha, depth: 1, lease: "lease-token-9c1e",
      pack: { url: `${p.origin}/cache/next-pack`, sha256: sha256(bytes), bytes: bytes.length },
      redactor: new Redactor([]), spool: (await openSpool(join(dir(), "events.jsonl"))).spool, signal: new AbortController().signal,
    })

    expect(gitIn(workdir, ["rev-parse", "HEAD"]).trim()).toBe(sha)
    expect(readFileSync(join(workdir, ".git", "shallow"), "utf8").trim().split("\n").sort()).toEqual([base, sha].sort())
  })

  // The claim's pack has to reach the checkout through the job: a field the job drops is a feature that silently
  // never runs, which no test of `checkout` alone would notice.
  it("carries the claim's pack into the job's checkout", { timeout: 120_000 }, async () => {
    const repo = gitFixture({ "a.txt": "a\n" })
    const sha = commitFiles(repo.dir, { "b.txt": "b\n" })
    const bytes = packOf(repo.dir, sha)
    const p = new Plane(CLAIM_TOKEN, claim({ job: job([shell("head", "git rev-parse HEAD")]) }))
    planes.push(p)
    await p.listen()
    // No git repository at the checkout URL: a checkout without the pack fails.
    p.setReply(claim({
      job: job([shell("head", "git rev-parse HEAD")]),
      checkout: { url: `${p.origin}/git/repo`, sha, depth: 1, pack: { url: `${p.origin}/cache/good-pack`, sha256: sha256(bytes), bytes: bytes.length } },
    }))
    p.addCacheObject("good-pack", bytes)
    const workdir = dir()

    const run = startRunner(p, { CF_CI_WORKDIR: workdir, CF_CI_SPOOL: join(dir(), "spool") })
    expect((await run.exit).code).toBe(0)

    expect(streamText(p.events, "head", "stdout").trim()).toBe(sha)
    expect(streamText(p.events, "cf-ci/checkout", "stdout")).toContain("pack imported")
  })
})
