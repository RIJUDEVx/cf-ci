import { describe, expect, it } from "vitest"
import { initial, metaKey, step, verdictOf, type ExtendedRunState } from "../src/index.ts"
import { digest, grantsFor, makeCtx, makeJob, makePlan, rid, testFiles } from "./helper.ts"

// A dynamic split is a matrix whose elements are shard indices: the files come later, batch by batch, from the
// Run's queue. Each test names the silent, destructive defect:
// - a file list that matched nothing passing the run because no shard ran anything (a green run with no tests);
// - a dynamic element that carries files of its own, which would run the same slice on every batch;
// - shards that do not each get a machine, so one machine runs the whole queue and the split buys nothing.

const jobs = (dynamic: boolean): ReadonlyArray<ReturnType<typeof makeJob>> => [makeJob("unit", {
  matrix: {
    over: {
      _tag: "Split",
      files: { _tag: "FilesList", globs: ["**/*.test.ts"] },
      shards: 3,
      suite: "ci/unit",
      ...(dynamic ? { dynamic: true } : {}),
    },
    key: { _tag: "Op", op: "concat", args: [{ _tag: "Get", of: { _tag: "Element" }, key: "index" }] },
    max: 3,
    concurrency: 3,
    failFast: !dynamic,
  },
})]

/** Boot with a file list, which `boot` cannot inject: it wires the one that matches nothing. */
const bootWith = (files: ReadonlyArray<string>, dynamic: boolean): {
  readonly plan: ReturnType<typeof makePlan>
  readonly state: ExtendedRunState
  readonly commands: ReadonlyArray<unknown>
} => {
  const plan = makePlan(jobs(dynamic))
  const ctx = makeCtx(plan, testFiles({ list: () => [...files] }))
  const s0 = initial({ run: rid("run1"), pipeline: "ci", event: {}, inputs: {} })
  const booted = step(plan, s0, { _tag: "Planned", digest: digest("plan-digest-1"), grants: grantsFor(jobs(dynamic)) }, 0, ctx)
  return { plan, state: booted.state, commands: booted.commands as ReadonlyArray<unknown> }
}

const elements = (state: ExtendedRunState): ReadonlyArray<unknown> =>
  state.instances.map((e) => state.extra.instances[metaKey(e.key)]?.element)

describe("a dynamic split job", () => {
  it("gives each shard an index and no files of its own", () => {
    expect(elements(bootWith(["a.test.ts", "b.test.ts"], true).state)).toEqual([{ index: 0 }, { index: 1 }])
  })

  it("fails the job when the file list is empty, exactly as a static split does", () => {
    for (const dynamic of [false, true]) {
      const { plan, state } = bootWith([], dynamic)
      expect(state.instances).toHaveLength(0)
      expect(verdictOf(plan, state)).toBe("failure")
    }
  })

  it("keeps a static split's shards as fixed file lists", () => {
    expect(elements(bootWith(["a.test.ts", "b.test.ts"], false).state)).toEqual([
      { index: 0, files: ["a.test.ts"] },
      { index: 1, files: ["b.test.ts"] },
    ])
  })

  it("starts one machine per shard, all pulling from the same queue", () => {
    const launched = bootWith(["a.test.ts", "b.test.ts", "c.test.ts"], true).commands
      .filter((c) => (c as { readonly _tag: string })._tag === "Launch")
    expect(launched).toHaveLength(3)
  })
})
