const encoder = new TextEncoder()
export const hex = (bytes: ArrayBuffer | Uint8Array): string => [...new Uint8Array(bytes as ArrayBuffer)].map((b) => b.toString(16).padStart(2, "0")).join("")
export const sha256 = async (data: string | Uint8Array): Promise<string> =>
  hex(await crypto.subtle.digest("SHA-256", typeof data === "string" ? encoder.encode(data) : data))
export const randomToken = (): string => hex(crypto.getRandomValues(new Uint8Array(24)))
export const b64url = (text: string): string => btoa(String.fromCharCode(...encoder.encode(text))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")
export const unb64url = (text: string): string | undefined => {
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0))) } catch { return undefined }
}
/** Claim and lease tokens carry the attempt they belong to, so the Worker can route without a lookup. */
export const tokenFor = (attempt: string, secret: string): string => `${b64url(attempt)}.${secret}`
export const parseToken = (header: string | null): { readonly attempt: string; readonly token: string } | undefined => {
  const token = /^Bearer (\S+)$/.exec(header ?? "")?.[1]
  const name = token?.split(".")[0]
  if (token === undefined || name === undefined) return undefined
  const attempt = unb64url(name)
  return attempt === undefined ? undefined : { attempt, token }
}
export const sameText = (a: string, b: string): boolean => {
  const x = encoder.encode(a), y = encoder.encode(b)
  return x.length === y.length && crypto.subtle.timingSafeEqual(x, y)
}
export const message = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 500)

/** The whole body, or undefined as soon as it is over `max`: the length a caller declares is only a hint. */
export const bounded = async (request: Request, max: number): Promise<Uint8Array | undefined> => {
  if (Number(request.headers.get("content-length") ?? "0") > max) return undefined
  const parts: Uint8Array[] = []
  let size = 0
  for await (const part of (request.body ?? []) as AsyncIterable<Uint8Array>) {
    size += part.length
    if (size > max) return undefined
    parts.push(part)
  }
  const out = new Uint8Array(size)
  let at = 0
  for (const p of parts) { out.set(p, at); at += p.length }
  return out
}
