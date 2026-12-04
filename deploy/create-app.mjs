// One-time GitHub App setup, on this machine only. Usage: node deploy/create-app.mjs <public url> <app name> [org] [--deployments]
// Opens a local page whose button sends the manifest to GitHub; GitHub returns a one-time code to this process,
// which exchanges it and writes the credentials to .secrets/app.env (mode 600, git-ignored). Nothing is printed.
import { createServer } from "node:http"
import { randomBytes } from "node:crypto"
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { Effect, Redacted } from "effect"
import { FetchHttpClient } from "effect/http"
import { appManifest, convertManifest } from "../packages/github/src/index.ts"

const args = process.argv.slice(2).filter((a) => a !== "--deployments")
const withDeployments = process.argv.includes("--deployments")
const [publicUrl, name, org] = args
if (!publicUrl || !name) { console.error("usage: create-app.mjs <public url> <app name> [org] [--deployments]"); process.exit(2) }
const root = dirname(dirname(fileURLToPath(import.meta.url)))
const port = 8976
const state = randomBytes(16).toString("hex")
const manifest = appManifest({ name, url: publicUrl, webhookUrl: `${publicUrl}/github`, redirectUrl: `http://localhost:${port}/created` }, { deployments: withDeployments })
const target = `https://github.com/${org ? `organizations/${org}/` : ""}settings/apps/new?state=${state}`
const esc = (s) => s.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;")
const page = `<!doctype html><meta charset=utf-8><title>cf-ci</title><body style="font:16px system-ui;max-width:34rem;margin:4rem auto"><h1>Create the cf-ci GitHub App</h1><p>GitHub will show the app's name and permissions before anything is created.</p><form method=post action="${esc(target)}"><input type=hidden name=manifest value="${esc(JSON.stringify(manifest))}"><button style="font:inherit;padding:.6rem 1rem">Continue to GitHub</button></form>`

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${port}`)
  if (url.pathname === "/") { res.setHeader("content-type", "text/html"); res.end(page); return }
  if (url.pathname !== "/created") { res.statusCode = 404; res.end(); return }
  if (url.searchParams.get("state") !== state) { res.statusCode = 400; res.end("state mismatch"); return }
  try {
    const app = await Effect.runPromise(convertManifest({ code: url.searchParams.get("code") ?? "" }).pipe(Effect.provide(FetchHttpClient.layer)))
    mkdirSync(join(root, ".secrets"), { recursive: true, mode: 0o700 })
    writeFileSync(join(root, ".secrets/app.env"), [
      `GITHUB_APP_ID=${app.appId}`, `GITHUB_APP_SLUG=${app.slug}`,
      `GITHUB_APP_KEY_B64=${Buffer.from(Redacted.value(app.privateKey)).toString("base64")}`,
      `GITHUB_WEBHOOK_SECRET=${Redacted.value(app.webhookSecret)}`,
      `CF_CI_SIGNING_KEY=${randomBytes(32).toString("hex")}`, `CF_CI_OPERATOR_TOKEN=${randomBytes(32).toString("hex")}`, "",
    ].join("\n"), { mode: 0o600 })
    res.writeHead(302, { location: `https://github.com/apps/${app.slug}/installations/new` }); res.end()
    console.log(`created ${app.slug} (${app.appId})`)
    server.close(); setTimeout(() => process.exit(0), 500)
  } catch (e) { res.statusCode = 500; res.end("failed"); console.error(String(e?._tag ?? e)) }
})
server.listen(port, "127.0.0.1", () => console.log(`open http://localhost:${port}`))
