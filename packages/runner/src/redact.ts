/** Every redacted value appears as this in output. */
export const MASK = Buffer.from("***")

/**
 * Masks secret values in bytes. A secret is matched raw, base64, base64url and URL-encoded, so a
 * secret printed in any of those forms is masked. Matching is byte-exact, so the output offsets the
 * caller tracks stay raw byte offsets.
 */
export class Redactor {
  readonly #variants: Buffer[]
  /** Bytes at the end of a stream that may begin a secret, so they must wait for more input. */
  readonly holdback: number

  constructor(secrets: ReadonlyArray<string>) {
    const seen = new Set<string>()
    for (const secret of secrets) {
      for (const variant of variantsOf(secret)) if (variant.length > 0) seen.add(variant)
    }
    this.#variants = [...seen].map((text) => Buffer.from(text)).sort((a, b) => b.length - a.length)
    const longest = this.#variants[0]?.length ?? 1
    this.holdback = Math.max(0, longest - 1)
  }

  /**
   * Redacts `buffer` up to a cut point at or before `requestedCut`. Returns the redacted bytes and the
   * raw cut. Nothing past the cut is consumed, and a secret that straddles the cut is held back whole.
   */
  apply(buffer: Buffer, requestedCut: number): { readonly cut: number; readonly out: Buffer } {
    let cut = Math.min(requestedCut, buffer.length)
    const variants = this.#variants
    if (variants.length === 0) return { cut, out: buffer.subarray(0, cut) }
    const next = variants.map((variant) => buffer.indexOf(variant, 0))
    const parts: Buffer[] = []
    let position = 0
    for (;;) {
      let best = -1
      let which = -1
      for (let j = 0; j < variants.length; j++) {
        const at = next[j] ?? -1
        if (at !== -1 && (best === -1 || at < best)) {
          best = at
          which = j
        }
      }
      const variant = which === -1 ? undefined : variants[which]
      if (variant === undefined || best >= cut) break
      if (best + variant.length > cut) {
        cut = best
        break
      }
      parts.push(buffer.subarray(position, best), MASK)
      position = best + variant.length
      for (let j = 0; j < variants.length; j++) {
        if ((next[j] ?? -1) !== -1 && (next[j] ?? 0) < position) {
          const other = variants[j]
          next[j] = other === undefined ? -1 : buffer.indexOf(other, position)
        }
      }
    }
    // Never split a UTF-8 character: step back to its lead byte.
    while (cut > position && cut < buffer.length && (buffer[cut] ?? 0) >= 0x80 && (buffer[cut] ?? 0) < 0xc0) cut -= 1
    parts.push(buffer.subarray(position, cut))
    return { cut, out: Buffer.concat(parts) }
  }

  /** Redacts a complete string (summaries, messages). */
  text(value: string): string {
    return this.apply(Buffer.from(value), Buffer.byteLength(value)).out.toString("utf8")
  }
}

function variantsOf(secret: string): string[] {
  const variants = [secret, Buffer.from(secret).toString("base64"), Buffer.from(secret).toString("base64url")]
  try {
    variants.push(encodeURIComponent(secret))
  } catch {
    // A lone surrogate cannot be URL-encoded, so it cannot appear in a URL either.
  }
  return variants
}
