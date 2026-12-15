/**
 * What nested containers must never let through, and what they must not block:
 * - fork code (as the definition or as the checkout) with a daemon would reach beyond the package
 *   registries, escaping the pull-request network limit, so it is refused;
 * - a compute job has no daemon, so it is refused with its own reason;
 * - member and protected code keeps nested containers, and privileged stays refused.
 * What a nested daemon may pull: member code that may run one is granted the image registries
 * read-only (Egress holds them to GET and HEAD), so `docker pull` works; forks and jobs without
 * a daemon never see those hosts, and protected jobs keep exactly the network they asked for.
 */
import type { AdmissionRequest, PlanJob } from "@cf-ci/plan"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { describe, expect, it } from "vitest"
import { APT_HOSTS, DOWNLOAD_HOSTS, Policy, REGISTRIES, scopeOf, writeScopeOf } from "../src/policy.ts"

const yes = { _tag: "Literal" as const, value: true }
const restartable = { _tag: "Restartable" as const, infrastructureRetries: 2, failureRetries: 0, retryTags: [], backoffMillis: 0 }
const job = (o: Partial<PlanJob>): PlanJob => ({
  id: "p/ship" as never, effect: restartable, needs: [], when: yes, host: "sandbox", nestedContainers: false, pool: "default",
  image: { _tag: "Host" }, machine: { cpu: 1, memoryMiB: 1, diskMiB: 1 }, checkout: { _tag: "Commit", depth: 1 }, services: [], remoteCache: [], caches: [], secrets: [], env: {},
  network: { _tag: "Open" }, github: {}, privileged: false, continueOnError: false, timeoutMillis: 1, steps: [], source: { file: "ci/index.ts", line: 1 }, ...o,
})
/** The denial reason, or undefined when the job is admitted. */
const decide = (j: PlanJob, provenance: AdmissionRequest["provenance"] = "protected", code: AdmissionRequest["provenance"] = provenance) =>
  Effect.runPromise(
    Policy.safe.grant({
      repository: "a/b", pipeline: "p", provenance, code: { provenance: code, ref: "refs/heads/main", sha: "s" },
      actor: { kind: "github", id: "x" }, event: "Push", job: j,
    }).pipe(
      Effect.as(undefined as string | undefined),
      Effect.catchTag("Denied", (denied) => Effect.succeed(denied.reason)),
    ),
  )
/** The granted cache scopes. runPromise rejects when the job is refused, failing the test. */
const cachesOf = (j: PlanJob, provenance: AdmissionRequest["provenance"] = "member", code: AdmissionRequest["provenance"] = provenance, ref = "refs/heads/main") =>
  Effect.runPromise(
    Policy.safe.grant({
      repository: "a/b", pipeline: "p", provenance, code: { provenance: code, ref, sha: "s" },
      actor: { kind: "github", id: "x" }, event: "Push", job: j,
    }),
  ).then((grant) => ({ cacheRead: grant.cacheRead, cacheWrite: grant.cacheWrite }))
/** The granted network. runPromise rejects when the job is refused, failing the test. */
const networkOf = (j: PlanJob, provenance: AdmissionRequest["provenance"] = "member", code: AdmissionRequest["provenance"] = provenance) =>
  Effect.runPromise(
    Policy.safe.grant({
      repository: "a/b", pipeline: "p", provenance, code: { provenance: code, ref: "refs/heads/main", sha: "s" },
      actor: { kind: "github", id: "x" }, event: "Push", job: j,
    }),
  ).then((grant) => grant.network)

describe("nested containers", () => {
  it("are allowed when neither the definition nor the code is from a fork", async () => {
    for (const [p, c] of [["protected", "protected"], ["member", "member"], ["protected", "member"], ["member", "protected"]] as const) {
      expect(await decide(job({ nestedContainers: true }), p, c), `${p} ${c}`).toBeUndefined()
    }
  })
  it("are refused for fork code, while the same fork without them is admitted", async () => {
    for (const [p, c] of [["fork", "fork"], ["fork", "protected"], ["protected", "fork"], ["member", "fork"]] as const) {
      expect(await decide(job({ nestedContainers: true }), p, c), `${p} ${c}`).toMatch(/fork/)
      expect(await decide(job({ nestedContainers: false }), p, c), `${p} ${c}`).toBeUndefined()
    }
  })
  it("are refused for Job.compute, which has no daemon", async () => {
    expect(await decide(job({ nestedContainers: true, host: "isolate" }))).toMatch(/isolate/)
  })
  it("a compute job is admitted with no network and no cache scope, even when its plan asks", async () => {
    const j = job({ host: "isolate", network: { _tag: "Open" }, cache: "read-write" })
    expect(await decide(j)).toBeUndefined()
    expect(await networkOf(j)).toEqual({ _tag: "None" })
    expect(await cachesOf(j)).toEqual({ cacheRead: [], cacheWrite: Option.none() })
  })
  it("do not soften the privileged refusal", async () => {
    expect(await decide(job({ nestedContainers: true, privileged: true }))).toMatch(/privileged/)
  })
})

describe("image pulls for nested member jobs", () => {
  // API, token endpoint and blob redirect target of Docker Hub, GHCR, mirror.gcr.io and MCR.
  const PULL = ["registry-1.docker.io", "auth.docker.io", "production.cloudflare.docker.com", "ghcr.io", "pkg-containers.githubusercontent.com", "mirror.gcr.io", "mcr.microsoft.com"]
  it("adds every pull host to a nested member job on Open or Hosts, and nothing it did not ask for", async () => {
    for (const [p, c] of [["member", "member"], ["protected", "member"], ["member", "protected"]] as const) {
      const open = await networkOf(job({ nestedContainers: true }), p, c)
      if (open._tag !== "Hosts") throw new Error(`${p} ${c}: Open was not narrowed`)
      for (const h of [...PULL, "registry.npmjs.org"]) expect(open.hosts, `${p} ${c} ${h}`).toContain(h)
      const asked = await networkOf(job({ nestedContainers: true, network: { _tag: "Hosts", hosts: ["registry.npmjs.org", "evil.example.com"] } }), p, c)
      if (asked._tag !== "Hosts") throw new Error(`${p} ${c}: Hosts was not kept`)
      for (const h of [...PULL, "registry.npmjs.org"]) expect(asked.hosts, `${p} ${c} ${h}`).toContain(h)
      expect(asked.hosts, `${p} ${c}`).not.toContain("evil.example.com")
    }
  })
  it("adds none of them without nested containers, even for member code", async () => {
    for (const [p, c] of [["member", "member"], ["protected", "member"]] as const) {
      const network = await networkOf(job({ nestedContainers: false }), p, c)
      if (network._tag !== "Hosts") throw new Error(`${p} ${c}: Open was not narrowed`)
      for (const h of PULL) expect(network.hosts, `${p} ${c} ${h}`).not.toContain(h)
      expect(network.hosts, `${p} ${c}`).toContain("registry.npmjs.org")
    }
  })
  it("adds none of them for forks, which stay limited to the package registries", async () => {
    for (const [p, c] of [["fork", "fork"], ["member", "fork"]] as const) {
      const network = await networkOf(job({ nestedContainers: false }), p, c)
      if (network._tag !== "Hosts") throw new Error(`${p} ${c}: Open was not narrowed`)
      for (const h of PULL) expect(network.hosts, `${p} ${c} ${h}`).not.toContain(h)
    }
  })
  it("leaves protected jobs exactly as asked: Open stays Open, Hosts gains nothing", async () => {
    expect(await networkOf(job({ nestedContainers: true }), "protected", "protected")).toEqual({ _tag: "Open" })
    expect(await networkOf(job({ nestedContainers: true, network: { _tag: "Hosts", hosts: ["example.com"] } }), "protected", "protected")).toEqual({ _tag: "Hosts", hosts: ["example.com"] })
  })
  it("leaves network None alone for nested member jobs", async () => {
    expect(await networkOf(job({ nestedContainers: true, network: { _tag: "None" } }), "member", "member")).toEqual({ _tag: "None" })
  })
})

/**
 * A job's `cache` option only narrows what trust allows:
 * - a fork never writes, whatever it asks for;
 * - "write" keeps the job's own scope for writing and reads nothing;
 * - "none" grants nothing either way;
 * - "read" keeps reads and drops the write;
 * - an absent field (older plans) grants exactly what trust alone grants.
 */
describe("per-job cache rules", () => {
  it("never lets a fork write, with write or read-write", async () => {
    for (const cache of ["write", "read-write"] as const) {
      const grant = await cachesOf(job({ cache }), "fork", "fork")
      expect(Option.isNone(grant.cacheWrite), cache).toBe(true)
    }
    expect((await cachesOf(job({ cache: "read-write" }), "fork", "fork")).cacheRead).toEqual(["trusted"])
    expect((await cachesOf(job({ cache: "write" }), "fork", "fork")).cacheRead).toEqual([])
  })
  it("lets a pull-request job with write touch only members and read nothing", async () => {
    const grant = await cachesOf(job({ cache: "write" }), "member", "member", "refs/pull/7/head")
    expect(grant.cacheRead).toEqual([])
    expect(grant.cacheWrite).toEqual(Option.some("members"))
  })
  it("grants nothing to read or write for none on a protected job", async () => {
    const grant = await cachesOf(job({ cache: "none" }), "protected", "protected")
    expect(grant.cacheRead).toEqual([])
    expect(Option.isNone(grant.cacheWrite)).toBe(true)
  })
  it("keeps the trusted read and drops the write for read on a protected job", async () => {
    const grant = await cachesOf(job({ cache: "read" }), "protected", "protected")
    expect(grant.cacheRead).toEqual(["trusted"])
    expect(Option.isNone(grant.cacheWrite)).toBe(true)
  })
  it("shares members across member branches and same-repo PRs, while keeping forks isolated", async () => {
    const cases = [
      { p: "protected", c: "protected", ref: "refs/heads/main", read: ["trusted"], write: Option.some("trusted") },
      { p: "member", c: "member", ref: "refs/heads/feature", read: ["trusted", "members"], write: Option.some("members") },
      { p: "member", c: "member", ref: "refs/pull/7/head", read: ["trusted", "members"], write: Option.some("members") },
      { p: "protected", c: "member", ref: "refs/heads/gh-readonly-queue/main/pr-7-abc", read: ["trusted", "members"], write: Option.some("members") },
      { p: "fork", c: "fork", ref: "refs/pull/7/head", read: ["trusted"], write: Option.none() },
      { p: "member", c: "fork", ref: "refs/pull/8/head", read: ["trusted"], write: Option.none() },
    ] as const
    for (const { p, c, ref, read, write } of cases) {
      const unset = await cachesOf(job({}), p, c, ref)
      expect(unset.cacheRead, `${p} ${c} ${ref} unset`).toEqual(read)
      expect(unset.cacheWrite, `${p} ${c} ${ref} unset`).toEqual(write)
      expect(await cachesOf(job({ cache: "read-write" }), p, c, ref), `${p} ${c} ${ref} explicit`).toEqual(unset)
    }
    expect(scopeOf("refs/pull/7/head")).toBe("members")
    expect(scopeOf("refs/heads/feature")).toBe("members")
  })
})

// Grants live in Durable Object storage. A structured clone drops Option.none()'s tag, and Option's own helpers then read
// `{}` as Some(undefined): a fork or a read-only job saved caches under the scope "undefined" until this was found live.
describe("write scope after storage", () => {
  it("a fork, a read-only job and a deploy write nowhere; a protected job writes trusted", async () => {
    const stored = async (j: PlanJob, p: AdmissionRequest["provenance"]) => writeScopeOf(structuredClone(await cachesOf(j, p, p)))
    expect(await stored(job({}), "fork")).toBeNull()
    expect(await stored(job({ cache: "read" }), "protected")).toBeNull()
    expect(await stored(job({ cache: "none" }), "protected")).toBeNull()
    expect(await stored(job({}), "protected")).toBe("trusted")
  })
})

describe("Debian apt hosts in REGISTRIES", () => {
  it("exports APT_HOSTS and includes them in REGISTRIES without affecting Network.none", async () => {
    expect(APT_HOSTS).toEqual(["deb.debian.org", "security.debian.org"])
    for (const h of APT_HOSTS) expect(REGISTRIES).toContain(h)
    const open = await networkOf(job({ network: { _tag: "Open" } }), "member", "member")
    expect(open).toMatchObject({ _tag: "Hosts" })
    if (open._tag === "Hosts") {
      for (const h of APT_HOSTS) expect(open.hosts).toContain(h)
    }
    const asked = await networkOf(job({ network: { _tag: "Hosts", hosts: ["deb.debian.org", "evil.example.com"] } }), "fork", "fork")
    expect(asked).toEqual({ _tag: "Hosts", hosts: ["deb.debian.org"] })
    expect(await networkOf(job({ network: { _tag: "None" } }), "member", "member")).toEqual({ _tag: "None" })
  })
})

describe("download hosts in REGISTRIES", () => {
  it("includes browser download hosts in member Open networks", async () => {
    expect(DOWNLOAD_HOSTS).toContain("cdn.playwright.dev")
    expect(DOWNLOAD_HOSTS).toContain("storage.googleapis.com")
    for (const h of DOWNLOAD_HOSTS) expect(REGISTRIES).toContain(h)
    const open = await networkOf(job({ network: { _tag: "Open" } }), "member", "member")
    if (open._tag !== "Hosts") throw new Error("Open was not narrowed")
    for (const h of DOWNLOAD_HOSTS) expect(open.hosts).toContain(h)
  })
})

describe("Image.oci admission", () => {
  it("admits valid public images for protected, member, and fork jobs", async () => {
    for (const ref of ["node:22", "ghcr.io/acme/ci:v1", "quay.io/acme/runner@sha256:" + "a".repeat(64)]) {
      for (const p of ["protected", "member", "fork"] as const) {
        expect(await decide(job({ image: { _tag: "Oci", ref } }), p, p), `${p} ${ref}`).toBeUndefined()
      }
    }
  })
  it("denies invalid or non-public image references with a clear message", async () => {
    for (const bad of ["", "UPPER/app:1", "localhost/app:1", "127.0.0.1/app:1", "registry.example.com:5000/app:1"]) {
      expect(await decide(job({ image: { _tag: "Oci", ref: bad } }), "protected", "protected"), bad).toBeDefined()
    }
  })
  it("denies unlisted registries for non-protected jobs, while admitting them for protected jobs", async () => {
    const custom = { _tag: "Oci" as const, ref: "registry.example.com/acme/ci:1" }
    expect(await decide(job({ image: custom }), "protected", "protected")).toBeUndefined()
    for (const [p, c] of [["member", "member"], ["fork", "fork"], ["protected", "member"]] as const) {
      expect(await decide(job({ image: custom }), p, c), `${p} ${c}`).toMatch(/registry\.example\.com/)
    }
  })
  it("requires protected trust for registrySecret and rejects empty secrets", async () => {
    const priv = { _tag: "Oci" as const, ref: "ghcr.io/acme/private:1", registrySecret: "GHCR_TOKEN" }
    expect(await decide(job({ image: priv }), "protected", "protected")).toBeUndefined()
    for (const [p, c] of [["member", "member"], ["fork", "fork"], ["protected", "member"], ["member", "protected"]] as const) {
      expect(await decide(job({ image: priv }), p, c), `${p} ${c}`).toMatch(/registry secret/)
    }
    expect(await decide(job({ image: { _tag: "Oci", ref: "ghcr.io/acme/private:1", registrySecret: "" } }), "protected", "protected")).toMatch(/empty/)
  })
})
