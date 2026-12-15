import { GitHubClient, layer, noRedirectTransport, toCommitStatus, type CheckRunInput, type CommitStatusInput, type GitHubConfig, type GitHubShape, type RepoRef } from "@cf-ci/github"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as ManagedRuntime from "effect/ManagedRuntime"
import * as Redacted from "effect/Redacted"
import type { Env } from "./config.ts"
import { message } from "./util.ts"

/** True when real (non-placeholder) GitHub App credentials are configured. */
export const hasGitHubApp = (env: Pick<Env, "GITHUB_APP_ID" | "GITHUB_APP_KEY">): boolean => {
  const id = env.GITHUB_APP_ID?.trim() ?? ""
  const key = env.GITHUB_APP_KEY?.trim() ?? ""
  return id !== "" && id !== "0" && key !== "" && key !== "placeholder"
}

/** True when a non-empty personal access token is configured. */
export const hasGitHubToken = (env: Pick<Env, "GITHUB_TOKEN">): boolean =>
  (env.GITHUB_TOKEN?.trim() ?? "") !== ""

/** True when the install authenticates with `GITHUB_TOKEN` instead of a GitHub App installation. */
export const isTokenMode = (env: Pick<Env, "GITHUB_APP_ID" | "GITHUB_APP_KEY" | "GITHUB_TOKEN">): boolean =>
  !hasGitHubApp(env) && hasGitHubToken(env)

/** Selects GitHub App config when real App credentials are present, otherwise token config if `GITHUB_TOKEN` is set. */
export const gitHubConfigFromEnv = (env: Pick<Env, "GITHUB_APP_ID" | "GITHUB_APP_KEY" | "GITHUB_TOKEN">): GitHubConfig => {
  if (hasGitHubApp(env)) {
    return { appId: env.GITHUB_APP_ID!.trim(), privateKey: Redacted.make(env.GITHUB_APP_KEY!) }
  }
  if (hasGitHubToken(env)) {
    return { token: Redacted.make(env.GITHUB_TOKEN!.trim()) }
  }
  return { appId: env.GITHUB_APP_ID ?? "", privateKey: Redacted.make(env.GITHUB_APP_KEY ?? "") }
}

const tagOf = (e: unknown): string => (typeof e === "object" && e !== null && "_tag" in e ? String(e._tag) : "")

/**
 * Posts commit statuses for token-mode runs, deduplicating unchanged updates and ignoring non-retryable
 * permission/URL rejections so read-only PATs or local URLs never wedge run publishing. Transient and
 * rate-limit errors are rethrown so the caller's retry loop handles them.
 */
export const makeStatusPoster = (
  runGitHub: <A, E>(f: (gh: GitHubShape) => Effect.Effect<A, E>) => Promise<A>,
): ((repo: RepoRef, input: CheckRunInput) => Promise<void>) => {
  const sent = new Map<string, string>()
  return async (repo, input) => {
    const status = toCommitStatus(input)
    const sig = JSON.stringify([status.sha, status.state, status.description ?? "", status.targetUrl ?? ""])
    const key = `${input.externalId}\n${status.context}`
    if (sent.get(key) === sig) return
    const post = async (s: CommitStatusInput): Promise<void> => {
      await runGitHub((gh) => gh.createCommitStatus(repo, s))
      if (sent.size > 500) sent.clear()
      sent.set(key, sig)
    }
    try {
      await post(status)
    } catch (e) {
      const tag = tagOf(e)
      if (tag === "Rejected" && status.targetUrl !== undefined) {
        try {
          const { targetUrl: _drop, ...withoutUrl } = status
          await post(withoutUrl)
          return
        } catch (retryErr) {
          const retryTag = tagOf(retryErr)
          if (retryTag === "Forbidden" || retryTag === "NotFound" || retryTag === "Rejected") {
            console.warn("commit status skipped", status.context, message(retryErr))
            return
          }
          throw retryErr
        }
      }
      if (tag === "Forbidden" || tag === "NotFound" || tag === "Rejected") {
        console.warn("commit status skipped", status.context, message(e))
        return
      }
      throw e
    }
  }
}

/**
 * A GitHub client for one Durable Object. Never module-level: an isolate serves many requests and objects, and the
 * runtime forbids one of them awaiting a fetch another started. Inside one object sharing is allowed, so its token
 * cache and single-flight work. Only the repository's Hub holds one.
 */
export const makeGitHub = (env: Env): (<A, E>(f: (gh: GitHubShape) => Effect.Effect<A, E>) => Promise<A>) => {
  const runtime = ManagedRuntime.make(layer(gitHubConfigFromEnv(env)).pipe(Layer.provide(noRedirectTransport)))
  return (f) => runtime.runPromise(Effect.gen(function* () { return yield* f(yield* GitHubClient) }))
}

export const repoRef = (repository: string, installationId: number): RepoRef => {
  const [owner = "", repo = ""] = repository.split("/")
  return { installationId, owner, repo }
}
