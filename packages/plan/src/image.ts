/**
 * Docker reference rules for `services[].ref`, shared by the runner that pulls and the control plane that allows: `name[:tag][@digest]`, where `name` may carry a
 * registry host. Defaults: registry `docker.io`, single-component repositories gain `library/`, tag `latest`.
 * A digest pins the image; a tag resolves through the control plane at pull time.
 */

export interface OciRef {
  /** Registry host as written, lowercased (`docker.io` when omitted). */
  readonly registry: string
  /** Repository path (`library/postgres` for bare `postgres`). */
  readonly repository: string
  /** Tag (`latest` when neither tag nor digest was written). Undefined when a digest was written without a tag. */
  readonly tag: string | undefined
  /** `algorithm:hex` as written. Undefined for a tag reference. */
  readonly digest: string | undefined
  readonly original: string
}

const COMPONENT = "[a-z0-9]+(?:[._-][a-z0-9]+)*"
const REPOSITORY = new RegExp(`^${COMPONENT}(?:/${COMPONENT})*$`)
const TAG = /^[\w][\w.-]{0,127}$/
const DIGEST = /^[A-Za-z][A-Za-z0-9+_.-]*:[0-9A-Fa-f]{32,}$/
const HOST = /^(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)*|localhost)(?::[0-9]{1,5})?$/

function fail(ref: string, reason: string): never {
  throw new Error(`invalid image reference ${JSON.stringify(ref)}: ${reason}`)
}

/** Parses a service image reference. Throws with a clear message when it is not one. */
export function parseRef(ref: string): OciRef {
  if (ref === "" || ref.length > 4096) fail(ref, "it is empty or longer than 4096 characters")
  let name = ref
  let digest: string | undefined
  const at = ref.indexOf("@")
  if (at !== -1) {
    name = ref.slice(0, at)
    digest = ref.slice(at + 1)
    if (digest === undefined || !DIGEST.test(digest)) fail(ref, "the digest is not `algorithm:hex`")
  }
  if (name === "" || name.includes("@") || name.includes(" ") || name.includes("\0")) {
    fail(ref, "the name part is empty or contains whitespace, @ or NUL")
  }
  const parts = name.split("/")
  if (parts.some((part) => part === "" || part === "." || part === "..")) {
    fail(ref, "the name has an empty, . or .. segment")
  }
  let registry: string
  let repoParts: string[]
  const first = parts[0] ?? ""
  if (parts.length > 1 && (first.includes(".") || first.includes(":") || first === "localhost")) {
    if (!HOST.test(first)) fail(ref, `the registry host ${JSON.stringify(first)} is not a host name`)
    registry = first.toLowerCase()
    repoParts = parts.slice(1)
  } else {
    registry = "docker.io"
    repoParts = parts
  }
  // The tag colon belongs to the last component only; a registry port colon was consumed above.
  const last = repoParts[repoParts.length - 1] ?? ""
  let repository = repoParts.join("/")
  let tag: string | undefined
  const colon = last.indexOf(":")
  if (colon !== -1) {
    tag = last.slice(colon + 1)
    if (tag === undefined || !TAG.test(tag)) fail(ref, `the tag ${JSON.stringify(last.slice(colon + 1))} is not a tag`)
    repository = [...repoParts.slice(0, -1), last.slice(0, colon)].join("/")
  }
  if (registry === "docker.io" && !repository.includes("/")) repository = `library/${repository}`
  if (!REPOSITORY.test(repository)) fail(ref, "the repository has an upper-case or otherwise illegal segment")
  if (digest === undefined && tag === undefined) tag = "latest"
  return { registry, repository, tag, digest, original: ref }
}

/** `registry/repository`, lowercased: what the server matches against the job's declared list. */
export function normalizedRepo(ref: OciRef): string {
  return `${ref.registry.toLowerCase()}/${ref.repository.toLowerCase()}`
}

/** What goes in the manifest URL: the digest when pinned, otherwise the tag. */
export function manifestReference(ref: OciRef): string {
  return ref.digest ?? ref.tag ?? "latest"
}
