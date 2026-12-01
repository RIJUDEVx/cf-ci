import * as Option from "effect/Option"
import { describe, expect, it } from "vitest"
import type { RunEvent } from "@cf-ci/plan"
import type { AttemptId, InstanceKey } from "@cf-ci/plan"
import { LaunchError } from "@cf-ci/plan"
import { step, verdictOf } from "../src/index.ts"
import type { ExtendedRunState, StepCtx } from "../src/index.ts"
import {
  autoGrant,
  boot,
  lit,
  makeCtx,
  makeJob,
  makePlan,
  onceEffect,
  progStep,
  report,
  digest,
} from "./helper.ts"

/** Deterministic PRNG (mulberry32). No new dependencies. */
const mulberry32 = (seed: number): (() => number) => {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

type Future = { readonly at: number; readonly event: RunEvent | { readonly _tag: "Tick" } }

const pick = <T>(rng: () => number, xs: ReadonlyArray<T>): T => xs[Math.floor(rng() * xs.length)] as T

const asKey = (job: string, key: string): InstanceKey => ({ job: job as InstanceKey["job"], key })

/** Drive one random small plan to completion with a simulated server+platform,
 *  checking the global invariants after every step. */
const drive = (seed: number): void => {
  const rng = mulberry32(seed)
  const n = 1 + Math.floor(rng() * 4)
  const ids = Array.from({ length: n }, (_, i) => `j${i}`)
  const jobs = ids.map((id, i) => {
    const needs = ids.slice(0, i).filter(() => rng() < 0.4)
    const once = rng() < 0.2
    const matrix =
      !once && rng() < 0.25
        ? {
            over: lit(["a", "b", "c"].slice(0, 1 + Math.floor(rng() * 3))),
            key: { _tag: "Element" } as const,
            max: 4,
            concurrency: 1 + Math.floor(rng() * 2),
            failFast: rng() < 0.25,
          }
        : undefined
    const effect = once
      ? onceEffect({ lock: lit(`lock-${id}`) })
      : {
          _tag: "Restartable" as const,
          infrastructureRetries: 2,
          failureRetries: rng() < 0.5 ? 0 : 1 + Math.floor(rng() * 2),
          retryTags: rng() < 0.5 ? [] : ["flaky"],
          backoffMillis: 1000 + Math.floor(rng() * 2000),
        }
    const when =
      rng() < 0.8 || needs.length === 0
        ? undefined
        : {
            _tag: "Op" as const,
            op: "eq" as const,
            args: [{ _tag: "Status" as const, job: pick(rng, needs) }, lit("success")],
          }
    return makeJob(id, {
      effect,
      needs,
      ...(when !== undefined ? { when } : {}),
      ...(matrix !== undefined ? { matrix } : {}),
      ...(once || matrix !== undefined || rng() > 0.25 ? {} : { reuse: { key: lit(`reuse-${id}`) } }),
      continueOnError: rng() < 0.1,
      timeoutMillis: 20 + Math.floor(rng() * 100),
      steps: [progStep("p")],
    })
  })
  const plan = makePlan(jobs)
  const ctx: StepCtx = makeCtx(plan)
  const grants = Object.fromEntries(
    jobs.map((j) => [j.id as string, autoGrant(rng() < 0.2 ? { start: "needs-approval" as const } : {})]),
  )
  let now = 0
  const booted = boot(jobs, { plan, grants, run: `run${seed}` })
  let state = booted.state
  const futures: Array<Future> = []
  const launched = new Set<string>()
  const destroyed = new Set<string>()
  const claimedAttempts = new Set<string>()
  const finishedStatus = new Map<string, string>()
  const outcomeQueued = new Set<string>()
  const pastEvents: Array<RunEvent> = []
  const capacityFailed = new Set<string>()

  const queue = (at: number, event: Future["event"]): void => {
    futures.push({ at, event })
  }

  const checkInvariants = (s: ExtendedRunState): void => {
    for (const e of s.instances) {
      const k = `${e.key.job} ${e.key.key}`
      if (e.state._tag === "Finished") {
        // No instance leaves Finished, and its status never changes.
        const prev = finishedStatus.get(k)
        if (prev === undefined) finishedStatus.set(k, e.state.status)
        else expect(e.state.status, `seed ${seed}: instance ${k} left Finished`).toBe(prev)
      }
      if (e.state._tag === "Attempting" || e.state._tag === "Unknown") {
        const cur = e.state.attempt
        const prefix = cur.split(".").slice(0, -1).join(".")
        const num = Number(cur.split(".").at(-1))
        const job = jobs.find((j) => (j.id as string) === e.key.job)
        // No Once instance is launched again after it was claimed: a higher
        // attempt number on an instance with a previously claimed attempt.
        if (job?.effect._tag === "Once" && num > 1) {
          const hadClaim = [...claimedAttempts].some((a) => a.startsWith(prefix) && a !== cur)
          expect(hadClaim, `seed ${seed}: Once relaunched after claim (${cur})`).toBe(false)
        }
      }
    }
  }

  const handleCommands = (commands: ReadonlyArray<unknown>, s: ExtendedRunState): void => {
    for (const c of commands) {
      const cmd = c as { readonly _tag: string; readonly attempt?: string; readonly key?: string; readonly at?: number; readonly lock?: string }
      switch (cmd._tag) {
        case "Launch": {
          const attempt = cmd.attempt as string
          launched.add(attempt)
          if (!capacityFailed.has(attempt) && rng() < 0.1) {
            capacityFailed.add(attempt)
            queue(now + 1, {
              _tag: "LaunchFailed",
              attempt: attempt as AttemptId,
              error: new LaunchError({ kind: "capacity", message: "busy" }),
            })
          } else {
            queue(now + 1 + Math.floor(rng() * 2), {
              _tag: "Launched",
              attempt: attempt as AttemptId,
              sandbox: { id: attempt },
            })
          }
          break
        }
        case "Lookup": {
          const inner = c as { readonly instance: { readonly job: string; readonly key: string }; readonly key: string }
          const hit = rng() < 0.5
          queue(now + 1 + Math.floor(rng() * 2), {
            _tag: "LookedUp",
            instance: asKey(inner.instance.job, inner.instance.key),
            key: inner.key,
            hit: hit ? Option.some({ run: `run${seed}-old`, outputs: { p: 1 } }) : Option.none(),
          })
          break
        }
        case "AcquireLock": {
          const waiting = s.instances.find(
            (e) => e.state._tag === "AwaitingLock" && e.state.lock === (cmd.lock as string),
          )
          if (waiting !== undefined) {
            queue(now + 1, { _tag: "LockGranted", instance: { ...waiting.key } })
          }
          break
        }
        case "Cancel": {
          if (rng() < 0.8) {
            queue(now + 1 + Math.floor(rng() * 3), {
              _tag: "Reported",
              attempt: cmd.attempt as AttemptId,
              report: report("cancelled"),
            })
          }
          break
        }
        case "Destroy": {
          destroyed.add(cmd.attempt as string)
          break
        }
        case "WakeAt": {
          queue(cmd.at as number, { _tag: "Tick" })
          break
        }
        default:
          break
      }
    }
  }

  const outcomeFor = (attempt: string): void => {
    const r = rng()
    const att = attempt as AttemptId
    if (r < 0.6) {
      queue(now + 5 + Math.floor(rng() * 10), { _tag: "Reported", attempt: att, report: report("success", { p: 1 }) })
    } else if (r < 0.7) {
      queue(now + 5 + Math.floor(rng() * 10), {
        _tag: "Reported",
        attempt: att,
        report: report("failure", {}, rng() < 0.5 ? "flaky" : "boom"),
      })
    } else if (r < 0.75) {
      queue(now + 5 + Math.floor(rng() * 10), { _tag: "Reported", attempt: att, report: report("cancelled") })
    } else if (r < 0.85) {
      queue(now + 3 + Math.floor(rng() * 5), {
        _tag: "LeaseExpired",
        attempt: att,
        liveness: rng() < 0.5 ? "stopped" : "absent",
      })
    } else if (r < 0.95) {
      queue(now + 2, { _tag: "LeaseExpired", attempt: att, liveness: "running" })
      queue(now + 6 + Math.floor(rng() * 6), {
        _tag: "Reported",
        attempt: att,
        report: report(rng() < 0.7 ? "success" : "failure", { p: 1 }, "flaky"),
      })
    }
    // else: nothing — the deadline Tick finishes the attempt.
  }

  // Boot already scheduled the first commands (launches, lookups, lock
  // acquisitions): feed them to the harness or nothing would ever happen.
  handleCommands(booted.commands, state)
  for (const e of state.instances) {
    if (e.state._tag === "Attempting" && e.state.state._tag === "Claimed") claimedAttempts.add(e.state.attempt)
  }
  checkInvariants(state)
  let iterations = 0
  while (state.phase !== "done" && iterations < 3000) {
    iterations++
    for (const e of state.instances) {
      if (e.state._tag === "AwaitingApproval") {
        queue(now + 1 + Math.floor(rng() * 4), {
          _tag: "Approved",
          instance: asKey(e.key.job, e.key.key),
          by: "op",
          plan: digest("plan-digest-1"),
        })
      } else if (e.state._tag === "Unknown") {
        queue(now + 2, {
          _tag: "Resolved",
          instance: asKey(e.key.job, e.key.key),
          as: rng() < 0.7 ? "success" : "failure",
          by: "op",
        })
      } else if (e.state._tag === "Attempting" && e.state.state._tag === "Claimed") {
        const marker = e.state.attempt
        if (!outcomeQueued.has(marker)) {
          outcomeQueued.add(marker)
          outcomeFor(e.state.attempt)
        }
      } else if (e.state._tag === "Attempting" && e.state.state._tag === "Intended" && rng() < 0.02) {
        queue(now + 1, { _tag: "CancelRequested", by: "op", instance: asKey(e.key.job, e.key.key) })
      }
    }
    if (futures.length === 0) {
      const ticked = step(plan, state, { _tag: "Tick" }, now + 1, ctx)
      state = ticked.state
      now += 1
      handleCommands(ticked.commands, state)
    } else {
      futures.sort((a, b) => a.at - b.at)
      const next = futures.shift() as Future
      now = Math.max(now, next.at)
      const result = step(plan, state, next.event, now, ctx)
      state = result.state
      handleCommands(result.commands, state)
      if (next.event._tag !== "Tick") pastEvents.push(next.event)
    }
    for (const e of state.instances) {
      if (e.state._tag === "Attempting" && e.state.state._tag === "Claimed") claimedAttempts.add(e.state.attempt)
    }
    checkInvariants(state)
    if (pastEvents.length > 0 && rng() < 0.05) {
      const replayed = pick(rng, pastEvents)
      const r2 = step(plan, state, replayed, now, ctx)
      expect(r2.state.instances, `seed ${seed}: replay changed instances`).toEqual(state.instances)
      // Repeats of Launch/WakeAt/Publish are allowed (idempotent by key);
      // anything else on replay would be a real second transition.
      const forbidden = (r2.commands as ReadonlyArray<{ readonly _tag: string }>).filter((c) =>
        ["Destroy", "Cancel", "AcquireLock", "ReleaseLock", "Lookup", "Remember"].includes(c._tag),
      )
      expect(forbidden, `seed ${seed}: replay emitted transition commands`).toEqual([])
    }
  }
  expect(state.phase, `seed ${seed}: run did not reach done`).toBe("done")
  expect(verdictOf(plan, state) === "pending", `seed ${seed}: verdict pending at done`).toBe(false)
  for (const a of launched) {
    expect(destroyed.has(a), `seed ${seed}: launched attempt ${a} never destroyed`).toBe(true)
  }
}

describe("randomized model", () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20])("seed %i reaches done with all invariants", (seed) => {
    drive(seed)
  }, 30_000)
})
