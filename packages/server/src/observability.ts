/**
 * Effect-native observability for the control plane.
 *
 * Counters and spans are always recorded into Effect's default registry/tracer; they cost nothing
 * when no OTLP endpoint is configured. `flush(endpoint)` is a no-op in that case. Everything used
 * here ships inside `effect` 4.1.7, so no additional dependency or OpenTelemetry SDK is needed.
 */
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as ManagedRuntime from "effect/ManagedRuntime"
import * as Metric from "effect/Metric"
import { FetchHttpClient } from "effect/http"
import { Otlp, OtlpExporter } from "effect/observability"

export const httpRequests = Metric.counter("cfci_http_requests_total", {
  description: "Control-plane HTTP requests handled",
  incremental: true,
})

export const httpErrors = Metric.counter("cfci_http_errors_total", {
  description: "Control-plane HTTP requests that threw",
})

export const httpLatency = Metric.histogram("cfci_http_latency_ms", {
  description: "Control-plane request latency in milliseconds",
  boundaries: [10, 50, 100, 500, 1000, 5000],
})

const runtimes = new Map<string, ManagedRuntime.ManagedRuntime<OtlpExporter.Flusher, never>>()

const runtimeFor = (endpoint: string): ManagedRuntime.ManagedRuntime<OtlpExporter.Flusher, never> => {
  const cached = runtimes.get(endpoint)
  if (cached !== undefined) return cached
  const layer = Otlp.layerJson({
    baseUrl: endpoint,
    resource: { serviceName: "cf-ci-server" },
    compression: "none",
  }).pipe(Layer.provide(FetchHttpClient.layer))
  const runtime = ManagedRuntime.make(layer)
  runtimes.set(endpoint, runtime)
  return runtime
}

/** Flushes buffered telemetry. Call from `ctx.waitUntil` so a Worker suspend does not drop it. */
export const flush = (endpoint?: string): Promise<void> => {
  if (endpoint === undefined || endpoint === "") return Promise.resolve()
  return runtimeFor(endpoint).runPromise(
    Effect.gen(function* () {
      const flusher = yield* OtlpExporter.Flusher
      yield* flusher.flush
    }).pipe(Effect.timeoutOption("5 seconds"), Effect.asVoid),
  )
}
