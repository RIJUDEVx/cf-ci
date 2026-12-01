import type { AdmissionRequest, Grant } from "@cf-ci/plan"
import { Denied } from "@cf-ci/plan"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import type { Policy } from "./config.ts"

const HOURS = 3_600_000

/** Scope a pull request's caches live in. Trusted code reads only "trusted", so a pull request can never feed it. */
export const scopeOf = (ref: string): string => {
  const pull = /^refs\/pull\/(\d+)\//.exec(ref)
  return pull === null ? "untrusted" : `pr-${pull[1]}`
}

const grant = (r: AdmissionRequest): Effect.Effect<Grant, Denied> => {
  if (r.job.effect._tag === "Once") return Effect.fail(new Denied({ reason: "run-once jobs (deploys) are not supported yet" }))
  if (r.job.secrets.length > 0) return Effect.fail(new Denied({ reason: "secrets are not supported yet" }))
  if (r.job.services.length > 0) return Effect.fail(new Denied({ reason: "services are not supported yet: start them from the job's base" }))
  if (r.job.image._tag === "Oci") return Effect.fail(new Denied({ reason: "images other than Image.host are not supported yet: put tools in the job's base" }))
  if (r.job.host === "isolate") return Effect.fail(new Denied({ reason: "Job.compute is not supported yet" }))
  if (r.job.from !== undefined) return Effect.fail(new Denied({ reason: "workspaces (from) are not supported yet" }))
  if (r.job.nestedContainers) return Effect.fail(new Denied({ reason: "nested containers are not supported yet" }))
  if (r.job.privileged) return Effect.fail(new Denied({ reason: "privileged jobs are refused by Policy.safe" }))
  if (Object.entries(r.job.github).some(([k, v]) => v === "write" || k !== "contents")) {
    return Effect.fail(new Denied({ reason: "Policy.safe grants only contents: read" }))
  }
  const trusted = r.provenance === "protected" && r.code.provenance === "protected"
  const fork = r.provenance === "fork" || r.code.provenance === "fork"
  const own = scopeOf(r.code.ref)
  return Effect.succeed({
    environments: [], secrets: [], secretFallback: "reject",
    network: r.job.network,
    cacheRead: trusted ? ["trusted"] : fork ? ["trusted"] : [own, "trusted"],
    cacheWrite: trusted ? Option.some("trusted") : fork ? Option.none() : Option.some(own),
    github: { contents: "read" },
    privileged: false,
    start: fork ? "needs-approval" : "automatic",
    maxMillis: 2 * HOURS,
  })
}

export const Policy_: { readonly safe: Policy; make(grant: Policy["grant"], o?: Partial<Pick<Policy, "definition">>): Policy } = {
  safe: { grant, definition: (p) => (p === "fork" ? "base" : "head") },
  make: (g, o) => ({ grant: g, definition: o?.definition ?? ((p) => (p === "fork" ? "base" : "head")) }),
}
export { Policy_ as Policy }
