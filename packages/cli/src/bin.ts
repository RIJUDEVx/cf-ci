#!/usr/bin/env node
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { FetchHttpClient } from "effect/http"
import { runCli } from "./cli.ts"

const main = Effect.gen(function* () {
  process.exitCode = yield* runCli(process.argv.slice(2), process.env)
})

NodeRuntime.runMain(main.pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer))))
