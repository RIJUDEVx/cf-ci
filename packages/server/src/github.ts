import { GitHubClient, layer, noRedirectTransport, type GitHubShape, type RepoRef } from "@cf-ci/github"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as ManagedRuntime from "effect/ManagedRuntime"
import * as Redacted from "effect/Redacted"
import type { Env } from "./config.ts"

/**
 * A GitHub client for one Durable Object. Never module-level: an isolate serves many requests and objects, and the
 * runtime forbids one of them awaiting a fetch another started. Inside one object sharing is allowed, so its token
 * cache and single-flight work. Only the repository's Hub holds one.
 */
export const makeGitHub = (env: Env): (<A, E>(f: (gh: GitHubShape) => Effect.Effect<A, E>) => Promise<A>) => {
  const runtime = ManagedRuntime.make(layer({ appId: env.GITHUB_APP_ID, privateKey: Redacted.make(env.GITHUB_APP_KEY) }).pipe(Layer.provide(noRedirectTransport)))
  return (f) => runtime.runPromise(Effect.gen(function* () { return yield* f(yield* GitHubClient) }))
}

export const repoRef = (repository: string, installationId: number): RepoRef => {
  const [owner = "", repo = ""] = repository.split("/")
  return { installationId, owner, repo }
}
