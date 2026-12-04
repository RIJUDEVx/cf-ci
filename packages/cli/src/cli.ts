import { Argument, Command, Flag } from "effect/cli"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import type * as HttpClient from "effect/http/HttpClient"
import { sealForImport } from "@cf-ci/vault"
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

const formatMiB = (bytes: number): string => (bytes / (1024 * 1024)).toFixed(1) + "MiB"

const renderRun = (detail: RunDetail): string => {
  const run = detail.run
  const head = run.id + "  " + run.status + "  " + run.repository + "  " + run.pipeline + "  " + plainText(run.title)
  const runMeta: Array<string> = []
  if (run.deliveredAt !== undefined) runMeta.push("delivered " + new Date(run.deliveredAt).toISOString())
  if (run.publishedAt !== undefined) runMeta.push("published " + new Date(run.publishedAt).toISOString())
  if (run.costUsd !== undefined) runMeta.push("cost $" + run.costUsd.toFixed(4))
  const lines: Array<string> = [head]
  if (runMeta.length > 0) lines.push("  " + runMeta.join("  "))
  for (const j of detail.jobs) {
    const name = j.key === "" ? j.job : j.job + " [" + j.key + "]"
    const reason = j.reason === undefined ? "" : "  " + plainText(j.reason)
    const meta: Array<string> = []
    if (j.cpuMs !== undefined) meta.push("cpu " + Math.round(j.cpuMs) + "ms")
    if (j.peakMemoryBytes !== undefined) meta.push("mem " + formatMiB(j.peakMemoryBytes))
    if (j.costUsd !== undefined) meta.push("$" + j.costUsd.toFixed(4))
    if (j.sizeAdvice !== undefined) meta.push("resize " + j.sizeAdvice.current + "->" + j.sizeAdvice.recommended + " (" + plainText(j.sizeAdvice.reason) + ")")
    if (j.heldUntil !== undefined) meta.push("held until " + new Date(j.heldUntil).toISOString())
    if (j.previewPort !== undefined) meta.push("preview :" + j.previewPort)
    const metaText = meta.length > 0 ? "  [" + meta.join(", ") + "]" : ""
    lines.push("  " + j.status.padEnd(10) + " " + name + metaText + reason)
    for (const s of j.steps) {
      if (s.cpuMs === undefined && s.peakMemoryBytes === undefined) continue
      const stepMeta: Array<string> = []
      if (s.cpuMs !== undefined) stepMeta.push("cpu " + Math.round(s.cpuMs) + "ms")
      if (s.peakMemoryBytes !== undefined) stepMeta.push("mem " + formatMiB(s.peakMemoryBytes))
      lines.push("    step " + plainText(s.name) + " (" + s.status + "): " + stepMeta.join(", "))
    }
  }
  return lines.join("\n")
}

/** Prints one attempt's log. Without `follow`, prints what exists now and stops. */
const printAttempt = (api: CiClient, attempt: string, follow: boolean): Effect.Effect<void, ApiFailure> => {
  // Output arrives in pieces that end anywhere. A line is printed once, when its end has arrived.
  const open = new Map<string, { readonly step: string; readonly fd: string; text: string }>()
  const line = (step: string, fd: string, text: string) => Console.log((step === "" ? "" : step + " | ") + (fd === "stderr" ? "! " : "") + plainText(text))
  const add = (step: string, fd: string, text: string) => {
    const id = fd + " " + step
    const piece = open.get(id) ?? { step, fd, text: "" }
    open.set(id, piece)
    const lines = (piece.text + text).split("\n")
    piece.text = lines.pop() ?? ""
    return Effect.forEach(lines, (l) => line(step, fd, l.replace(/\r$/, "")), { discard: true })
  }
  const rest = Effect.suspend(() => Effect.forEach([...open.values()].filter((p) => p.text !== ""), (p) => line(p.step, p.fd, p.text), { discard: true }))
  const loop = (from: number): Effect.Effect<void, ApiFailure> =>
    api.events(attempt, from, follow ? 25 : 0).pipe(
      Effect.flatMap((page) =>
        Effect.forEach(page.events, (event) => Effect.suspend(() => add(event.step, event.fd, event.text)), { discard: true }).pipe(
          Effect.andThen(page.done || (!follow && page.events.length === 0) ? rest : loop(page.next)),
        ),
      ),
    )
  return loop(0)
}

const root = (env: Env) => {
  const idArg = Argument.String("id")
  const pipelineArg = Argument.String("pipeline")
  const jobFlag = Flag.optional(Flag.String("job"))
  const keyFlag = Flag.String("key").pipe(Flag.withDefault(""))
  const repositoryFlag = Flag.optional(Flag.String("repository"))
  const repoFlag = Flag.optional(Flag.String("repo"))

  const show = Command.make("show", { id: idArg, wait: Flag.Boolean("wait").pipe(Flag.withDefault(false)) }, ({ id, wait }) =>
    (wait ? verdictScope : plainScope)(
      Effect.gen(function* () {
        const api = yield* clientFor(env)
        const detail = wait ? yield* untilRunFinal(api, id) : yield* api.getRun(id)
        yield* Console.log(renderRun(detail))
        if (!wait) return
        const code = runExit(detail.run.status)
        if (code !== EXIT_PASS && code !== undefined) return yield* exitWith(code)
      }),
    ),
  ).pipe(Command.withDescription("Show a run. With --wait, exit 0 on success, 1 on failure, 2 when there is no verdict."))

  /** `--input KEY=VALUE` values that parse as JSON become that JSON; the rest stay strings. */
  const inputValue = (text: string): Schema.Json => {
    try {
      return JSON.parse(text) as Schema.Json
    } catch {
      return text
    }
  }

  /** Waits for a dispatch to start, then for its run. A refusal is a failure, not a verdict. */
  const untilDispatched = (api: CiClient, id: string): Effect.Effect<string, ApiFailure | ExitWith> =>
    api.dispatchStatus(id).pipe(
      Effect.flatMap((status) => {
        if (status.state === "started" && status.id !== undefined) return Effect.succeed(status.id)
        if (status.state === "refused") {
          return Console.error("cf-ci: dispatch refused: " + (status.reason ?? "no reason")).pipe(
            Effect.andThen(Effect.fail(new ExitWith({ code: EXIT_FAIL }))),
          )
        }
        return pause.pipe(Effect.andThen(untilDispatched(api, id)))
      }),
    )

  const run = Command.make(
    "run",
    {
      pipeline: pipelineArg,
      repo: repoFlag,
      ref: Flag.optional(Flag.String("ref")),
      input: Flag.KeyValuePair("input").pipe(Flag.withDefault({} as Record<string, string>)),
      watch: Flag.Boolean("watch").pipe(Flag.withDefault(false)),
    },
    ({ pipeline, repo, ref, input, watch }) =>
      (watch ? verdictScope : plainScope)(
        Effect.gen(function* () {
          if (Option.isNone(repo)) {
            yield* Console.error("cf-ci: run needs --repo owner/name")
            return yield* exitWith(EXIT_FAIL)
          }
          const api = yield* clientFor(env)
          const inputs: Record<string, Schema.Json> = {}
          for (const key of Object.keys(input)) inputs[key] = inputValue(input[key] as string)
          const reply = yield* api.dispatch({
            repository: repo.value, pipeline,
            ...(Option.isSome(ref) ? { ref: ref.value } : {}),
            inputs,
          })
          yield* Console.log(reply.id)
          if (!watch) return
          const detail = yield* untilRunFinal(api, yield* untilDispatched(api, reply.id))
          yield* Console.log(renderRun(detail))
          const code = runExit(detail.run.status)
          if (code !== EXIT_PASS && code !== undefined) return yield* exitWith(code)
        }),
      ),
  ).pipe(Command.withDescription("Start a pipeline by hand. Repeat --input KEY=VALUE for its inputs. With --watch, wait for the run and exit with its verdict."))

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
    { id: idArg, job: jobFlag, key: keyFlag, follow: Flag.Boolean("follow").pipe(Flag.withDefault(false)) },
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
          if (code !== EXIT_PASS && code !== undefined) return yield* exitWith(code)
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

  const secrets = Command.make("secrets", {}, () =>
    Effect.gen(function* () {
      yield* Console.error("cf-ci secrets: use a subcommand: set|list|rm|audit|diff")
      return yield* exitWith(EXIT_FAIL)
    }),
  ).pipe(Command.withDescription("Manage sealed secrets. Values never appear in argv or logs."))
  const secretsSet = Command.make(
    "set",
    { name: Argument.String("name"), env: Flag.String("env"), repo: Flag.optional(Flag.String("repo")), repository: Flag.optional(Flag.String("repository")) },
    ({ name, env: environment, repo, repository }) =>
      plainScope(
        Effect.gen(function* () {
          const api = yield* clientFor(env)
          const repoName = Option.isSome(repository) ? repository.value : Option.isSome(repo) ? repo.value : undefined
          if (repoName === undefined) {
            yield* Console.error("cf-ci secrets set needs --repo owner/name")
            return yield* exitWith(EXIT_FAIL)
          }
          // Value from stdin, never argv.
          const raw = yield* Effect.promise(async () => {
            if (process.stdin.isTTY) return ""
            const parts: Buffer[] = []
            for await (const part of process.stdin) parts.push(Buffer.from(part as Uint8Array))
            // One newline is what `echo` adds. Anything else is the secret's own.
            return Buffer.concat(parts).toString("utf8").replace(/\r?\n$/, "")
          })
          if (raw === "") {
            yield* Console.error("cf-ci secrets set: pipe the value on stdin")
            return yield* exitWith(EXIT_FAIL)
          }
          const key = yield* api.secretKey(repoName)
          const plaintext = new TextEncoder().encode(raw)
          const sealed = yield* sealForImport({ vaultPublicKey: key.publicKey, binding: { repository: repoName.toLowerCase(), environment, name }, plaintext }).pipe(
            Effect.mapError(() => new ExitWith({ code: EXIT_FAIL }) as Failure),
          )
          yield* api.putSecret({ repository: repoName, environment, name, sealed })
          yield* Console.log(`set ${name} in ${environment}`)
        }),
      ),
  ).pipe(Command.withDescription("Seal a secret locally and store it. Reads the value from stdin, never argv."))
  const secretsList = Command.make(
    "list",
    { env: Flag.String("env"), repo: Flag.optional(Flag.String("repo")), repository: Flag.optional(Flag.String("repository")) },
    ({ env: environment, repo, repository }) =>
      plainScope(
        Effect.gen(function* () {
          const api = yield* clientFor(env)
          const repoName = Option.isSome(repository) ? repository.value : Option.isSome(repo) ? repo.value : undefined
          if (repoName === undefined) {
            yield* Console.error("cf-ci secrets list needs --repo owner/name")
            return yield* exitWith(EXIT_FAIL)
          }
          const page = yield* api.secrets(repoName, environment)
          for (const s of page.secrets) yield* Console.log(`${s.name}  v${s.version ?? 1}${s.updatedAt === undefined ? "" : "  " + s.updatedAt}`)
        }),
      ),
  ).pipe(Command.withDescription("List secret names, versions and dates, never values."))
  const secretsRm = Command.make(
    "rm",
    { name: Argument.String("name"), env: Flag.String("env"), repo: Flag.optional(Flag.String("repo")), repository: Flag.optional(Flag.String("repository")) },
    ({ name, env: environment, repo, repository }) =>
      plainScope(
        Effect.gen(function* () {
          const api = yield* clientFor(env)
          const repoName = Option.isSome(repository) ? repository.value : Option.isSome(repo) ? repo.value : undefined
          if (repoName === undefined) {
            yield* Console.error("cf-ci secrets rm needs --repo owner/name")
            return yield* exitWith(EXIT_FAIL)
          }
          yield* api.deleteSecret(repoName, environment, name)
          yield* Console.log(`removed ${name}`)
        }),
      ),
  ).pipe(Command.withDescription("Remove a secret."))
  const secretsAudit = Command.make(
    "audit",
    { repo: Flag.optional(Flag.String("repo")), repository: Flag.optional(Flag.String("repository")) },
    ({ repo, repository }) =>
      plainScope(
        Effect.gen(function* () {
          const api = yield* clientFor(env)
          const repoName = Option.isSome(repository) ? repository.value : Option.isSome(repo) ? repo.value : undefined
          if (repoName === undefined) {
            yield* Console.error("cf-ci secrets audit needs --repo owner/name")
            return yield* exitWith(EXIT_FAIL)
          }
          const page = yield* api.secretsAudit(repoName)
          for (const e of page.entries) yield* Console.log(e)
        }),
      ),
  ).pipe(Command.withDescription("Show secret audit entries."))
  const secretsDiff = Command.make(
    "diff",
    { env: Flag.String("env"), repo: Flag.optional(Flag.String("repo")), repository: Flag.optional(Flag.String("repository")) },
    ({ env: environment, repo, repository }) =>
      plainScope(
        Effect.gen(function* () {
          const api = yield* clientFor(env)
          const repoName = Option.isSome(repository) ? repository.value : Option.isSome(repo) ? repo.value : undefined
          if (repoName === undefined) {
            yield* Console.error("cf-ci secrets diff needs --repo owner/name")
            return yield* exitWith(EXIT_FAIL)
          }
          const diff = yield* api.secretsDiff(repoName, environment)
          for (const n of diff.missing) yield* Console.log(`missing in vault: ${n}`)
          for (const n of diff.newer) yield* Console.log(`newer on GitHub: ${n}`)
          if (diff.missing.length === 0 && diff.newer.length === 0) yield* Console.log("in sync")
        }),
      ),
  ).pipe(Command.withDescription("Names GitHub's environment has that the vault lacks or that are newer there."))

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

  const schedules = Command.make("schedules", { repository: repositoryFlag }, ({ repository }) =>
    plainScope(
      Effect.gen(function* () {
        const api = yield* clientFor(env)
        const page = yield* api.schedules(Option.isSome(repository) ? repository.value : undefined)
        for (const s of page.schedules) {
          yield* Console.log(s.repository + "  " + s.pipeline + "  " + s.cron + "  " + s.timeZone + "  next " + new Date(s.next).toISOString())
        }
      }),
    ),
  ).pipe(Command.withDescription("List armed schedules, oldest fire first."))

  const stats = Command.make("stats", { repository: repositoryFlag }, ({ repository }) =>
    plainScope(
      Effect.gen(function* () {
        const api = yield* clientFor(env)
        const report = yield* api.stats(Option.isSome(repository) ? repository.value : undefined)
        const w = report.waits
        yield* Console.log(`waits  count=${w.count}  p50=${w.p50Ms}ms  p95=${w.p95Ms}ms  max=${w.maxMs}ms`)
        const reasons = Object.entries(w.countsByReason).map(([k, v]) => `${k}=${v}`).join("  ")
        if (reasons !== "") yield* Console.log("reasons  " + reasons)
        yield* Console.log(`cost  total=$${report.cost.totalUsd.toFixed(4)}`)
        for (const [job, usd] of Object.entries(report.cost.byJob)) {
          yield* Console.log(`  ${job}  $${usd.toFixed(4)}`)
        }
        for (const [job, adv] of Object.entries(report.advice)) {
          yield* Console.log(`  advice ${job}  ${adv.current} -> ${adv.recommended}  ${plainText(adv.reason)}`)
        }
      }),
    ),
  ).pipe(Command.withDescription("Wait percentiles, machine size advice, and cost breakdown."))

  // A PR body generator, not a GitHub writer: the GitHub client has no file-write method yet.
  const resize = Command.make("resize", { repository: repositoryFlag }, ({ repository }) =>
    plainScope(
      Effect.gen(function* () {
        const api = yield* clientFor(env)
        const report = yield* api.stats(Option.isSome(repository) ? repository.value : undefined)
        const changes = Object.entries(report.advice).filter(([, advice]) => advice.current !== advice.recommended)
        if (changes.length === 0) {
          yield* Console.log("No resize advice: every job is on a sensible machine size.")
          return
        }
        const repo = Option.isSome(repository) ? repository.value : "all repositories"
        yield* Console.log(`## Right-size ${repo}`)
        yield* Console.log("")
        yield* Console.log("| Job | Now | Suggested | Why | p95 CPU | p95 memory | Cost |")
        yield* Console.log("| --- | --- | --- | --- | --- | --- | --- |")
        for (const [job, advice] of changes) {
          const cost = (report.cost.byJob[job] ?? 0).toFixed(4)
          yield* Console.log(`| ${job} | ${advice.current} | ${advice.recommended} | ${plainText(advice.reason)} | ${advice.p95CpuPct.toFixed(0)}% | ${advice.p95MemPct.toFixed(0)}% | $${cost} |`)
        }
        yield* Console.log("")
        yield* Console.log("Apply by editing each job's `machine: { cpu, memoryMiB, diskMiB }`, then open a PR.")
        yield* Console.log("Sizes: standard-1 = 0.5 vCPU / 4 GiB / 8 GB; standard-2 = 1 / 6 / 12;")
        yield* Console.log("standard-3 = 2 / 8 / 16; standard-4 = 4 / 12 / 20.")
        yield* Console.log("")
        yield* Console.log(`Sampled cost across these jobs: $${report.cost.totalUsd.toFixed(4)}.`)
      }),
    ),
  ).pipe(Command.withDescription("Print a PR-ready table of machine-size changes from the last 30 days of job metrics."))

  const audit = Command.make(
    "audit",
    {
      repository: repositoryFlag,
      action: Flag.optional(Flag.String("action")),
      limit: Flag.optional(Flag.Int("limit")),
    },
    ({ repository, action, limit }) =>
      plainScope(
        Effect.gen(function* () {
          const api = yield* clientFor(env)
          const page = yield* api.audit({
            ...(Option.isSome(repository) ? { repository: repository.value } : {}),
            ...(Option.isSome(action) ? { action: action.value } : {}),
            ...(Option.isSome(limit) ? { limit: limit.value } : {}),
          })
          for (const e of page.entries) {
            const parts = [
              new Date(e.at).toISOString(),
              e.action,
              plainText(e.actor),
              ...(e.repository === undefined ? [] : [plainText(e.repository)]),
              ...(e.target === undefined ? [] : [plainText(e.target)]),
              ...(e.detail === undefined ? [] : [plainText(e.detail)]),
            ]
            yield* Console.log(parts.join("  "))
          }
        }),
      ),
  ).pipe(Command.withDescription("List operator and workflow audit entries, newest first."))

  const release = Command.make(
    "release",
    { attemptId: Argument.String("attemptId") },
    ({ attemptId }) =>
      plainScope(
        Effect.gen(function* () {
          const api = yield* clientFor(env)
          yield* api.releaseAttempt(attemptId)
          yield* Console.log("released " + attemptId)
        }),
      ),
  ).pipe(Command.withDescription("Release a held failed attempt container."))

  const shell = Command.make(
    "shell",
    {
      attemptId: Argument.String("attemptId"),
      command: Argument.String("command").pipe(Argument.atLeast(1)),
      timeoutMs: Flag.optional(Flag.Int("timeout-ms")),
    },
    ({ attemptId, command, timeoutMs }) =>
      plainScope(
        Effect.gen(function* () {
          const api = yield* clientFor(env)
          const res = yield* api.shellAttempt(attemptId, {
            command: command.join(" "),
            ...(Option.isSome(timeoutMs) ? { timeoutMs: timeoutMs.value } : {}),
          })
          if (res.stdout !== "") yield* Console.log(plainText(res.stdout.replace(/\r?\n$/, "")))
          if (res.stderr !== "") yield* Console.error(plainText(res.stderr.replace(/\r?\n$/, "")))
          if (res.exitCode !== EXIT_PASS) return yield* exitWith(res.exitCode)
        }),
      ),
  ).pipe(Command.withDescription("Run a command inside a held attempt container."))

  // Local bundling is not built. Saying so is the only honest answer: no verdict.
  const check = Command.make("check", {}, () =>
    Console.error("cf-ci check: local bundling is not built yet, so nothing was checked. Use `cf-ci run <id> --wait`.").pipe(
      Effect.andThen(exitWith(EXIT_NONE)),
    ),
  ).pipe(Command.withDescription("Not built yet: always exits 2."))
  const secretsWithSubs = secrets.pipe(Command.withSubcommands([secretsSet, secretsList, secretsRm, secretsAudit, secretsDiff]))

  return Command.make("cf-ci").pipe(Command.withSubcommands([run, show, runs, logs, cancel, rerun, approve, resolve, dispatch, caches, schedules, stats, resize, audit, release, shell, secretsWithSubs, check]))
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
