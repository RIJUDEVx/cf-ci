/**
 * AddressSanitizer / sanitizer detection and `LD_PRELOAD` adjustment.
 *
 * `fastdisk.ts` preloads `libeatmydata.so` to make `fsync` free; that breaks ASan binaries, which need their runtime
 * first in the initial library list (`ASan runtime does not come first in initial library list`). These helpers spot a
 * sanitizer build/run and remove `libeatmydata` from `LD_PRELOAD` without disturbing other preloaded libraries.
 */

/** Env vars whose presence (non-empty) signals a sanitizer is active. */
const SANITIZER_ENV_KEYS = ["ASAN_OPTIONS", "LSAN_OPTIONS", "TSAN_OPTIONS", "MSAN_OPTIONS", "UBSAN_OPTIONS"] as const

/** `LD_PRELOAD` tokens naming a sanitizer runtime. */
const SANITIZER_PRELOAD_MARKERS = ["libasan", "libtsan", "liblsan", "libmsan", "libubsan"] as const

/** Env assignments inside a command/script that signal a sanitizer. */
const MENTION_ENV_KEYS = ["ASAN_OPTIONS", "LSAN_OPTIONS", "TSAN_OPTIONS", "MSAN_OPTIONS"] as const

const FSANITIZE_PATTERN = /-fsanitize=(address|thread|memory|leak|undefined)/

const ASAN_PRELOAD_FAILURE = "ASan runtime does not come first in initial library list"
const TSAN_PREFIX = "ThreadSanitizer: "

const EATMYDATA_PREFIX = "libeatmydata.so"

/** True if any sanitizer option env is set (non-empty) or `LD_PRELOAD` references a sanitizer runtime library. */
export function usesSanitizerEnv(env: Readonly<Record<string, string | undefined>>): boolean {
  for (const key of SANITIZER_ENV_KEYS) {
    const value = env[key]
    if (value !== undefined && value.length > 0) return true
  }
  const ldPreload = env["LD_PRELOAD"]
  if (ldPreload !== undefined) {
    for (const token of splitPreload(ldPreload)) {
      if (SANITIZER_PRELOAD_MARKERS.some((marker) => token.includes(marker))) return true
    }
  }
  return false
}

/** True if a command or script mentions a sanitizer flag or sanitizer env assignment. */
export function mentionsSanitizer(commandOrScript: string): boolean {
  if (FSANITIZE_PATTERN.test(commandOrScript)) return true
  for (const key of MENTION_ENV_KEYS) {
    if (new RegExp(`\\b${key}=`).test(commandOrScript)) return true
  }
  return false
}

/** True if output shows the sanitizer runtime could not be preloaded (e.g. `libeatmydata` ordering breaks it). */
export function hasAsanFailureOutput(text: string): boolean {
  return text.includes(ASAN_PRELOAD_FAILURE) || text.includes(TSAN_PREFIX)
}

/**
 * Removes `noFsyncLib` (exact token) and any `libeatmydata.so*` token from a space- or colon-separated `LD_PRELOAD`,
 * preserving other preloaded libraries and the original separator style. Returns `undefined` if nothing remains.
 */
export function withoutEatmydata(ldPreload: string | undefined, noFsyncLib: string | undefined): string | undefined {
  if (ldPreload === undefined) return undefined
  const trimmed = ldPreload.trim()
  if (trimmed === "") return undefined

  const tokens = splitPreload(trimmed).filter((token) => token !== "" && !isEatmydata(token, noFsyncLib))
  if (tokens.length === 0) return undefined

  // Colon-only input stays colon-separated; anything else uses spaces (LD_PRELOAD accepts both).
  const separator = trimmed.includes(":") && !/\s/.test(trimmed) ? ":" : " "
  return tokens.join(separator)
}

function isEatmydata(token: string, noFsyncLib: string | undefined): boolean {
  if (noFsyncLib !== undefined && noFsyncLib !== "" && token === noFsyncLib) return true
  const slash = token.lastIndexOf("/")
  const base = slash === -1 ? token : token.slice(slash + 1)
  return base.startsWith(EATMYDATA_PREFIX)
}

/** `LD_PRELOAD` is space- and/or colon-separated. */
function splitPreload(text: string): Array<string> {
  return text.split(/[\s:]+/).filter((token) => token !== "")
}
