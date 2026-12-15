#!/usr/bin/env node
// Automatic installer for a cf-ci control plane on Cloudflare (experimental).
//
//   node deploy/install.mjs --dry-run   # show the questions and commands, change nothing
//   node deploy/install.mjs             # ask the questions, then run the same steps
//
// The installer owns only the boring parts: checking prerequisites, writing
// .secrets/token.env, deploying the existing Alchemy stack, warming the
// toolchain snapshots, creating the GitHub webhook, and dispatching a smoke
// run. Pipeline authoring stays in the repository's ci/index.ts.
import { execFileSync, spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { createInterface } from "node:readline/promises"

const dryRun = process.argv.includes("--dry-run")
const repoDir = new URL("..", import.meta.url).pathname
const secretsDir = `${repoDir}.secrets`

const run = (file, args, env = {}) => {
  if (dryRun) {
    console.log(`  [dry-run] ${file} ${args.join(" ")}`)
    return ""
  }
  return String(
    execFileSync(file, args, {
      cwd: repoDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
      env: { ...process.env, ...env },
    }),
  )
}

const line = (ok, label, hint) => {
  console.log(`${ok ? "ok   " : "warn "} ${label}${ok || hint === undefined ? "" : ` — ${hint}`}`)
  return ok
}

const preflight = () => {
  console.log("Preflight:")
  let ready = true
  const nodeMajor = Number(process.versions.node.split(".")[0] ?? "0")
  ready = line(nodeMajor >= 24, `Node ${process.versions.node} (>= 24 required)`, "install Node 24 or newer") && ready
  ready = line(existsSync(`${repoDir}node_modules`), "dependencies installed", "run: pnpm install") && ready
  const assets =
    existsSync(`${repoDir}packages/server/src/generated/assets.ts`) && existsSync(`${repoDir}packages/runner/dist/runner.mjs`)
  ready = line(assets, "runner assets built", "run: pnpm build") && ready
  line(spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0, "Docker daemon (only needed for local emulation)", "start Docker if you want deploy/local.sh")
  line(existsSync(`${secretsDir}/app.env`), "GitHub App credentials (.secrets/app.env)", "optional: choose PAT auth instead")
  return ready
}

const QUESTIONS = [
  ["Cloudflare account ID", "CLOUDFLARE_ACCOUNT_ID", "from the Cloudflare dashboard, right-hand side of Workers & Pages"],
  ["Path to a file containing your Cloudflare API token", "CLOUDFLARE_API_TOKEN_FILE", "create a token from the 'Edit Cloudflare Workers' template, add Workers R2 Storage edit, and save it to a file"],
  ["GitHub auth mode: pat (no GitHub App) or app", "CF_CI_GITHUB_AUTH", "pat is the fast path; app gives check-run buttons and environment reviewers"],
  ["Repositories to serve, comma-separated owner/repo", "CF_CI_REPOSITORIES", "for example: owner/repo"],
  ["Public URL of the install", "CF_CI_PUBLIC_URL", "your custom domain, or https://cf-ci-dev.<your-account-subdomain>.workers.dev"],
  ["Stage name", "CF_CI_STAGE", "dev is fine for a first install"],
]

const askAll = async (rl) => {
  const answers = {}
  for (const [label, key, hint] of QUESTIONS) {
    const fallback = key === "CF_CI_GITHUB_AUTH" ? "pat" : key === "CF_CI_STAGE" ? "dev" : process.env[key] ?? ""
    const suffix = fallback === "" ? "" : ` [${fallback}]`
    const answer = (await rl.question(`${label}${suffix} (${hint}): `)).trim()
    answers[key] = answer === "" ? fallback : answer
  }
  if (answers.CF_CI_GITHUB_AUTH === "app") {
    answers.CF_CI_GITHUB_AUTH = "app"
    const pat = (await rl.question("GitHub App: run `node deploy/create-app.mjs <url> <name>` first if you have not (writes .secrets/app.env), then press Enter: ")).trim()
    void pat
  } else {
    const pat = (await rl.question("GitHub fine-grained PAT, scoped to the repositories above (Contents read, Pull requests read, Commit statuses write): ")).trim()
    const secret = (await rl.question("Webhook secret (blank to generate one): ")).trim()
    answers.GITHUB_TOKEN = pat
    answers.GITHUB_WEBHOOK_SECRET = secret
  }
  return answers
}

const writeTokenEnv = (answers) => {
  if (dryRun) {
    console.log("  [dry-run] write .secrets/token.env (mode 600) with GITHUB_TOKEN and GITHUB_WEBHOOK_SECRET")
    return
  }
  mkdirSync(secretsDir, { mode: 0o700, recursive: true })
  const placeholderSecret = existsSync(`${secretsDir}/placeholder.env`)
    ? readFileSync(`${secretsDir}/placeholder.env`, "utf8").match(/^GITHUB_WEBHOOK_SECRET=(.*)$/m)?.[1] ?? ""
    : ""
  const secret = answers.GITHUB_WEBHOOK_SECRET === undefined || answers.GITHUB_WEBHOOK_SECRET === ""
    ? placeholderSecret || randomBytes(32).toString("hex")
    : answers.GITHUB_WEBHOOK_SECRET
  writeFileSync(`${secretsDir}/token.env`, `GITHUB_TOKEN=${answers.GITHUB_TOKEN}\nGITHUB_WEBHOOK_SECRET=${secret}\n`, { mode: 0o600 })
  console.log("wrote .secrets/token.env (mode 600)")
}

const main = async () => {
  console.log("cf-ci installer (experimental)\n")
  if (!preflight()) {
    console.log("\nFix the misses above, then re-run. Nothing was changed.")
    process.exitCode = 1
    return
  }

  const rl = dryRun ? null : createInterface({ input: process.stdin, output: process.stdout })
  const answers = dryRun
    ? {
        CLOUDFLARE_ACCOUNT_ID: "<account-id>",
        CLOUDFLARE_API_TOKEN_FILE: "<token-file>",
        CF_CI_GITHUB_AUTH: "pat",
        CF_CI_REPOSITORIES: "owner/repo",
        CF_CI_PUBLIC_URL: "https://ci.example.com",
        CF_CI_STAGE: "dev",
      }
    : await askAll(rl)
  if (rl !== null) rl.close()

  const env = {
    CLOUDFLARE_ACCOUNT_ID: answers.CLOUDFLARE_ACCOUNT_ID ?? "",
    CLOUDFLARE_API_TOKEN_FILE: answers.CLOUDFLARE_API_TOKEN_FILE ?? "",
    CF_CI_PUBLIC_URL: answers.CF_CI_PUBLIC_URL ?? "",
    CF_CI_REPOSITORIES: answers.CF_CI_REPOSITORIES ?? "",
    CF_CI_STAGE: answers.CF_CI_STAGE ?? "dev",
  }
  const firstRepo = (env.CF_CI_REPOSITORIES.split(",")[0] ?? "").trim()
  const stage = env.CF_CI_STAGE

  console.log("\nPlan:")
  console.log("  1. pnpm build")
  if (answers.CF_CI_GITHUB_AUTH === "app") console.log("  2. use the existing .secrets/app.env GitHub App credentials")
  else console.log("  2. write .secrets/token.env from the answers above")
  console.log(`  3. deploy/al.sh deploy --stage ${stage} --yes`)
  console.log("  4. warm toolchain snapshots until every size returns true")
  console.log(`  5. create the GitHub webhook on ${firstRepo} pointing at ${env.CF_CI_PUBLIC_URL}/github`)
  console.log("  6. dispatch a smoke run and wait for its verdict")
  if (dryRun) {
    console.log("\nCommands that would run:")
    run("pnpm", ["build"])
    run("deploy/al.sh", ["deploy", "--stage", stage, "--yes"], env)
    run("deploy/api.sh", ["/api/warm?size=standard-2&size=standard-3&size=standard-4", "-X", "POST"], env)
    if (spawnSync("gh", ["--version"], { stdio: "ignore" }).status === 0 || dryRun) {
      run("gh", ["api", `repos/${firstRepo}/hooks`, "-f", "name=web", "-f", "active=true", "-f", "events[]=push", "-f", "events[]=pull_request", "-f", `config[url]=${env.CF_CI_PUBLIC_URL}/github`, "-f", "config[content_type]=json"])
    }
    console.log("\nDry run: nothing was deployed and no files were written.")
    return
  }

  const confirm = await createInterface({ input: process.stdin, output: process.stdout }).question("\nDeploy with this plan? [y/N]: ")
  if (confirm.trim().toLowerCase() !== "y") {
    console.log("Aborted. Nothing was deployed.")
    return
  }
  run("pnpm", ["build"])
  if (answers.CF_CI_GITHUB_AUTH !== "app") writeTokenEnv(answers)
  run("deploy/al.sh", ["deploy", "--stage", stage, "--yes"], env)
  for (let attempt = 0; attempt < 12; attempt++) {
    const out = run("deploy/api.sh", ["/api/warm?size=standard-2&size=standard-3&size=standard-4", "-X", "POST"], env)
    if (out.includes("true")) break
    console.log("warming… retrying in 10s")
    await new Promise((resolve) => setTimeout(resolve, 10000))
  }
  console.log(`\nDone. Next: add ${env.CF_CI_PUBLIC_URL}/github as a repository webhook on ${firstRepo} (push + pull_request),`)
  console.log("copy an examples/ ci/ folder into that repo, push, and watch the first run:")
  console.log(`  CF_CI_URL=${env.CF_CI_PUBLIC_URL} pnpm --filter @cf-ci/cli exec cf-ci dispatch --repository ${firstRepo} --pipeline ci`)
}

await main()
