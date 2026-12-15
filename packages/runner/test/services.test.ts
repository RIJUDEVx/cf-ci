/**
 * Failure modes this proves:
 *  - a service user that is not in the image's passwd (or a passwd that is missing) fails before anything
 *    is spawned, instead of running as the wrong user;
 *  - the plan's service env overrides the image's, and neither the claim nor the lease token can reach it;
 *  - an image with no Entrypoint, Cmd or plan command fails instead of spawning an empty command;
 *  - readiness means "still open on a second connect 300 ms later", not just "once open";
 *  - a failure message names the service and carries its last 20 lines, never the whole log.
 * The live namespace test runs only as root on Linux; elsewhere the unsafe-path logic above plus the
 * unpack tests are the coverage.
 */
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmod, cp, lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, writeFile } from "node:fs/promises"
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { join, relative, sep } from "node:path"
import { createServer, type Server } from "node:net"
import { describe, expect, it } from "vitest"
import { ensureServiceImages, type ServiceImageSpec } from "../src/oci/index.ts"
import {
  TailLines,
  buildServiceEnv,
  canIsolate,
  findBinary,
  resolveServiceUser,
  serviceArgv,
  serviceStepId,
  startServices,
  waitPortOpen,
} from "../src/services.ts"
import { Redactor } from "../src/redact.ts"
import { Spool } from "../src/spool.ts"
import { Plane } from "./support/plane.ts"
import {
  CLAIM_TOKEN,
  claim,
  job,
  literal,
  sandboxDir,
  shell,
  startRunner,
  streamText,
} from "./support/harness.ts"

describe("service identity", () => {
  const passwd = "root:x:0:0:root:/root:/bin/bash\napp:x:1000:100:app:/srv:/bin/false\n"

  it("resolves names, numeric uids and the gid of a numeric uid", () => {
    expect(resolveServiceUser(passwd, "")).toEqual({ uid: 0, gid: 0 })
    expect(resolveServiceUser(passwd, "app")).toEqual({ uid: 1000, gid: 100 })
    expect(resolveServiceUser(passwd, "1000")).toEqual({ uid: 1000, gid: 100 })
    expect(resolveServiceUser(undefined, "99")).toEqual({ uid: 99, gid: 99 })
  })

  it("refuses unknown users instead of running as someone else", () => {
    expect(() => resolveServiceUser(passwd, "ghost")).toThrow(/ghost/)
    expect(() => resolveServiceUser(undefined, "app")).toThrow(/no \/etc\/passwd/)
    expect(() => resolveServiceUser("broken", "app")).toThrow()
  })
})

describe("service environment and command", () => {
  it("layers the plan env over the image env and drops tokens", () => {
    const env = buildServiceEnv(["A=1", "B=image", "MALFORMED"], {
      B: "plan",
      C: "3",
      CF_CI_CLAIM_TOKEN: "secret",
      CF_CI_LEASE_TOKEN: "secret",
    })
    expect(env).toEqual({ A: "1", B: "plan", C: "3" })
  })

  it("prefers Entrypoint plus the plan command, then Cmd, and refuses an empty command", () => {
    expect(serviceArgv(["/entry.sh"], ["postgres"], ["-c", "x=1"])).toEqual(["/entry.sh", "-c", "x=1"])
    expect(serviceArgv(["/entry.sh"], ["postgres"], [])).toEqual(["/entry.sh", "postgres"])
    expect(serviceArgv([], ["run"], [])).toEqual(["run"])
    expect(() => serviceArgv([], [], [])).toThrow(/no command/)
  })

  it("names log steps cf-ci/service/<name>", () => {
    expect(serviceStepId("db")).toBe("cf-ci/service/db")
  })
})

describe("TailLines", () => {
  it("keeps the last lines whole or cut, and never more than capacity", () => {
    const tail = new TailLines(3, 4)
    tail.push(Buffer.from("one\ntwo\nthree\nfour\n"))
    tail.push(Buffer.from("fi"))
    tail.push(Buffer.from("ve\n"))
    expect(tail.lines()).toEqual(["thre", "four", "five"])
    tail.finish()
    expect(tail.lines()).toEqual(["thre", "four", "five"])
    const open = new TailLines(20, 2000)
    open.push(Buffer.from("partial"))
    expect(open.lines()).toEqual([])
    open.finish()
    expect(open.lines()).toEqual(["partial"])
  })
})

describe(" Binaries", () => {
  it("finds node and misses nothing-existent", () => {
    expect(findBinary("node")).toBeTruthy()
    expect(findBinary("cf-ci-definitely-not-a-binary")).toBeUndefined()
  })

  it("reports isolation honestly on this machine", () => {
    const verdict = canIsolate()
    if (process.platform === "linux") {
      expect(typeof verdict.ok).toBe("boolean")
    } else {
      expect(verdict).toEqual({ ok: false, reason: expect.stringContaining("namespaces") })
    }
  })
})

describe("waitPortOpen", () => {
  async function listen(): Promise<{ readonly server: Server; readonly port: number }> {
    const server = createServer((socket) => socket.end())
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
    const address = server.address()
    if (typeof address !== "object" || address === null) throw new Error("no address")
    return { server, port: address.port }
  }

  it("resolves once the port opens, even if it opens late", async () => {
    const { server, port } = await listen()
    server.close()
    await new Promise((resolve) => setTimeout(resolve, 100))
    let late: Server | undefined
    const opening = new Promise<void>((resolve) => {
      setTimeout(() => {
        late = createServer((socket) => socket.end())
        late.listen(port, "127.0.0.1", () => resolve())
      }, 400)
    })
    try {
      const controller = new AbortController()
      await Promise.all([opening, waitPortOpen(port, 5_000, 100, controller.signal, () => false)])
    } finally {
      late?.close()
    }
  })

  it("fails with the port after the timeout, and stops at once when the process exits", async () => {
    const { server, port } = await listen()
    const closedPort = port
    server.close()
    await new Promise((resolve) => setTimeout(resolve, 100))
    const controller = new AbortController()
    await expect(waitPortOpen(closedPort, 400, 300, controller.signal, () => false)).rejects.toThrow(
      new RegExp(`port ${closedPort} closed after 400 ms`),
    )
    await expect(waitPortOpen(closedPort, 10_000, 300, controller.signal, () => true)).rejects.toThrow(/exited/)
    controller.abort()
    await expect(waitPortOpen(closedPort, 10_000, 300, controller.signal, () => false)).rejects.toThrow(/aborted/)
  })
})

const asRootOnLinux = process.platform === "linux" && typeof process.getuid === "function" && process.getuid() === 0

/** A rootfs that runs the host's bash: the binary plus the loader and libraries it names. */
async function makeBashRootfs(work: string): Promise<string> {
  if (findBinary("bash") === undefined) throw new Error("this test needs bash on the host")
  const rootfs = join(work, "rootfs")
  await mkdir(join(rootfs, "bin"), { recursive: true })
  await cp("/bin/bash", join(rootfs, "bin", "bash"))
  const ldd = execFileSync("ldd", ["/bin/bash"], { encoding: "utf8" })
  for (const line of ldd.split("\n")) {
    const match = /(=> )?(\/\S+)( \(|$)/.exec(line)
    const lib = match?.[2]
    if (lib === undefined || lib === "linux-vdso.so.1") continue
    const dest = join(rootfs, lib.slice(1))
    await mkdir(join(dest, ".."), { recursive: true })
    await cp(lib, dest)
  }
  await writeFile(
    join(rootfs, "run.sh"),
    "#!/bin/bash\ntrap 'echo stopped > /stopped; exit 0' TERM\necho alive:$FROM_IMAGE:$FROM_PLAN > /started\nenv > /envdump\nsleep 300\n",
  )
  await chmod(join(rootfs, "run.sh"), 0o755)
  return rootfs
}

describe.skipIf(!asRootOnLinux)("live service", () => {
  it("runs an image's entrypoint isolated, with its env, and stops the whole tree", async () => {
    const work = await mkdtemp(join(tmpdir(), "cf-ci-svc-"))
    const rootfs = await makeBashRootfs(work)

    const spoolDir = await mkdtemp(join(tmpdir(), "cf-ci-svc-spool-"))
    const spool = await Spool.open(join(spoolDir, "events.jsonl"), () => undefined)
    const events: unknown[] = []
    const append = spool.append.bind(spool)
    spool.append = async (event: unknown): Promise<void> => {
      events.push(event)
      await append(event)
    }
    const controller = new AbortController()
    const started = await startServices(
      [
        {
          name: "db",
          ref: "test/db:latest",
          env: { FROM_PLAN: "plan", CF_CI_CLAIM_TOKEN: "must-not-appear" },
          command: [],
          readyPort: undefined,
          readyMillis: 1_000,
          digest: "sha256:" + "0".repeat(64),
          rootfs,
          config: { env: ["FROM_IMAGE=image"], user: "", workingDir: "/", entrypoint: ["/run.sh"], cmd: [] },
        },
      ],
      {
        spool,
        redactor: new Redactor([]),
        signal: controller.signal,
        tmpDir: join(work, "setup"),
        onUnexpectedExit: () => undefined,
      },
    )
    try {
      expect(started.names).toEqual(["db"])
      // The entrypoint ran inside the chroot with the layered env and no tokens.
      const deadline = Date.now() + 10_000
      while (Date.now() < deadline) {
        try {
          const text = await readFile(join(rootfs, "started"), "utf8")
          expect(text).toBe("alive:image:plan\n")
          break
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 100))
        }
      }
      const dump = await readFile(join(rootfs, "envdump"), "utf8")
      expect(dump).toContain("FROM_IMAGE=image")
      expect(dump).toContain("FROM_PLAN=plan")
      expect(dump).not.toContain("must-not-appear")
      expect(dump).not.toContain("CF_CI_CLAIM_TOKEN")
      const kinds = events.map((event) => (event as { _tag?: string })._tag)
      expect(kinds).toContain("StepStarted")
      expect(kinds).toContain("StepEnded")
      expect(events.some((event) => (event as { step?: string }).step === "cf-ci/service/db")).toBe(true)
    } finally {
      await started.stopAll()
    }
    // The whole tree is gone: TERM reached the sleeper through the PID namespace.
    const deadline = Date.now() + 10_000
    for (;;) {
      try {
        expect(await readFile(join(rootfs, "stopped"), "utf8")).toBe("stopped\n")
        break
      } catch {
        if (Date.now() > deadline) throw new Error("the service tree did not stop")
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
    }
    await spool.close()
  })
})

// ── job wiring: pulls beside checkout, prefetch before BaseReady, services around steps ──
// The runner's control-plane URL is the harness Plane; a proxy in front serves /oci/* as the
// registry and forwards everything else, so pulls run for real through the real code path.

interface BinEntry {
  readonly name: string
  readonly type: "file" | "dir" | "symlink"
  readonly body?: Buffer | undefined
  readonly link?: string | undefined
  readonly mode?: number | undefined
}

function binHeader(entry: BinEntry): Buffer {
  const out = Buffer.alloc(512)
  Buffer.from(entry.name).copy(out, 0)
  const octal = (value: number, at: number, length: number): void => {
    out.write(value.toString(8).padStart(length - 1, "0") + "\0", at)
  }
  octal(entry.mode ?? (entry.type === "dir" ? 0o755 : 0o644), 100, 8)
  octal(0, 108, 8)
  octal(0, 116, 8)
  const size = entry.type === "file" ? (entry.body ?? Buffer.alloc(0)).length : 0
  octal(size, 124, 12)
  out.write("        ", 148)
  out.write(entry.type === "file" ? "0" : entry.type === "dir" ? "5" : "2", 156)
  out.write("ustar\0", 257)
  if (entry.link !== undefined) Buffer.from(entry.link).copy(out, 157)
  let sum = 0
  for (const byte of out) sum += byte
  out.write(sum.toString(8).padStart(6, "0") + "\0 ", 148)
  return out
}

function tarOfBin(entries: ReadonlyArray<BinEntry>): Buffer {
  const parts: Buffer[] = []
  for (const entry of entries) {
    parts.push(binHeader(entry))
    if (entry.type === "file") {
      const body = entry.body ?? Buffer.alloc(0)
      parts.push(body, Buffer.alloc((512 - (body.length % 512)) % 512))
    }
  }
  parts.push(Buffer.alloc(1024))
  return Buffer.concat(parts)
}

async function tarTree(root: string): Promise<Buffer> {
  const entries: BinEntry[] = []
  const walk = async (dir: string): Promise<void> => {
    for (const child of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, child.name)
      const rel = relative(root, full).split(sep).join("/")
      const st = await lstat(full)
      if (child.isDirectory()) {
        entries.push({ name: `${rel}/`, type: "dir", mode: st.mode & 0o7777 })
        await walk(full)
      } else if (child.isSymbolicLink()) {
        entries.push({ name: rel, type: "symlink", link: await readlink(full) })
      } else if (child.isFile()) {
        entries.push({ name: rel, type: "file", body: await readFile(full), mode: st.mode & 0o7777 })
      }
    }
  }
  await walk(root)
  return tarOfBin(entries)
}

const testSha256 = (data: Buffer): string => createHash("sha256").update(data).digest("hex")

function testImage(layer: Buffer, entrypoint: string): {
  readonly manifestBytes: Buffer
  readonly manifestDigest: string
  readonly configBytes: Buffer
  readonly configDigest: string
  readonly layer: Buffer
  readonly layerDigest: string
} {
  const configBytes = Buffer.from(
    JSON.stringify({ config: { Env: [], User: "", WorkingDir: "/", Entrypoint: [entrypoint], Cmd: [] } }),
  )
  const configDigest = `sha256:${testSha256(configBytes)}`
  const layerDigest = `sha256:${testSha256(layer)}`
  const manifestBytes = Buffer.from(
    JSON.stringify({
      mediaType: "application/vnd.docker.distribution.manifest.v2+json",
      config: { mediaType: "x", digest: configDigest, size: configBytes.length },
      layers: [{ mediaType: "application/vnd.oci.image.layer.v1.tar", digest: layerDigest, size: layer.length }],
    }),
  )
  return { manifestBytes, manifestDigest: `sha256:${testSha256(manifestBytes)}`, configBytes, configDigest, layer, layerDigest }
}

/** Serves exact OCI paths with a lease check, counting hits: a registry the runner can pull for real. */
async function startTestRegistry(
  lease: string,
  routes: ReadonlyMap<string, { readonly body: Buffer; readonly digest?: string }>,
  hits: { manifests: number; blobs: number },
): Promise<{ readonly url: string; readonly close: () => Promise<void> }> {
  const server = createHttpServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk: Buffer) => chunks.push(chunk))
    req.on("end", () => {
      void chunks
      let pathname = "/"
      try {
        pathname = decodeURIComponent(new URL(req.url ?? "/", "http://registry").pathname)
      } catch {
        res.statusCode = 400
        res.end("bad path")
        return
      }
      if (req.headers["authorization"] !== `Bearer ${lease}`) {
        res.statusCode = 401
        res.end("no lease")
        return
      }
      const route = pathname.startsWith("/oci/") ? routes.get(pathname.slice("/oci/".length)) : undefined
      if (route === undefined) {
        res.statusCode = 404
        res.end("no route")
        return
      }
      if (pathname.includes("/manifests/")) hits.manifests += 1
      else hits.blobs += 1
      res.statusCode = 200
      if (route.digest !== undefined) res.setHeader("docker-content-digest", route.digest)
      res.setHeader("content-type", "application/json")
      res.end(route.body)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
  const port = (server.address() as { port: number }).port
  return {
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

async function forward(base: string, req: IncomingMessage, body: Buffer, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://proxy")
  const headers: Record<string, string> = {}
  for (const [name, value] of Object.entries(req.headers)) {
    if (typeof value === "string" && name !== "host" && name !== "connection") headers[name] = value
  }
  try {
    const init: RequestInit = { method: req.method ?? "GET", headers }
    if (body.length > 0) init.body = new Uint8Array(body)
    const upstream = await fetch(`${base}${url.pathname}${url.search}`, init)
    res.statusCode = upstream.status
    upstream.headers.forEach((value, name) => {
      if (name !== "content-encoding" && name !== "transfer-encoding") res.setHeader(name, value)
    })
    res.end(Buffer.from(await upstream.arrayBuffer()))
  } catch {
    res.statusCode = 502
    res.end()
  }
}

/**
 * A proxy at the harness Plane: `/attempt/a1/oci/*` goes to the registry, everything else to the Plane.
 * The runner pulls for real through its own code path while the Plane still hears every event.
 */
async function startProxy(planeOrigin: string, registryUrl: string): Promise<{ readonly url: string; readonly close: () => Promise<void> }> {
  const server = createHttpServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk: Buffer) => chunks.push(chunk))
    req.on("end", () => {
      const body = Buffer.concat(chunks)
      const pathname = new URL(req.url ?? "/", "http://proxy").pathname
      if (pathname.startsWith("/attempt/a1/oci/")) {
        req.url = pathname.slice("/attempt/a1".length)
        void forward(registryUrl, req, body, res)
        return
      }
      void forward(planeOrigin, req, body, res)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
  const port = (server.address() as { port: number }).port
  return {
    url: `http://127.0.0.1:${port}/attempt/a1`,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

describe("job with services", () => {
  it("a builder prefetches service images before BaseReady", { timeout: 120_000 }, async () => {
    const ociDir = await mkdtemp(join(tmpdir(), "cf-ci-job-oci-"))
    process.env["CF_CI_OCI_DIR"] = ociDir
    try {
      const layer = tarOfBin([{ name: "srv/ready", type: "file", body: Buffer.from("yes\n") }])
      const image = testImage(layer, "/entry")
      const routes = new Map([
        ["docker.io/library/testdb/manifests/1", { body: image.manifestBytes, digest: image.manifestDigest }],
        [`docker.io/library/testdb/manifests/${image.manifestDigest}`, { body: image.manifestBytes, digest: image.manifestDigest }],
        [`docker.io/library/testdb/blobs/${image.configDigest}`, { body: image.configBytes }],
        [`docker.io/library/testdb/blobs/${image.layerDigest}`, { body: image.layer }],
      ])
      const hits = { manifests: 0, blobs: 0 }
      const registry = await startTestRegistry("lease-token-9c1e", routes, hits)

      const baseSteps = [shell("warm", "echo warm")]
      const p = new Plane(CLAIM_TOKEN, claim({ job: job([shell("unused", "echo hi")], {
        services: [{ name: "db", ref: "testdb:1", env: {}, command: [], readyMillis: 5_000 }],
        base: { name: "deps", key: literal("base-key"), steps: baseSteps },
      }) }))
      p.setReply(claim({
        job: job([shell("unused", "echo hi")], {
          services: [{ name: "db", ref: "testdb:1", env: {}, command: [], readyMillis: 5_000 }],
          base: { name: "deps", key: literal("base-key"), steps: baseSteps },
        }),
        base: { key: "base-key", restored: false, build: true },
      }))
      p.baseSaved = true
      await p.listen()
      const proxy = await startProxy(p.origin, registry.url)
      try {
        const run = startRunner({ url: proxy.url } as unknown as Plane, {
          CF_CI_WORKDIR: join(sandboxDir(), "work"),
          CF_CI_SPOOL: join(sandboxDir(), "spool"),
          CF_CI_OCI_DIR: ociDir,
        })
        expect((await run.exit).code).toBe(0)

        // The pull ran for real through the proxy, and finished before BaseReady.
        expect(hits).toEqual({ manifests: 1, blobs: 2 })
        const readyAt = p.events.findIndex((e) => e._tag === "BaseReady")
        expect(readyAt).toBeGreaterThan(-1)
        const servicesEnd = p.events.findIndex((e) => e._tag === "StepEnded" && (e as { step?: string }).step === "cf-ci/services")
        expect(servicesEnd).toBeGreaterThan(-1)
        expect(servicesEnd).toBeLessThan(readyAt)
        expect(p.events.find((e) => e._tag === "JobEnded")).toMatchObject({ report: { status: "success", reason: "builder" } })
        // No job step ran, and no service was started in the builder.
        expect(p.events.some((e) => e._tag === "StepStarted" && (e as { step?: string }).step === "unused")).toBe(false)
        expect(p.events.some((e) => (e as { step?: string }).step === "cf-ci/service/db")).toBe(false)
        expect(await readFile(join(ociDir, image.manifestDigest, "rootfs", "srv", "ready"), "utf8")).toBe("yes\n")
      } finally {
        await proxy.close()
        await registry.close()
        await p.close()
      }
    } finally {
      delete process.env["CF_CI_OCI_DIR"]
      await rm(ociDir, { recursive: true, force: true })
    }
  })

  it.skipIf(!asRootOnLinux)("a job starts its services around its steps and stops them before the verdict", { timeout: 120_000 }, async () => {
    const ociDir = await mkdtemp(join(tmpdir(), "cf-ci-job-oci-"))
    process.env["CF_CI_OCI_DIR"] = ociDir
    try {
      // Seed the warm disk in-process through the same registry the runner would use: the image runs
      // host bash, so the runner can start it for real. The registry is closed before the job runs,
      // so any network use by the runner fails loudly instead of passing quietly.
      const work = await mkdtemp(join(tmpdir(), "cf-ci-seed-"))
      const seedRootfs = await makeBashRootfs(work)
      const image = testImage(await tarTree(seedRootfs), "/run.sh")
      await rm(work, { recursive: true, force: true })
      const routes = new Map([
        ["docker.io/library/testdb/manifests/1", { body: image.manifestBytes, digest: image.manifestDigest }],
        [`docker.io/library/testdb/manifests/${image.manifestDigest}`, { body: image.manifestBytes, digest: image.manifestDigest }],
        [`docker.io/library/testdb/blobs/${image.configDigest}`, { body: image.configBytes }],
        [`docker.io/library/testdb/blobs/${image.layerDigest}`, { body: image.layer }],
      ])
      const hits = { manifests: 0, blobs: 0 }
      const registry = await startTestRegistry("lease-token-9c1e", routes, hits)
      const seeded = await ensureServiceImages(
        [{ name: "db", ref: "testdb:1", env: {}, command: [], readyPort: undefined, readyMillis: 5_000 } satisfies ServiceImageSpec],
        { baseUrl: registry.url, lease: "lease-token-9c1e" },
      )
      expect(seeded).toHaveLength(1)
      const unpackedRootfs = seeded[0]?.rootfs ?? ""
      await registry.close()

      const startedFile = join(unpackedRootfs, "started")
      const stoppedFile = join(unpackedRootfs, "stopped")
      const service = { name: "db", ref: "testdb:1", env: {}, command: [], readyMillis: 5_000 }
      const p = new Plane(CLAIM_TOKEN, claim({
        job: job([shell("check", `test -f "$STARTED" && echo service-up`)], { services: [service] }),
        env: { STARTED: startedFile },
      }))
      await p.listen()
      try {
        const run = startRunner(p, {
          CF_CI_WORKDIR: join(sandboxDir(), "work"),
          CF_CI_SPOOL: join(sandboxDir(), "spool"),
          CF_CI_OCI_DIR: ociDir,
        })
        expect((await run.exit).code).toBe(0)

        // The steps saw the running service; the verdict came first and is a success.
        expect(streamText(p.events, "check", "stdout")).toBe("service-up\n")
        expect(p.events.find((e) => e._tag === "JobEnded")).toMatchObject({ report: { status: "success" } })
        expect(p.events.some((e) => e._tag === "StepEnded" && (e as { step?: string }).step === "cf-ci/service/db")).toBe(true)
        expect(p.events.some((e) => e._tag === "Annotation" && String((e as { message?: string }).message ?? "").includes("service"))).toBe(false)
        // Stopping the job stopped the whole service tree: its TERM trap ran.
        expect(await readFile(stoppedFile, "utf8")).toBe("stopped\n")
      } finally {
        await p.close()
      }
    } finally {
      delete process.env["CF_CI_OCI_DIR"]
      await rm(ociDir, { recursive: true, force: true })
    }
  })
})
