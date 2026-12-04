/**
 * Failure-first tests for toolchain digest stability and keepDocs behavior:
 * - toggling keepDocs: false vs unset must not change the toolchain digest (no needless snapshot rebuilds);
 * - keepDocs: true or TOOLCHAIN_KEEP_DOCS="1"/"true" must change the digest and omit the dpkg path-exclude config;
 * - apt lists and .deb archives must be cleaned to keep snapshot size small.
 */
import { describe, expect, it } from "vitest"
import { setConfig, toolchainKeepDocs } from "../src/config.ts"
import { toolchainDigest, toolchainScript } from "../src/toolchain.ts"

const baseConfig = {
  repositories: ["a/b"],
  protectedBranches: ["main"],
  policy: { grant: (() => {}) as never, definition: (() => "head") as never },
  locationHint: "enam" as const,
  maxMachines: 10,
  earlyStart: true,
}

describe("toolchain keepDocs", () => {
  it("keeps toolchainDigest identical when keepDocs is unset or false, and changes it when true", async () => {
    setConfig({ ...baseConfig, toolchain: { apt: ["ripgrep"], run: "echo ok" } })
    const unsetDigest = await toolchainDigest()
    const envFalseDigest = await toolchainDigest({ TOOLCHAIN_KEEP_DOCS: "false" })

    setConfig({ ...baseConfig, toolchain: { apt: ["ripgrep"], run: "echo ok", keepDocs: false } })
    const falseDigest = await toolchainDigest()

    expect(falseDigest).toBe(unsetDigest)
    expect(envFalseDigest).toBe(unsetDigest)

    setConfig({ ...baseConfig, toolchain: { apt: ["ripgrep"], run: "echo ok", keepDocs: true } })
    const trueDigest = await toolchainDigest()
    expect(trueDigest).not.toBe(unsetDigest)

    setConfig({ ...baseConfig, toolchain: { apt: ["ripgrep"], run: "echo ok" } })
    expect(await toolchainDigest({ TOOLCHAIN_KEEP_DOCS: "1" })).toBe(trueDigest)
    expect(await toolchainDigest({ TOOLCHAIN_KEEP_DOCS: "true" })).toBe(trueDigest)
  })

  it("skips dpkg path-exclude when keepDocs is true and cleans apt lists safely", () => {
    setConfig({ ...baseConfig, toolchain: { apt: [], run: "" } })
    const defaultScript = toolchainScript("https://ci.example.com")
    expect(defaultScript).toContain("01-cf-ci-nodoc")
    expect(defaultScript).toContain("path-exclude=/usr/share/man/*")
    expect(defaultScript).toContain("rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*.deb")

    const envKeepScript = toolchainScript("https://ci.example.com", { TOOLCHAIN_KEEP_DOCS: "true" })
    expect(envKeepScript).not.toContain("01-cf-ci-nodoc")
    expect(envKeepScript).not.toContain("path-exclude=/usr/share/man/*")
    expect(envKeepScript).toContain("rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*.deb")

    setConfig({ ...baseConfig, toolchain: { apt: [], run: "", keepDocs: true } })
    const configKeepScript = toolchainScript("https://ci.example.com")
    expect(configKeepScript).not.toContain("01-cf-ci-nodoc")
  })

  it("parses toolchainKeepDocs from config and env", () => {
    expect(toolchainKeepDocs(undefined, { keepDocs: undefined })).toBe(false)
    expect(toolchainKeepDocs({ TOOLCHAIN_KEEP_DOCS: "" }, { keepDocs: false })).toBe(false)
    expect(toolchainKeepDocs({ TOOLCHAIN_KEEP_DOCS: "true" }, { keepDocs: false })).toBe(true)
    expect(toolchainKeepDocs({ TOOLCHAIN_KEEP_DOCS: "1" }, {})).toBe(true)
    expect(toolchainKeepDocs(undefined, { keepDocs: true })).toBe(true)
  })
})
