import { join } from "node:path"
import { describe, expect, it } from "vitest"
import type { OciImageConfig } from "../src/oci/client.ts"
import { mapOciWorkingDir, mergeOciEnv, prepareOciRootfs, wrapCommandInOciRootfs } from "../src/oci-job.ts"

// Failures this file is written to catch:
// 1. Control tokens (CF_CI_CLAIM_TOKEN, CF_CI_LEASE_TOKEN) leaking into an OCI container's environment.
// 2. Step env failing to override image Env, or host cwd escaping /workspace inside the rootfs.
// 3. prepareOciRootfs silently succeeding on non-Linux instead of failing explicitly.

const BASE_CONFIG: OciImageConfig = {
  env: ["PATH=/usr/local/bin:/usr/bin:/bin", "NODE_ENV=production", "CF_CI_LEASE_TOKEN=leaked-from-image"],
  user: "0",
  workingDir: "/app",
  entrypoint: [],
  cmd: [],
}

describe("oci-job", () => {
  it("merges image env underneath step env and strips control tokens", () => {
    const merged = mergeOciEnv(BASE_CONFIG.env, {
      NODE_ENV: "test",
      CUSTOM: "value",
      CF_CI_CLAIM_TOKEN: "claim-secret",
      CF_CI_LEASE_TOKEN: "lease-secret",
    })

    expect(merged).toEqual({
      PATH: "/usr/local/bin:/usr/bin:/bin",
      NODE_ENV: "test",
      CUSTOM: "value",
    })
    expect(merged["CF_CI_CLAIM_TOKEN"]).toBeUndefined()
    expect(merged["CF_CI_LEASE_TOKEN"]).toBeUndefined()
  })

  it("maps workdir and subdirs to /workspace and falls back to image workingDir outside workdir", () => {
    const workdir = "/tmp/cf-ci-work"
    expect(mapOciWorkingDir(workdir, workdir, "/app")).toBe("/workspace")
    expect(mapOciWorkingDir(workdir, join(workdir, "packages", "runner"), "/app")).toBe("/workspace/packages/runner")
    expect(mapOciWorkingDir(workdir, "/etc", "/app")).toBe("/app")
    expect(mapOciWorkingDir(workdir, "/etc", "")).toBe("/workspace")
  })

  it("wraps commands with unshare --root and --wd without shell interpolation", () => {
    const workdir = "/tmp/cf-ci-work"
    const wrapped = wrapCommandInOciRootfs({
      rootfs: "/opt/cf-ci/oci/sha256:abc/rootfs",
      workdir,
      imageConfig: BASE_CONFIG,
      file: "sh",
      args: ["-c", "echo 'hello world'"],
      cwd: join(workdir, "apps", "web"),
      env: { CI: "true", CF_CI_LEASE_TOKEN: "secret" },
      unshareBin: "/usr/bin/unshare",
    })

    expect(wrapped.file).toBe("/usr/bin/unshare")
    expect(wrapped.args).toEqual([
      "--root=/opt/cf-ci/oci/sha256:abc/rootfs",
      "--wd=/workspace/apps/web",
      "--",
      "sh",
      "-c",
      "echo 'hello world'",
    ])
    expect(wrapped.cwd).toBe(workdir)
    expect(wrapped.env["CI"]).toBe("true")
    expect(wrapped.env["NODE_ENV"]).toBe("production")
    expect(wrapped.env["CF_CI_LEASE_TOKEN"]).toBeUndefined()
  })

  it.skipIf(process.platform === "linux")("prepareOciRootfs fails explicitly on non-Linux", async () => {
    await expect(prepareOciRootfs({ rootfs: "/tmp/rootfs", workdir: "/tmp/work" })).rejects.toThrow(/Linux namespaces/)
  })
})
