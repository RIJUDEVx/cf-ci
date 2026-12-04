#!/usr/bin/env node
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import { FetchHttpClient } from "effect/http"
import { runCli } from "./cli.ts"

const main = Effect.gen(function* () {
  process.exitCode = yield* runCli(process.argv.slice(2), process.env)
})

// Structured Effect logs (mergeWithExisting keeps tracerLogger); the CLI's own Console output is unchanged.
NodeRuntime.runMain(main.pipe(Effect.provide(Layer.mergeAll(
  NodeServices.layer,
  FetchHttpClient.layer,
  Logger.layer([Logger.consoleJson], { mergeWithExisting: true }),
))))
