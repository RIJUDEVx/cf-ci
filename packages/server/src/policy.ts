import type { AdmissionRequest, Grant, PlanJob } from "@cf-ci/plan"
import { Denied, parseRef } from "@cf-ci/plan"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import type { Policy } from "./config.ts"
import { secretProblem } from "./deploy.ts"
import { message } from "./util.ts"

const HOURS = 3_600_000

/** Scope shared by non-fork member builds (member branches, same-repo PRs, merge_group). Trusted code reads only "trusted", so member builds can never feed it. */
export const scopeOf = (_ref: string): string => "members"

/** Debian apt repositories; Egress treats these as read-only (GET/HEAD) over http: and https:. */
export const APT_HOSTS: ReadonlyArray<string> = ["deb.debian.org", "security.debian.org"]

/**
 * Public browser/tool download hosts (Playwright's CDN, its redirect targets and
 * fallbacks); Egress treats these as read-only (GET/HEAD).
 */
export const DOWNLOAD_HOSTS: ReadonlyArray<string> = [
  "cdn.playwright.dev", "storage.googleapis.com", "playwright.download.prss.microsoft.com",
  "playwright.azureedge.net", "playwright-akamai.azureedge.net", "playwright-verizon.azureedge.net",
]

/** What non-protected code may reach: places that hand out packages. It cannot send a build's data anywhere else. */
export const REGISTRIES: ReadonlyArray<string> = [
  "registry.npmjs.org", "registry.yarnpkg.com", "pypi.org", "files.pythonhosted.org",
  "proxy.golang.org", "sum.golang.org", "index.crates.io", "static.crates.io",
  "rubygems.org", "nodejs.org", ...APT_HOSTS, ...DOWNLOAD_HOSTS,
]
/** Where untrusted code may have a service image pulled from: a registry of its own would be told what is asked of it. */
const IMAGE_REGISTRIES = ["docker.io", "ghcr.io", "quay.io", "public.ecr.aws", "mcr.microsoft.com", "gcr.io", "registry.k8s.io"]
/**
 * Hosts a nested-containers daemon may READ public images from. The gateway ends TLS and matches exact
 * hosts without following redirects, so each registry needs its API, its token endpoint and the host its
 * blob downloads redirect to: Docker Hub redirects blobs to production.cloudflare.docker.com, GHCR to
 * pkg-containers.githubusercontent.com, while mirror.gcr.io serves both from one host. MCR redirects to a
 * host per region. Anything unlisted fails closed with 403. Egress answers only GET and HEAD on these hosts, as a job could otherwise push to a
 * registry it controls. A query string on a GET can still carry data out, but the package registries
 * already allow that, so this opens no new channel.
 */
export const IMAGE_PULL_HOSTS: ReadonlyArray<string> = ["registry-1.docker.io", "auth.docker.io", "production.cloudflare.docker.com", "ghcr.io", "pkg-containers.githubusercontent.com", "mirror.gcr.io", "mcr.microsoft.com", "*.data.mcr.microsoft.com"]
const imageProblem = (image: string, trusted: boolean): string | undefined => {
  try {
    const { registry } = parseRef(image)
    if (!registry.includes(".") || registry.includes(":") || /^[\d.]+$/.test(registry)) return `${registry} is not a public registry`
    return trusted || IMAGE_REGISTRIES.includes(registry) ? undefined : `a pull request may not use images from ${registry}`
  } catch (e) { return message(e) }
}
const narrowed = (asked: PlanJob["network"], images: boolean): PlanJob["network"] => {
  if (asked._tag === "None") return asked
  const hosts = asked._tag === "Open" ? [...REGISTRIES] : asked.hosts.filter((h) => REGISTRIES.includes(h))
  // A nested daemon pulls its own images through the gateway, so member code that may run one reaches
  // the image registries too. Egress holds these hosts to GET and HEAD.
  if (images) for (const h of IMAGE_PULL_HOSTS) if (!hosts.includes(h)) hosts.push(h)
  return { _tag: "Hosts", hosts }
}

const grant = (r: AdmissionRequest): Effect.Effect<Grant, Denied> => {
  const deny = (reason: string) => Effect.fail(new Denied({ reason }))
  const trusted = r.provenance === "protected" && r.code.provenance === "protected"
  const once = r.job.effect._tag === "Once"
  const environment = r.job.effect._tag === "Once" ? r.job.effect.environment : undefined
  if (once && !trusted) return deny("run-once jobs (deploys) run only on commits of a protected branch")
  if (r.job.secrets.length > 0 && environment === undefined) return deny("only a Job.once with an environment gets secrets: they belong to the environment")
  if (once && r.job.reuse !== undefined) return deny("a run-once job is never reused")
  for (const s of r.job.secrets) {
    const problem = secretProblem(s, r.job.network)
    if (problem !== undefined) return deny(`secret ${s.name}: ${problem}`)
  }
  for (const s of r.job.services) {
    const problem = imageProblem(s.ref, trusted)
    if (problem !== undefined) return deny(`service "${s.name}": ${problem}`)
  }
  if (!once && r.job.checkout._tag === "Commit" && r.job.checkout.ref !== undefined) return deny("checkout.ref is for run-once jobs")
  const fork = r.provenance === "fork" || r.code.provenance === "fork"
  if (r.job.image._tag === "Oci") {
    if (r.job.image.registrySecret !== undefined) {
      if (r.job.image.registrySecret === "") return deny("image: registrySecret must not be empty")
      if (!trusted) return deny("image: only a protected job may use a registry secret")
    }
    const problem = imageProblem(r.job.image.ref, trusted)
    if (problem !== undefined) return deny(`image: ${problem}`)
  }
  // A compute runs in a Worker isolate with no bindings: no daemon, and no network even if the definition asks.
  const compute = r.job.host === "isolate"
  if (compute && r.job.nestedContainers) return deny("Job.compute (isolate) cannot use nested containers: it runs in a Worker isolate with no daemon")
  if (r.job.nestedContainers && fork) return deny("nested containers are refused for fork code: the daemon would reach beyond the package registries")
  if (r.job.privileged) return deny("privileged jobs are refused by Policy.safe")
  if (Object.entries(r.job.github).some(([k, v]) => k !== "contents" || (v === "write" && !once))) return deny("Policy.safe grants contents: read, and contents: write to run-once jobs")
  const own = scopeOf(r.code.ref)
  // A job narrows what trust allows, never widens it. Plans saved before the field existed decode it as read-write.
  const cache = r.job.cache ?? "read-write"
  // Protected code always reads only "trusted". Member jobs read trusted first so an exact hit
  // from main wins over a stale member-scope entry; "members" stays the fallback and only write target.
  const read: Array<string> = once ? [] : trusted || fork ? ["trusted"] : ["trusted", own]
  const written: Option.Option<string> = once || fork ? Option.none() : Option.some(trusted ? "trusted" : own)
  return Effect.succeed({
    environments: environment === undefined ? [] : [environment], secrets: r.job.secrets, secretFallback: "reject",
    // A compute gets no network at all: the Dynamic Worker is started with `globalOutbound: null`.
    network: compute ? { _tag: "None" } : trusted ? r.job.network : narrowed(r.job.network, r.job.nestedContainers && !fork),
    // A deploy uses nothing a test job may have written, and a compute never reads or writes a cache.
    cacheRead: compute || cache === "write" || cache === "none" ? [] : read,
    cacheWrite: compute || cache === "read" || cache === "none" ? Option.none() : written,
    github: { contents: r.job.github["contents"] ?? "read" },
    privileged: false,
    start: fork ? "needs-approval" : "automatic",
    maxMillis: 2 * HOURS,
  })
}

/**
 * The scope a job may write caches to, or null. Grants are kept in Durable Object storage, and a structured clone
 * drops Option.none()'s tag: `{}` reads as Some(undefined) to Option's own helpers, and a fork would write.
 */
export const writeScopeOf = (grant: Grant): string | null => {
  const value = (grant.cacheWrite as { readonly value?: unknown }).value
  return typeof value === "string" ? value : null
}

export const Policy_: { readonly safe: Policy; make(grant: Policy["grant"], o?: Partial<Pick<Policy, "definition">>): Policy } = {
  safe: { grant, definition: (p) => (p === "fork" ? "base" : "head") },
  make: (g, o) => ({ grant: g, definition: o?.definition ?? ((p) => (p === "fork" ? "base" : "head")) }),
}
export { Policy_ as Policy }
