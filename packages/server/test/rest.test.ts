/** The `restAfter` backoff in @cf-ci/server.
 *
 *  Each test names a silent, destructive defect it guards:
 *  - a wrong first delay (too short hammers Cloudflare, too long stalls the queue);
 *  - a backoff that does not double (every refusal waits the same 2 s);
 *  - an uncapped backoff (a hot size rests for hours, or overflows to Infinity
 *    and never rests again).
 */

import { describe, expect, it, vi } from "vitest"

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }))

import { restAfter } from "../src/hub.ts"

describe("restAfter", () => {
  it("starts at 2 s and doubles", () => {
    expect(restAfter(1)).toBe(2_000)
    expect(restAfter(2)).toBe(4_000)
  })
  it("caps at a minute without overflow", () => {
    expect(restAfter(6)).toBe(60_000)
    expect(restAfter(50)).toBe(60_000)
    expect(Number.isFinite(restAfter(50))).toBe(true)
  })
})
