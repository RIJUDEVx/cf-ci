/** Failure-first tests for the artifact control plane in @cf-ci/server.
 *
 *  Each test exists because the code can fail silently or destructively in
 *  exactly that way:
 *  - forged output: a job reports another job's step, or its own upload.
 *  - partial upload: no R2 object, or an object without a stored checksum,
 *    resolves to nothing and lists nowhere.
 *  - download: only GET/HEAD, attachment with a safe filename, nosniff,
 *    no-store; 404 when the object is gone, 400 on a bad name.
 */

import { describe, expect, it } from "vitest"
import { FakeBucket } from "../../blobs/test/fake.ts"
import { setConfig, type Env } from "../src/config.ts"
import { asArtifactDescriptor, downloadArtifact, listArtifacts, resolveArtifactClaim, trustedOutputs } from "../src/artifacts.ts"

const RUN = "a".repeat(20)
const OTHER_RUN = "b".repeat(20)
const attempt = (run: string, job: string, key: string, n: number): string => `${run}.${job}.${key}.${n}`
const output = (step: string): { readonly _tag: "Output"; readonly step: string } => ({ _tag: "Output", step })

setConfig({
  repositories: ["o/r"],
  protectedBranches: ["main"],
  policy: { grant: (() => {}) as never, definition: (() => "head") as never },
  maxMachines: 1,
  locationHint: "en" as never,
  toolchain: { apt: [], run: "true" },
})

describe("descriptors and names", () => {
  it("accepts only {attempt, name} with a valid name", () => {
    expect(asArtifactDescriptor({ attempt: "a", name: "r" })).toEqual({ attempt: "a", name: "r" })
    for (const bad of [null, "x", [], { attempt: "a" }, { name: "r" }, { attempt: 1, name: "r" }, { attempt: "a", name: "x/y" }, { attempt: "", name: "r" }, { attempt: "a", name: "" }]) {
      expect(asArtifactDescriptor(bad), JSON.stringify(bad)).toBeUndefined()
    }
  })
})

describe("resolveArtifactClaim", () => {
  const good = { attempt: attempt(RUN, "p/build", "", 1), name: "report" }
  const base = {
    uploads: new Set(["p/build/pack"]), from: output("p/build/pack"),
    head: async () => ({ size: 12, sha256: "d".repeat(64) }),
    signUrl: async (object: string): Promise<string> => `https://cdn.invalid/${object}`,
  }
  it("resolves an upload, from whichever run it was kept", async () => {
    expect(await resolveArtifactClaim({ ...base, evaluated: good })).toMatchObject({ sha256: "d".repeat(64), name: "report", bytes: 12 })
    expect(await resolveArtifactClaim({ ...base, evaluated: { ...good, attempt: attempt(OTHER_RUN, "p/build", "", 2) } })).toBeDefined()
    expect(await resolveArtifactClaim({ ...base, from: { _tag: "Get", of: output("p/build/pack"), key: "x" }, evaluated: good })).toBeDefined()
  })
  it("a value the author or a program could have made up never resolves", async () => {
    expect(await resolveArtifactClaim({ ...base, from: { _tag: "Literal", value: good }, evaluated: good })).toBeUndefined()
    expect(await resolveArtifactClaim({ ...base, from: output("p/build/program"), evaluated: good })).toBeUndefined()
    expect(await resolveArtifactClaim({ ...base, from: { _tag: "Op", op: "orElse", args: [output("p/build/pack"), { _tag: "Literal", value: good }] }, evaluated: good })).toBeUndefined()
    expect(await resolveArtifactClaim({ ...base, from: { _tag: "Input", name: "x" }, evaluated: good })).toBeUndefined()
  })
  it("a missing object or another shape never resolves", async () => {
    expect(await resolveArtifactClaim({ ...base, evaluated: good, head: async () => null })).toBeUndefined()
    for (const evaluated of [undefined, null, "artifact/report", { ...good, name: "x/y" }]) expect(await resolveArtifactClaim({ ...base, evaluated })).toBeUndefined()
  })
})

describe("trustedOutputs", () => {
  const always = { _tag: "Literal" as const, value: true }
  const steps = [
    { _tag: "Program" as const, id: "p/build/list" as never, input: {}, success: {}, when: always },
    { _tag: "ArtifactPut" as const, id: "p/build/pack" as never, name: "report", path: always, when: always },
  ]
  it("a job cannot speak for another job's step, nor for its own upload", () => {
    expect(trustedOutputs({
      steps, attempt: "a1", confirmed: new Set(["report"]),
      outputs: { "p/build/list": [1], "p/build/pack": { attempt: "other", name: "report" }, "p/deploy/version": "forged" },
    })).toEqual({ "p/build/list": [1], "p/build/pack": { attempt: "a1", name: "report" } })
  })
  it("an upload that never completed has no output", () => {
    expect(trustedOutputs({ steps, attempt: "a1", confirmed: new Set(), outputs: { "p/build/pack": { attempt: "a1", name: "report" } } })).toEqual({})
  })
})

describe("list and download over R2", () => {
  const bucket = (): FakeBucket => new FakeBucket()
  const envWith = (run: { exists: boolean; jobs: ReadonlyArray<{ job: string; key: string; status: string; attempt?: string }> }, attempts: Record<string, ReadonlyArray<{ name: string; sha256: string; bytes: number }>>, store: FakeBucket): Env => {
    const namespaces = {
      RUN: { getByName: () => ({ exists: async () => run.exists, view: async () => ({ run: { id: RUN }, problems: [], jobs: run.jobs }) }) },
      ATTEMPT: { getByName: (id: string) => ({ artifacts: async () => attempts[id] ?? [] }) },
    }
    return { ...namespaces, BUCKET: store as unknown as R2Bucket, PUBLIC_URL: "https://ci.invalid", GITHUB_APP_ID: "", GITHUB_APP_KEY: "", GITHUB_WEBHOOK_SECRET: "", SIGNING_KEY: "", OPERATOR_TOKEN: "" } as unknown as Env
  }

  it("lists every attempt's confirmed artifacts", async () => {
    const env = envWith(
      { exists: true, jobs: [{ job: "p/build", key: "", status: "success", attempt: "a1" }, { job: "p/test", key: "", status: "failure", attempt: "a2" }, { job: "p/skip", key: "", status: "success" }] },
      { a1: [{ name: "report", sha256: "d".repeat(64), bytes: 3 }], a2: [{ name: "ghost", sha256: "e".repeat(64), bytes: 1 }] },
      bucket(),
    )
    expect((await listArtifacts(env, RUN)).map((a) => a.name)).toEqual(["report", "ghost"])
    expect(await listArtifacts(envWith({ exists: false, jobs: [] }, {}, bucket()), "f".repeat(20))).toEqual([])
  })

  it("downloads with a safe attachment name, or 404/400/405", async () => {
    const store = bucket()
    const { artifactObjectKey: keyOf } = await import("@cf-ci/blobs")
    const { sha256 } = await import("../src/util.ts")
    const hash = await sha256("a1")
    await store.seed(keyOf(hash, "my report"), "body-bytes", { sha256: "s".repeat(64), uploadedAt: "1" })
    const env = envWith({ exists: true, jobs: [] }, {}, store)

    const get = await downloadArtifact(env, new Request("https://ci.invalid/x"), "a1", "my report")
    expect(get.status).toBe(200)
    expect(await get.text()).toBe("body-bytes")
    expect(get.headers.get("content-type")).toBe("application/zstd")
    expect(get.headers.get("content-disposition")).toBe('attachment; filename="my_report.tar.zst"')
    expect(get.headers.get("x-content-type-options")).toBe("nosniff")

    const head = await downloadArtifact(env, new Request("https://ci.invalid/x", { method: "HEAD" }), "a1", "my report")
    expect(head.status).toBe(200)
    expect(await head.text()).toBe("")

    expect((await downloadArtifact(env, new Request("https://ci.invalid/x"), "a1", "gone")).status).toBe(404)
    expect((await downloadArtifact(env, new Request("https://ci.invalid/x"), "a1", "a/b")).status).toBe(400)
    expect((await downloadArtifact(env, new Request("https://ci.invalid/x", { method: "POST" }), "a1", "my report")).status).toBe(405)
  })
})
