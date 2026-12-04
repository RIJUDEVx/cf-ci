import { expect, it } from "vitest"
import { hasAsanFailureOutput, mentionsSanitizer, usesSanitizerEnv, withoutEatmydata } from "../src/asan.ts"

// Failures this file is written to catch, in order of harm:
// 1. An ASan/TSan/LSan/MSan/UBSan binary is run with `libeatmydata` preloaded and crashes with
//    `ASan runtime does not come first in initial library list`; sanitizer detection misses it.
// 2. Removing `libeatmydata` from `LD_PRELOAD` drops other preloaded libraries or corrupts space/colon separation.
// 3. Sanitizer markers in a script or env are not recognized, so `LD_PRELOAD` adjustment is applied where it breaks the build.

const SANITIZER_ENV_KEYS = ["ASAN_OPTIONS", "LSAN_OPTIONS", "TSAN_OPTIONS", "MSAN_OPTIONS", "UBSAN_OPTIONS"] as const

it("usesSanitizerEnv is true when any sanitizer option env is set and non-empty", () => {
  for (const key of SANITIZER_ENV_KEYS) {
    expect(usesSanitizerEnv({ [key]: "detect_leaks=1" }), key).toBe(true)
    expect(usesSanitizerEnv({ [key]: "" }), `${key} empty`).toBe(false)
    expect(usesSanitizerEnv({ [key]: undefined }), `${key} undefined`).toBe(false)
  }
  expect(usesSanitizerEnv({})).toBe(false)
})

it("usesSanitizerEnv is true when LD_PRELOAD references a sanitizer runtime", () => {
  for (const marker of ["libasan", "libtsan", "liblsan", "libmsan", "libubsan"]) {
    expect(usesSanitizerEnv({ LD_PRELOAD: `/usr/lib/${marker}.so.8` }), marker).toBe(true)
    expect(usesSanitizerEnv({ LD_PRELOAD: `${marker}.so` }), marker).toBe(true)
    // space- and colon-separated lists, mixed with unrelated libraries
    expect(usesSanitizerEnv({ LD_PRELOAD: `/x/libeatmydata.so.0 /usr/lib/${marker}.so` }), `${marker} space`).toBe(true)
    expect(usesSanitizerEnv({ LD_PRELOAD: `/x/libeatmydata.so.0:/usr/lib/${marker}.so` }), `${marker} colon`).toBe(true)
  }
  expect(usesSanitizerEnv({ LD_PRELOAD: "/x/libeatmydata.so.0" })).toBe(false)
  expect(usesSanitizerEnv({ LD_PRELOAD: "" })).toBe(false)
})

it("mentionsSanitizer detects -fsanitize= flags", () => {
  for (const kind of ["address", "thread", "memory", "leak", "undefined"]) {
    expect(mentionsSanitizer(`clang -fsanitize=${kind} main.c`), kind).toBe(true)
  }
  expect(mentionsSanitizer("gcc -fsanitize=address,undefined main.c")).toBe(true)
  expect(mentionsSanitizer("gcc main.c")).toBe(false)
})

it("mentionsSanitizer detects sanitizer env assignments with a word boundary", () => {
  expect(mentionsSanitizer("ASAN_OPTIONS=detect_leaks=1 ./a.out")).toBe(true)
  expect(mentionsSanitizer("LSAN_OPTIONS=x=1 ./a.out")).toBe(true)
  expect(mentionsSanitizer("TSAN_OPTIONS=x=1 ./a.out")).toBe(true)
  expect(mentionsSanitizer("MSAN_OPTIONS=x=1 ./a.out")).toBe(true)
  expect(mentionsSanitizer("FOO_ASAN_OPTIONS=x=1 ./a.out")).toBe(false)
  expect(mentionsSanitizer("ASAN_OPTIONS ./a.out")).toBe(false)
  // mentionsSanitizer does not list UBSAN_OPTIONS
  expect(mentionsSanitizer("UBSAN_OPTIONS=x=1 ./a.out")).toBe(false)
})

it("hasAsanFailureOutput detects ASan preload-order and ThreadSanitizer preload failures", () => {
  expect(hasAsanFailureOutput("==123==ASan runtime does not come first in initial library list; you should either link runtime to your application or manually preload it with LD_PRELOAD.")).toBe(true)
  expect(hasAsanFailureOutput("ASan runtime does not come first in initial library list")).toBe(true)
  expect(hasAsanFailureOutput("FATAL: ThreadSanitizer: preload failed")).toBe(true)
  expect(hasAsanFailureOutput("ThreadSanitizer: ")).toBe(true)
  expect(hasAsanFailureOutput("everything is fine\nno sanitizer here")).toBe(false)
})

it("withoutEatmydata removes noFsyncLib and libeatmydata.so* while preserving other libraries across spaces/colons", () => {
  const lib = "/usr/lib/x86_64-linux-gnu/libeatmydata.so.0"

  // space-separated
  expect(withoutEatmydata(`${lib} /x/libfoo.so`, lib)).toBe("/x/libfoo.so")
  expect(withoutEatmydata(`/x/libfoo.so ${lib}`, lib)).toBe("/x/libfoo.so")
  expect(withoutEatmydata(`/x/libfoo.so ${lib} /x/libbar.so`, lib)).toBe("/x/libfoo.so /x/libbar.so")

  // colon-separated
  expect(withoutEatmydata(`${lib}:/x/libfoo.so`, lib)).toBe("/x/libfoo.so")
  expect(withoutEatmydata(`/x/libfoo.so:${lib}`, lib)).toBe("/x/libfoo.so")
  expect(withoutEatmydata(`/x/libfoo.so:${lib}:/x/libbar.so`, lib)).toBe("/x/libfoo.so:/x/libbar.so")

  // removes any libeatmydata.so* token even when noFsyncLib is not passed
  expect(withoutEatmydata("libeatmydata.so /x/libfoo.so", undefined)).toBe("/x/libfoo.so")
  expect(withoutEatmydata("libeatmydata.so.0:/x/libfoo.so", undefined)).toBe("/x/libfoo.so")
  expect(withoutEatmydata("/opt/libeatmydata.so.12 /x/libfoo.so", undefined)).toBe("/x/libfoo.so")
  expect(withoutEatmydata("libeatmydata.so.0", undefined)).toBeUndefined()

  // preserves other preloaded libraries untouched when nothing matches
  expect(withoutEatmydata("/x/libfoo.so /x/libbar.so", lib)).toBe("/x/libfoo.so /x/libbar.so")
  expect(withoutEatmydata("/x/libfoo.so:/x/libbar.so", lib)).toBe("/x/libfoo.so:/x/libbar.so")

  // empty result -> undefined
  expect(withoutEatmydata(undefined, lib)).toBeUndefined()
  expect(withoutEatmydata("", lib)).toBeUndefined()
  expect(withoutEatmydata("   ", lib)).toBeUndefined()
  expect(withoutEatmydata(lib, lib)).toBeUndefined()
})

it("withoutEatmydata only removes a libeatmydata.so* token, not unrelated libraries that merely contain the name", () => {
  // a token whose basename starts with libeatmydata.so* is removed; one that merely embeds it is preserved
  expect(withoutEatmydata("/x/libfoo-libeatmydata.so.0 /x/libbar.so", undefined)).toBe("/x/libfoo-libeatmydata.so.0 /x/libbar.so")
  expect(withoutEatmydata("/x/libfoo.so libeatmydata.so.0 /x/libbar.so", undefined)).toBe("/x/libfoo.so /x/libbar.so")
})
