# Getting started

Two ways in: **try it locally** with no accounts at all (Option A), or go
straight to running it on your own Cloudflare account (Option B). Option A
takes about five minutes once Docker is running.

## What you need

| | Try locally | Run it for real |
| --- | --- | --- |
| Node ≥ 24 and pnpm | yes | yes (on the machine you deploy from) |
| Docker | yes, for job containers | only for Docker-in-jobs toolchains |
| Cloudflare account | no | yes, on a Workers Paid plan (Containers and Dynamic Workers are paid features) |
| GitHub repository | only for real clones | yes |
| GitHub auth | optional PAT for clones | a fine-grained PAT, or a GitHub App |

## Option A: try it locally (emulated, no cloud account)

Alchemy runs the same stack definition locally: the Worker in workerd,
Durable Objects and R2 emulated, and job containers through Docker.

```bash
pnpm install && pnpm build
deploy/local.sh
```

Then open <http://localhost:1337>. Sign in with the operator token the
script generated for you — `CF_CI_OPERATOR_TOKEN` in
`.secrets/placeholder.env`:

```bash
grep '^CF_CI_OPERATOR_TOKEN=' .secrets/placeholder.env
```

Things worth knowing locally:

- The console, operator API (`/api/*`), webhook handling, scheduling and
  the trust policy all behave as in production.
- Job containers run through your local Docker daemon, so start Docker
  Desktop (or your engine of choice) first. Without it the console and API
  still work, but container starts fail.
- Cloning a real GitHub repo needs read access: put a fine-grained PAT in
  `.secrets/token.env` (mode `600`) as `GITHUB_TOKEN=...`, then restart
  `deploy/local.sh`. The permissions are the same list as in Option B.
- Local state lives in `deploy/.alchemy/state/CfCi/local`; delete that
  folder to start clean. Nothing is deployed anywhere.
- Stop with Ctrl-C.

To see a real run: copy an [`examples/`](../examples/) `ci/` folder into a
test repository on GitHub, allow-list it (next section, step 4 — locally
`CF_CI_REPOSITORIES=owner/repo deploy/local.sh`), push, and watch the run
in the console. Fork PRs wait for approval locally too, exactly as deployed.

## Option B: install on your Cloudflare account

The fast path uses a personal access token — no GitHub App installation.
The App alternative (Check Runs instead of Commit Statuses) is in
[operations.md](operations.md#github-app) and
[team-setup.md](team-setup.md).

### 1. Create the two tokens

**GitHub fine-grained PAT**, scoped to only the repositories cf-ci will
serve (use a dedicated bot account for a team):

- Repository access: *Only select repositories*
- `Contents`: Read-only (Read and write only if protected deploy jobs push)
- `Pull requests`: Read-only
- `Commit statuses`: Read and write (this is how results appear on GitHub)
- `Metadata`: Read-only
- Optional, only for `Job.once` deploys with GitHub Environments:
  `Deployments` Read and write, `Environments` Read-only, `Actions` Read-only

**Cloudflare API token** (Dashboard → My Profile → API Tokens → Create
Custom Token), for the account that will host the stack. Start from the
*Edit Cloudflare Workers* template, then make sure these Account
permissions are present (add them if the template lacks them):

- Workers Scripts — Edit
- Workers R2 Storage — Edit
- Workers Containers — Edit, if listed

Save the Cloudflare token to a file such as `.secrets/cloudflare.token`
(mode `600`) — `deploy/al.sh` reads it from `CLOUDFLARE_API_TOKEN_FILE`
so it never lands in your shell history or process arguments. Your account
ID is on the right side of the Workers & Pages overview page.

### 2. Prepare secrets and the deploy environment

```bash
mkdir -p -m 700 .secrets
umask 077
cat > .secrets/token.env <<'EOF'
GITHUB_TOKEN=github_pat_...
GITHUB_WEBHOOK_SECRET=<generate one: openssl rand -hex 32>
EOF
chmod 600 .secrets/token.env

export CF_CI_PUBLIC_URL=https://ci.example.com
export CF_CI_REPOSITORIES=owner/repo,owner/other
export CLOUDFLARE_ACCOUNT_ID=<account-id>
export CLOUDFLARE_API_TOKEN_FILE=$PWD/.secrets/cloudflare.token
```

`CF_CI_PUBLIC_URL` is the public origin of your install — a custom domain,
or your `*.workers.dev` URL. `deploy/al.sh` generates the signing key,
operator token and vault key into `.secrets/placeholder.env` on first run.

Prefer to be asked instead? `node deploy/install.mjs --dry-run` shows the
questions and commands of the experimental wizard without changing
anything; without `--dry-run` it asks them and runs the same steps.

### 3. Deploy and warm

```bash
pnpm install && pnpm build
deploy/al.sh deploy --stage dev --yes
deploy/api.sh "/api/warm?size=standard-2&size=standard-3&size=standard-4" -X POST
```

Repeat the warm command until every size returns `true` (first builds take
a few minutes). Include `standard-2`: pipeline evaluation runs on it.

### 4. Connect GitHub

In each repository: **Settings → Webhooks → Add webhook**

- Payload URL: `https://ci.example.com/github`
- Content type: `application/json`
- Secret: your `GITHUB_WEBHOOK_SECRET`
- Events: *Let me select individual events* → **Pushes** and **Pull requests**
  (add *Deployments* only if you use `Trigger.deployment`, and rely on the
  serve-before-merge-queue behavior documented in
  [operations.md](operations.md))

Then add cf-ci to the repo and push:

```bash
pnpm add -D @rijudevx/cf-ci effect
cp -r examples/node-pnpm/ci ./ci     # or python-uv / go; adjust the commands
git add ci && git commit -m "Add cf-ci" && git push
```

Within seconds the commit/PR shows `cf-ci` and `cf-ci / <pipeline>`
statuses; click through to the run console for live logs. No green check
after a minute? Open the console run page first, then
[operations.md#troubleshooting](operations.md#troubleshooting).

### 5. Use the CLI

```bash
pnpm add -g @rijudevx/cf-ci
export CF_CI_URL=https://ci.example.com
export CF_CI_TOKEN=<CF_CI_OPERATOR_TOKEN from your .secrets file>
cf-ci dispatch --repository owner/repo --pipeline ci --ref main
cf-ci runs --repository owner/repo
cf-ci logs <attempt-id> --follow
```

`CF_CI_TOKEN` is the operator token shared with maintainers only; everyday
developers never need it (statuses on GitHub, and optional `NOTIFY_WEBHOOKS`,
cover them). Multi-developer behavior — shared caches, fork approvals,
what each provenance tier may do — is in
[team-setup.md](team-setup.md).

## Upgrading, backing up, removing

- **Back up `.secrets/`** somewhere private. Losing `CF_CI_VAULT_KEK`
  makes every stored Vault secret unreadable; losing the operator token
  means minting a new one and redeploying.
- **Upgrade:** pull, `pnpm install && pnpm build`, then
  `deploy/al.sh deploy --stage <stage> --yes`. State and secrets are reused.
- **Remove everything:** empty the R2 bucket `cf-ci-<stage>` in the
  dashboard if prompted, then
  `deploy/al.sh destroy --stage <stage> --yes` deletes the Worker, bucket
  and container class. Full detail in
  [operations.md](operations.md#install).
