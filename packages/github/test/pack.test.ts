import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as Stream from "effect/Stream"
import { describe, expect, it } from "vitest"
import { fetchPack, GitProxyTooLarge } from "../src/git-proxy.ts"

// A restarted machine never holds the installation token, so the pack is made here, in the control plane: these
// tests feed our own request body to a real `git upload-pack` and read its real reply.
//
// What they guard, each of which would silently cost a job its code:
// - a request that ignores the depth packs the whole history, which the size cap then throws away every time;
// - a reply split off by one byte, or with a packet-line header left in it, is a pack no repository can index;
// - a reply with no pack at all must fail, not yield an empty pack the runner would try to import.

const git = (dir: string, args: ReadonlyArray<string>, input?: Uint8Array): Buffer =>
  execFileSync("git", args, { cwd: dir, input, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } })

/** A repository with two commits on `main`; the older one carries a file the newer one drops. */
const fixture = (): { readonly dir: string; readonly head: string; readonly parent: string } => {
  const dir = mkdtempSync(join(tmpdir(), "cf-ci-pack-"))
  git(dir, ["init", "--quiet", "-b", "main"])
  git(dir, ["config", "uploadpack.allowAnySHA1InWant", "true"])
  mkdirSync(join(dir, "src"))
  writeFileSync(join(dir, "src", "old.txt"), "old\n")
  git(dir, ["add", "-A"])
  git(dir, ["commit", "--quiet", "-m", "old"])
  const parent = git(dir, ["rev-parse", "HEAD"]).toString().trim()
  writeFileSync(join(dir, "src", "new.txt"), "new\n")
  git(dir, ["add", "-A"])
  git(dir, ["commit", "--quiet", "-m", "new"])
  const head = git(dir, ["rev-parse", "HEAD"]).toString().trim()
  return { dir, head, parent }
}

/** What GitHub answers: the real `git-upload-pack` reply to whatever body our request carried. */
const uploadPack = (dir: string, body: Uint8Array): Response => {
  const reply = spawnSync("git", ["upload-pack", "--stateless-rpc", dir], { input: body, maxBuffer: 64 * 1024 * 1024 })
  if (reply.status !== 0) throw new Error(`upload-pack: ${reply.stderr.toString()}`)
  return new Response(reply.stdout, { status: 200, headers: { "content-type": "application/x-git-upload-pack-result" } })
}

const upstream = (answer: (body: Uint8Array) => Response) =>
  Layer.succeed(HttpClient.HttpClient)(HttpClient.make((request) =>
    Effect.gen(function*() {
      const chunks = request.body._tag === "Stream" ? Array.from(yield* Stream.runCollect(request.body.stream)) : []
      return HttpClientResponse.fromWeb(request, answer(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)))))
    }).pipe(Effect.orDie),
  ))

const pack = (sha: string, maxBytes?: number) =>
  Effect.runPromise(fetchPack({
    repository: "acme/app",
    sha,
    depth: 1,
    ...(maxBytes === undefined ? {} : { maxBytes }),
    token: () => Effect.succeed(Redacted.make("installation-token")),
  }).pipe(Effect.provide(upstream((body) => uploadPack(repo.dir, body)))))

const repo = fixture()

describe("the pack a control plane makes", () => {
  it("carries the commit's tree and no parent, so the depth reaches GitHub", async () => {
    const bytes = await pack(repo.head)

    // A pack is only usable if a repository can index it: write it in, then look for the objects.
    const check = mkdtempSync(join(tmpdir(), "cf-ci-pack-check-"))
    git(check, ["init", "--quiet"])
    const name = `pack-${Buffer.from(bytes.subarray(bytes.byteLength - 20)).toString("hex")}.pack`
    mkdirSync(join(check, ".git", "objects", "pack"), { recursive: true })
    writeFileSync(join(check, ".git", "objects", "pack", name), bytes)
    git(check, ["index-pack", join(".git", "objects", "pack", name)])

    // Every object the commit's tree names is in the pack: a pack missing a blob passes indexing and then fails
    // the checkout, which is the one thing this feature must never cause.
    const objects = git(check, ["ls-tree", "-r", "-t", repo.head]).toString().split("\n").filter((line) => line !== "").map((line) => line.split("\t")[0]!.split(" ")[2]!).join("\n")
    expect(execFileSync("git", ["cat-file", "--batch-check"], { cwd: check, input: objects }).toString()).not.toContain("missing")
    // The parent commit is what `deepen 1` leaves out; a pack holding it is a whole history.
    expect(spawnSync("git", ["cat-file", "-e", repo.parent], { cwd: check }).status).not.toBe(0)
  }, 60_000)

  it("fails on a reply that holds no pack instead of returning an empty one", async () => {
    const error = await Effect.runPromise(
      fetchPack({ repository: "acme/app", sha: repo.head, depth: 1, token: () => Effect.succeed(Redacted.make("t")) }).pipe(
        Effect.provide(upstream(() => new Response("0008NAK\n", { status: 200 }))),
        Effect.flip,
      ),
    )
    expect(error._tag).toBe("GitProxyUpstream")
  })

  it("stops reading at the cap instead of holding a huge pack", async () => {
    const error = await pack(repo.head, 64).then(
      () => undefined,
      (failed: unknown) => failed,
    )
    expect(error).toBeInstanceOf(GitProxyTooLarge)
  })
})
