import { Argument, Command, Flag } from "effect/cli"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import type * as HttpClient from "effect/http/HttpClient"
import { type ApiFailure, type CiClient, type RunDetail, makeClient } from "@cf-ci/api"
import { ConfigError, readConfig } from "./config.ts"
import { EXIT_FAIL, EXIT_NONE, EXIT_PASS, jobExit, runExit } from "./verdict.ts"
import { plainText } from "./text.ts"

export type Env = Readonly<Record<string, string | undefined>>

/** Carries a chosen exit code out of a handler. Only `runCli` reads it. */
class ExitWith extends Schema.TaggedError<ExitWith>()("ExitWith", { code: Schema.Int }) {}

type CommandError = ConfigError | ApiFailure
type Failure = CommandError | ExitWith

const describe = (error: CommandError): string => {
  switch (error._tag) {
    case "ConfigError":
      return "cf-ci: " + error.problems.join("; ") + "."
    case "ApiError":
      return "cf-ci: " + error.status + " " + error.tag + ": " + error.message
    case "HttpClientError":
      return "cf-ci: cannot reach the API (" + error.reason._tag + ")"
    case "SchemaError":
      return "cf-ci: the API replied with a shape this CLI does not know"
    default:
      return "cf-ci: " + String(error)
  }
}

/** Prints a command failure and exits with `code`. A chosen exit (ExitWith) passes through untouched. */
const scoped = (code: number) => <A>(effect: Effect.Effect<A, Failure, HttpClient.HttpClient>) =>
  effect.pipe(
    Effect.catch((error: Failure) => {
      if (error instanceof ExitWith) return Effect.fail(error)
      return Console.error(describe(error)).pipe(Effect.andThen(Effect.fail(new ExitWith({ code }))))
    }),
  )

/** A verdict command: any failure to get an answer is "no verdict", never a pass. */
const verdictScope = scoped(EXIT_NONE)
/** An ordinary command: a failure exits 1. */
const plainScope = scoped(EXIT_FAIL)

const clientFor = (env: Env) => readConfig(env).pipe(Effect.flatMap((config) => makeClient(config)))

const exitWith = (code: number) => Effect.fail(new ExitWith({ code }))

const pause = Effect.sleep("2 seconds")

/** Polls until the run has a verdict. A run that is waiting for a person has none, and says so at once. */
const untilRunFinal = (api: CiClient, id: string): Effect.Effect<RunDetail, ApiFailure> =>
  api.getRun(id).pipe(
    Effect.flatMap((detail) =>
      runExit(detail.run.status) === undefined ? pause.pipe(Effect.andThen(untilRunFinal(api, id))) : Effect.succeed(detail),
    ),
  )

const untilJobFinal = (api: CiClient, id: string, job: string, key: string): Effect.Effect<number, ApiFailure> =>
  api.getRun(id).pipe(
    Effect.flatMap((detail) => {
      const found = detail.jobs.find((j) => j.job === job && j.key === key)
      const code = found === undefined ? EXIT_NONE : jobExit(found.status)
      return code === undefined ? pause.pipe(Effect.andThen(untilJobFinal(api, id, job, key))) : Effect.succeed(code)
    }),
  )

const renderRun = (detail: RunDetail): string => {
  const run = detail.run
  const head = run.id + "  " + run.status + "  " + run.repository + "  " + run.pipeline + "  " + plainText(run.title)
  const jobs = detail.jobs.map((j) => {
    const name = j.key === "" ? j.job : j.job + " [" + j.key + "]"
    const reason = j.reason === undefined ? "" : "  " + plainText(j.reason)
    return "  " + j.status.padEnd(10) + " " + name + reason
  })
  return [head, ...jobs].join("\n")
}

/** Prints one attempt's log. Without `follow`, prints what exists now and stops. */
const printAttempt = (api: CiClient, attempt: string, follow: boolean): Effect.Effect<void, ApiFailure> => {
  const loop = (from: number): Effect.Effect<void, ApiFailure> =>
    api.events(attempt, from, follow ? 25 : 0).pipe(
      Effect.flatMap((page) => {
        const printed = Effect.forEach(page.events, (event) =>
          Console.log(event.step + " | " + (event.fd === "stderr" ? "! " : "") + plainText(event.text)),
        )
        return printed.pipe(
          Effect.andThen(page.done || (!follow && page.events.length === 0) ? Effect.void : loop(page.next)),
        )
      }),
    )
  return loop(0)
}

const root = (env: Env) => {
  const idArg = Argument.String("id")
  const jobFlag = Flag.optional(Flag.String("job"))
  const keyFlag = Flag.String("key").pipe(Flag.withDefault(""))
  const repositoryFlag = Flag.optional(Flag.String("repository"))

  const run = Command.make("run", { id: idArg, wait: Flag.Boolean("wait") }, ({ id, wait }) =>
    (wait ? verdictScope : plainScope)(
      Effect.gen(function* () {
        const api = yield* clientFor(env)
        const detail = wait ? yield* untilRunFinal(api, id) : yield* api.getRun(id)
        yield* Console.log(renderRun(detail))
        if (!wait) return
        const code = runExit(detail.run.status)
        if (code !== EXIT_PASS && code !== undefined) yield* exitWith(code)
      }),
    ),
  ).pipe(Command.withDescription("Show a run. With --wait, exit 0 on success, 1 on failure, 2 when there is no verdict."))

  const runs = Command.make(
    "runs",
    { repository: repositoryFlag, before: Flag.optional(Flag.String("before")), limit: Flag.Int("limit").pipe(Flag.withDefault(30)) },
    ({ repository, before, limit }) =>
      plainScope(
        Effect.gen(function* () {
          const api = yield* clientFor(env)
          const page = yield* api.listRuns({
            ...(Option.isSome(repository) ? { repository: repository.value } : {}),
            ...(Option.isSome(before) ? { before: before.value } : {}),
            limit,
          })
          for (const r of page.runs) {
            yield* Console.log(r.id + "  " + r.status.padEnd(9) + " " + r.repository + "  " + r.pipeline + "  " + plainText(r.title))
          }
        }),
      ),
  ).pipe(Command.withDescription("List runs, newest first."))

  const logs = Command.make(
    "logs",
    { id: idArg, job: jobFlag, key: keyFlag, follow: Flag.Boolean("follow") },
    ({ id, job, key, follow }) =>
      (follow ? verdictScope : plainScope)(
        Effect.gen(function* () {
          const api = yield* clientFor(env)
          const detail = yield* api.getRun(id)
          const wanted = Option.isSome(job) ? detail.jobs.filter((j) => j.job === job.value && j.key === key) : detail.jobs.filter((j) => j.attempt !== undefined)
          if (Option.isSome(job) && wanted.length === 0) {
            yield* Console.error("cf-ci: run " + id + " has no job " + job.value + (key === "" ? "" : " [" + key + "]"))
            return yield* exitWith(follow ? EXIT_NONE : EXIT_FAIL)
          }
          for (const j of wanted) {
            if (j.attempt === undefined) {
              yield* Console.log("# " + j.job + " " + j.status + (j.reason === undefined ? "" : ": " + plainText(j.reason)))
              continue
            }
            yield* Console.log("# " + j.job + (j.key === "" ? "" : " [" + j.key + "]") + " attempt " + (j.attemptNumber ?? 1))
            yield* printAttempt(api, j.attempt, follow)
          }
          if (!follow) return
          const code = Option.isSome(job) ? yield* untilJobFinal(api, id, job.value, key) : runExit((yield* untilRunFinal(api, id)).run.status)
          if (code !== EXIT_PASS && code !== undefined) yield* exitWith(code)
        }),
      ),
  ).pipe(Command.withDescription("Print a job's log. With --follow, wait for the job and exit with its verdict."))

  const cancel = Command.make(
    "cancel",
    { id: idArg, job: jobFlag, key: keyFlag },
    ({ id, job, key }) =>
      plainScope(
        Effect.gen(function* () {
          const api = yield* clientFor(env)
          yield* api.cancel(id, Option.isSome(job) ? { job: job.value, key } : {})
          yield* Console.log("cancel requested for " + id)
        }),
      ),
  ).pipe(Command.withDescription("Cancel a whole run, or one job with --job."))

  const rerun = Command.make(
    "rerun",
    { id: idArg, only: Flag.Literals("only", ["failed", "all"] as const).pipe(Flag.withDefault("failed" as const)) },
    ({ id, only }) =>
      plainScope(
        Effect.gen(function* () {
          const api = yield* clientFor(env)
          const reply = yield* api.rerun(id, only)
          yield* Console.log(reply.id)
        }),
      ),
  ).pipe(Command.withDescription("Start a new run of the failed jobs, or of all jobs. Prints the new run id."))

  const approve = Command.make(
    "approve",
    { id: idArg, job: Flag.String("job"), key: keyFlag },
    ({ id, job, key }) =>
      plainScope(
        Effect.gen(function* () {
          const api = yield* clientFor(env)
          yield* api.approve(id, job, key)
          yield* Console.log("approved " + job + (key === "" ? "" : " [" + key + "]"))
        }),
      ),
  ).pipe(Command.withDescription("Approve a job that is waiting for approval."))

  const resolve = Command.make(
    "resolve",
    { id: idArg, job: Flag.String("job"), key: keyFlag, as: Flag.Literals("as", ["success", "failure"] as const) },
    ({ id, job, key, as }) =>
      plainScope(
        Effect.gen(function* () {
          const api = yield* clientFor(env)
          yield* api.resolve(id, job, key, as)
          yield* Console.log("resolved " + job + " as " + as)
        }),
      ),
  ).pipe(Command.withDescription("Record the outcome of a job whose result is unknown, and release its lock."))

  const dispatch = Command.make(
    "dispatch",
    {
      repository: Flag.String("repository"),
      pipeline: Flag.String("pipeline"),
      ref: Flag.String("ref"),
      input: Flag.KeyValuePair("input").pipe(Flag.withDefault({} as Record<string, string>)),
    },
    ({ repository, pipeline, ref, input }) =>
      plainScope(
        Effect.gen(function* () {
          const api = yield* clientFor(env)
          const reply = yield* api.dispatch({ repository, pipeline, ref, inputs: input })
          yield* Console.log(reply.id)
        }),
      ),
  ).pipe(Command.withDescription("Start a pipeline by hand. Repeat --input KEY=VALUE for its inputs. Prints the run id."))

  const caches = Command.make("caches", { repository: repositoryFlag }, ({ repository }) =>
    plainScope(
      Effect.gen(function* () {
        const api = yield* clientFor(env)
        const report = yield* api.caches(Option.isSome(repository) ? repository.value : undefined)
        for (const base of report.bases) {
          yield* Console.log(base.name + "  " + base.status.padEnd(9) + " " + base.scope + "  " + base.key)
        }
        const s = report.stats
        yield* Console.log("jobs " + s.jobs + "  base hits " + s.baseHits + "  stale " + s.baseStale + "  missed " + s.baseMisses + "  reused " + s.reused)
      }),
    ),
  ).pipe(Command.withDescription("Cache bases and reuse statistics."))

  // Local bundling is not built. Saying so is the only honest answer: no verdict.
  const check = Command.make("check", {}, () =>
    Console.error("cf-ci check: local bundling is not built yet, so nothing was checked. Use `cf-ci run <id> --wait`.").pipe(
      Effect.andThen(exitWith(EXIT_NONE)),
    ),
  ).pipe(Command.withDescription("Not built yet: always exits 2."))

  return Command.make("cf-ci").pipe(Command.withSubcommands([run, runs, logs, cancel, rerun, approve, resolve, dispatch, caches, check]))
}

/**
 * Runs one invocation and returns its exit code. Never throws for a user-visible failure: every outcome is a code.
 * Needs an HttpClient and the platform services the framework uses for its help and error output.
 */
export const runCli = (argv: ReadonlyArray<string>, env: Env) =>
  Command.runWith(root(env), { version: "0.0.0" })(argv).pipe(
    Effect.as(EXIT_PASS),
    Effect.catchTag("ExitWith", (exit) => Effect.succeed(exit.code)),
    Effect.catch(() => Effect.succeed(EXIT_FAIL)),
  )
