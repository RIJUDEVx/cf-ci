# Multi-Developer Repo Setup (Without a GitHub App)

How `cf-ci` works for a team on a shared repository when authenticating with `GITHUB_TOKEN` (a personal access token) instead of a GitHub App installation, and how to set it up.

## How it works for a team

One `cf-ci` install serves the whole repository (or multiple repositories listed in `CF_CI_REPOSITORIES`). Individual developers do not deploy their own Cloudflare Worker or put their own GitHub tokens on the server.

```text
Developer A push/PR ─┐
Developer B push/PR ─┼─▶ GitHub repo webhook (POST /github) ─▶ One cf-ci Worker ─▶ Cloudflare Containers
Fork contributor PR ─┘         ▲                                       │
                               └─ Commit statuses + git clone/fetch ───┘ (single GITHUB_TOKEN)
```

### Trust, isolation, and shared speed

`Policy.safe` (`packages/server/src/policy.ts`) separates builds into three provenance tiers:

| Who / What | Provenance | `ci/index.ts` source | Caches & bases | Deploy / secrets / Docker | Start |
| --- | --- | --- | --- | --- | --- |
| Push to `main` (or `protectedBranches`) | `protected` | `head` | Reads & writes `trusted` | `Job.once`, Vault secrets, `nestedContainers` allowed | Automatic |
| Teammate branch or same-repo PR | `member` | `head` | Reads `trusted` then `members`; writes `members` | No `Job.once` / secrets; `nestedContainers` allowed; network narrowed to registries | Automatic |
| External fork PR | `fork` | `base` (`main`) | Reads `trusted` only; writes nothing | No `Job.once` / secrets / `nestedContainers`; network narrowed to registries | `needs-approval` |

- **Shared setup across teammates**: Because `members` cache and base snapshots are shared across all teammate branches and same-repo PRs (and fall back to `trusted` from `main`), Developer B's PR immediately reuses dependency bases, Turborepo caches, and file caches from `main` or Developer A's branch—without ever letting a PR poison `main`'s `trusted` caches.
- **No token leakage**: `GITHUB_TOKEN` stays inside the Cloudflare Worker (`Hub` and `/git/...` proxy). Containers never receive `GITHUB_TOKEN` and can only clone or push according to their job's grant.
- **Queueing & capacity**: `maxMachines` caps concurrent containers across the install. Under contention, the `Hub` queues waiters fairly (prioritizing manual runs and PRs labelled `urgent`).

### Differences without a GitHub App

When using `GITHUB_TOKEN` instead of a GitHub App:

- **Commit Statuses instead of Check Runs**: GitHub's `/check-runs` API is App-only, so `cf-ci` posts Commit Statuses (`POST /repos/{owner}/{repo}/statuses/{sha}`) with contexts `cf-ci` and `cf-ci / <pipeline>` and a **Details** link to `${CF_CI_PUBLIC_URL}/#/run/<id>`.
- **Fork PR approvals**: GitHub check-run **Approve / Cancel** buttons are App-only. Maintainers approve paused fork PRs with `cf-ci approve <run-id> --job <name>` or in the web console (`/#/run/<id>`).
- **Environment `required_reviewers`**: Interactive GitHub Environment reviewer approvals rely on GitHub check-run actions and cannot be satisfied via `cf-ci approve`. For `Job.once` deploys without a GitHub App, rely on protected branches and environment wait timers/branch policies instead of `required_reviewers` (or use a GitHub App if you need GitHub UI reviewer sign-off).

## One-time maintainer setup

### 1. Create a scoped `GITHUB_TOKEN` and webhook secret

Use a fine-grained PAT from a dedicated bot/service GitHub account (or an org fine-grained PAT) scoped **only** to the target repository:

- **Repository access**: `Only select repositories` → select `owner/repo`
- **Permissions**:
  - `Contents`: `Read-only` (use `Read and write` only if protected `Job.once` jobs push tags/commits)
  - `Pull requests`: `Read-only`
  - `Commit statuses`: `Read and write` (so PRs and commits show green/red checks; if omitted, `cf-ci` still runs and skips posting statuses)
  - `Metadata`: `Read-only`
  - Optional for `Job.once` + GitHub Environments/Deployments: `Deployments: Read and write`, `Environments: Read-only`, `Actions: Read-only`

Generate a webhook secret (for example `openssl rand -hex 32`) and save both in `.secrets/token.env` (mode `600`, git-ignored) on the maintainer's deploy machine:

```bash
mkdir -p -m 700 .secrets
umask 077
cat > .secrets/token.env <<'EOF'
GITHUB_TOKEN=github_pat_...
GITHUB_WEBHOOK_SECRET=your_random_hex_secret
EOF
```

### 2. Deploy the Cloudflare stack

```bash
pnpm install && pnpm build
export CF_CI_PUBLIC_URL=https://ci.example.com
export CF_CI_REPOSITORIES=owner/repo
CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN_FILE=... deploy/al.sh deploy --stage dev --yes
```

`deploy/al.sh` generates `.secrets/placeholder.env` containing `CF_CI_OPERATOR_TOKEN`, `CF_CI_SIGNING_KEY`, and `CF_CI_VAULT_KEK` (keep a backup of `CF_CI_VAULT_KEK`—losing it makes stored Vault secrets unreadable).

Warm the toolchain container snapshots until every size returns `true`:

```bash
deploy/api.sh "/api/warm?size=standard-2&size=standard-3&size=standard-4" -X POST
```

### 3. Add the GitHub repository webhook

In GitHub, open **Repository → Settings → Webhooks → Add webhook**:

- **Payload URL**: `https://ci.example.com/github`
- **Content type**: `application/json`
- **Secret**: the `GITHUB_WEBHOOK_SECRET` from step 1
- **Events** (`Let me select individual events`):
  - `Pushes`
  - `Pull requests`
  - `Deployments` (only if your pipelines use `Trigger.deployment`)

GitHub's initial `ping` delivery will return `202 ignored` (green checkmark).

### 4. Require status checks in branch protection (optional)

In **Settings → Branches** (or Rulesets) for `main`:

- Enable **Require status checks to pass before merging**
- Add `cf-ci / <pipeline>` (for example `cf-ci / ci`) after the first run posts it

## Repository pipeline setup (`ci/index.ts`)

Two patterns keep a multi-developer repo fast and prevent teammates from cancelling each other's runs:

1. **Key concurrency by PR/branch ref**, not by pipeline alone, so pushing to branch A only cancels older runs on branch A:

   ```ts
   // ci/index.ts
   import * as Effect from "effect/Effect"
   import { Base, Cache, Expr, Job, Network, Pipeline, Repository, Step, Trigger } from "@rijudevx/cf-ci/pipeline"

   // Content-derived key so every branch and PR shares the warm dependency disk.
   const deps = Base.make("deps", {
     key: Expr.filesHash("pnpm-lock.yaml"),
     steps: Step.sh`npm i -g pnpm && pnpm install --frozen-lockfile`,
   })

   const ci = Pipeline.make(
     "ci",
     {
       on: [Trigger.push({ branches: ["main"] }), Trigger.pullRequest({ branches: ["main"] })],
       concurrency: {
         group: (e) => Expr.text`ci-${e.ref}`,
         whenBusy: "cancel-running",
       },
     },
     Effect.fn(function* () {
       const o = { base: deps, network: Network.registries } as const
       yield* Job.make("check", o, Step.parallel(Step.sh`pnpm check-types`, Step.sh`pnpm test`))
     }),
   )

   export default Repository.make({ pipelines: [ci] })
   ```

2. **Keep `Base.make` and `Cache.make` keys content-derived** (e.g., `Expr.filesHash("pnpm-lock.yaml")`) rather than branch-derived so teammates share warm bases and caches.

See [docs/pipelines.md](pipelines.md) for `Job.split`, `remoteCache: ["turbo"]`, `Job.once`, and Vault secrets.

## Maintainer & developer access

- **Status on PRs**: All contributors see `cf-ci / <pipeline>` pass/fail statuses directly in GitHub PRs without any extra setup.
- **CLI & Web Console (`OPERATOR_TOKEN`)**: All `/api/*` endpoints and the web console (`/`) use the single `CF_CI_OPERATOR_TOKEN` bearer token (stored in `.secrets/placeholder.env`). Because this token grants full operator permissions (dispatch, cancel, rerun, approve fork PRs, diagnostic `shell`, and `secrets` management), **share it only with trusted maintainers**:
  ```bash
  export CF_CI_URL=https://ci.example.com
  export CF_CI_TOKEN=<CF_CI_OPERATOR_TOKEN>
  cf-ci runs --repository owner/repo
  cf-ci logs <run-id> --follow
  cf-ci approve <run-id> --job <job-id>   # approve a fork PR
  ```
- **Audit attribution**: If you put Cloudflare Access in front of the Worker, `cf-ci` records `cf-access-authenticated-user-email` (or `x-cf-ci-actor`) in `/api/audit` alongside API calls authenticated with `OPERATOR_TOKEN`.
- **Notifications**: Set `NOTIFY_WEBHOOKS` (see [docs/operations.md](operations.md)) to forward run verdicts and failure links to Slack, Discord, or an internal dashboard so developers don't need `OPERATOR_TOKEN` just to see why a run failed.
