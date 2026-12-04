// Read-only look at the App through its own key: installations and recent webhook deliveries. Prints no credentials.
import { readFileSync } from "node:fs"
import { createSign } from "node:crypto"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
const env = Object.fromEntries(readFileSync(join(dirname(dirname(fileURLToPath(import.meta.url))), ".secrets/app.env"), "utf8").trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]))
const b = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
const now = Math.floor(Date.now() / 1000)
const head = `${b({ alg: "RS256", typ: "JWT" })}.${b({ iat: now - 30, exp: now + 300, iss: env.GITHUB_APP_ID })}`
const jwt = `${head}.${createSign("RSA-SHA256").update(head).sign(Buffer.from(env.GITHUB_APP_KEY_B64, "base64"), "base64url")}`
const get = async (p, method = "GET") => { const r = await fetch(`https://api.github.com${p}`, { method, headers: { authorization: `Bearer ${jwt}`, accept: "application/vnd.github+json" } }); return r.status === 204 || r.status === 202 ? r.status : r.json() }
const [cmd, id] = process.argv.slice(2)
if (cmd === "redeliver") console.log(await get(`/app/hook/deliveries/${id}/attempts`, "POST"))
else {
  for (const i of await get("/app/installations")) console.log("installation", i.id, i.account.login, i.repository_selection, JSON.stringify(i.permissions), i.events.join(","))
  for (const d of await get("/app/hook/deliveries?per_page=8")) console.log(d.id, d.delivered_at, d.event, d.action, d.status_code, `${d.duration}s`)
}
if (cmd === "app") { const a = await get("/app"); console.log("app asks", JSON.stringify(a.permissions), a.events.join(",")) }
