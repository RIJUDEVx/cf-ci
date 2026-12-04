import * as Effect from "effect/Effect"
import * as Metric from "effect/Metric"
import { describe, expect, it } from "vitest"
import { flush, httpErrors, httpLatency, httpRequests } from "../src/observability.ts"

describe("Effect-native observability", () => {
  it("records counters and histograms without an exporter layer", async () => {
    const before = await Effect.runPromise(Metric.value(httpRequests))
    await Effect.runPromise(Metric.update(httpRequests, 1))
    await Effect.runPromise(Metric.update(httpErrors, 1))
    await Effect.runPromise(Metric.update(httpLatency, 12))
    const after = await Effect.runPromise(Metric.value(httpRequests))
    expect(after.count).toBeGreaterThan(before.count)
  })

  it("flush is a no-op when no OTLP endpoint is configured", async () => {
    await expect(flush()).resolves.toBeUndefined()
    await expect(flush("")).resolves.toBeUndefined()
  })
})
