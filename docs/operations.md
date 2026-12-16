# Operations

Deploy, configure, operate, and troubleshoot a self-hosted `cf-ci` install on Cloudflare.

```bash
export CF_CI_PUBLIC_URL=https://ci.example.com
export CF_CI_REPOSITORIES=owner/repo
CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN_FILE=... deploy/al.sh deploy --stage dev --yes
deploy/api.sh "/api/warm?size=standard-2&size=standard-3&size=standard-4" -X POST
```

## What gets deployed and where

`deploy/alchemy.run.ts` provisions one Cloudflare stack (`CfCi`) per stage:

- **One Worker** (`cf-ci-<stage>`): serves GitHub webhooks (`POST /github`), custom hooks (`POST /hooks/...`), runner callbacks, the operator API (`/api/*`), the console (`/`), and the `Egress` entrypoint for sandbox outbound filtering.
- **Four Durable Object classes**:
  - `Hub`: one per configured repository (`owner/repo`), plus `@install` for install-wide machine limits and toolchain builds.
  - `Run`: one per pipeline run.
  - `Attempt`: one per container launch, bound to the `Sandbox` container.
  - `Vault`: one per repository, holding sealed environment secrets and an append-only audit table.
- **One R2 bucket** (`cf-ci-<stage>`): stores evaluated plans, bundles, file caches, Turborepo objects, disk generation archives, artifacts, workspaces, and the OCI pull-through cache.
- **One Worker Loader binding** (`LOADER`): lets a `Run` start a Dynamic Worker for `Job.compute`. The Worker is loaded from the stored bundle with an empty `env` and `globalOutbound: null`, and has a 1 s CPU cap. Dynamic Workers are a Workers Paid feature; without the binding the job fails with a message naming it.
- **Cloudflare Containers** (`Sandbox`): scheduled with `schedulingPolicy: "durable_object"` on `Attempt`, booting `cloudflare/debian-trixie` or derived snapshots.

All Durable Objects in an install share one `locationHint` configured in `deploy/src/worker.ts` (`"apac"` by default in this repo; `@cf-ci/server` defaults to `"enam"` if omitted). Keeping every Durable Object in one location keeps container launches on hosts where snapshots are already warm (see [speed.md](../bench/speed.md)).

## Install

1. Install dependencies and build the runner and console assets:

   ```bash
   pnpm install && pnpm build
   ```

2. Configure GitHub authentication (either a GitHub App or a personal access token):

   - **Option A — GitHub App**:

     ```bash
     node deploy/create-app.mjs https://ci.example.com my-cf-ci
     ```

     Add `[org]` after the app name to create the app under an organization. Add `--deployments` if this install runs `Job.once` with GitHub Environments and Deployments. Follow the local browser prompt on `http://localhost:8976`, then install the created App on the repositories you want to build. Credentials are written to `.secrets/app.env` (mode `600`).

   - **Option B — Personal Access Token (no GitHub App installation)**:

     Create a PAT (`GITHUB_TOKEN`) with `Contents: Read` (plus `Pull requests: Read` for PRs, `Commit statuses: Write` to post commit statuses back to GitHub, and `Contents: Write` / `Deployments: Write` / `Environments: Read` / `Actions: Read` if your pipelines push tags or deploy environments). Export it or store it in `.secrets/token.env` (mode `600`):

     ```bash
     export GITHUB_TOKEN=github_pat_...
     # Optional: only needed if you configure a GitHub repository webhook at https://ci.example.com/github
     export GITHUB_WEBHOOK_SECRET=...
     ```

     Without `GITHUB_WEBHOOK_SECRET`, you can still start runs via `cf-ci run` / `cf-ci dispatch`, custom `/hooks/...` webhooks, and cron schedules. In token mode, `cf-ci` posts GitHub Commit Statuses (`POST /repos/{owner}/{repo}/statuses/{sha}`) instead of Check Runs (and skips status writes cleanly if the PAT is read-only). For multi-developer team setup, fork PR approvals, and branch-protection notes, see [docs/team-setup.md](team-setup.md).

3. Export the public URL and repository allow-list:

   ```bash
   export CF_CI_PUBLIC_URL=https://ci.example.com
   export CF_CI_REPOSITORIES=owner/repo,owner/other
   ```

   To enable Docker inside jobs (`nestedContainers`), install the Docker packages into the toolchain snapshot:

   ```bash
   export CF_CI_TOOLCHAIN_APT=docker.io,docker-cli,docker-buildx,iptables
   ```

4. Deploy the stack:

   ```bash
   CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN_FILE=... deploy/al.sh deploy --stage dev --yes
   ```

   `deploy/al.sh` reads `.secrets/app.env` (or `.secrets/placeholder.env` plus optional `.secrets/token.env` when running without a GitHub App, generating `CF_CI_VAULT_KEK` if missing) and runs Alchemy non-interactively.

5. Warm the toolchain snapshots before the first run, repeating until every size returns `true`:

   ```bash
   deploy/api.sh "/api/warm?size=standard-2&size=standard-3&size=standard-4" -X POST
   ```

   Include `standard-2`: pipeline evaluation runs on `standard-2`.

### Try the stack locally (Alchemy emulation)

No Cloudflare account is needed to explore the install: Alchemy's `dev`
mode runs the same stack locally (Worker in workerd, Durable Objects and
R2 emulated, job containers through Docker).

```bash
pnpm install && pnpm build
deploy/local.sh   # Docker must be running; console + API at http://localhost:1337
```

`deploy/local.sh` sets local defaults (stage `local`,
`CF_CI_PUBLIC_URL=http://localhost:1337`, `CF_CI_REPOSITORIES=owner/repo`,
overridable from the environment) and calls `deploy/al.sh dev`. The
operator token is `CF_CI_OPERATOR_TOKEN` in `.secrets/placeholder.env`,
generated on first run. Local state is in
`deploy/.alchemy/state/CfCi/local`; delete it to start over. Cloning real
GitHub repositories locally needs a `GITHUB_TOKEN` in `.secrets/token.env`
(same permissions as the deployed PAT path). See
[getting-started.md](getting-started.md#option-a-try-it-locally-emulated-no-cloud-account).

## Configuration

### Deploy and Worker environment variables

Configured via `deploy/alchemy.run.ts`, `deploy/al.sh`, and `packages/server/src/config.ts`:

| Variable | Worker binding | Meaning |
| --- | --- | --- |
| `CF_CI_STAGE` | — | Stage suffix for the Worker and R2 bucket (`cf-ci-<stage>`, default `dev`). |
| `CF_CI_PUBLIC_URL` | `PUBLIC_URL` | Public HTTPS origin of the Worker (for example `https://ci.example.com`). |
| `CF_CI_REPOSITORIES` | `REPOSITORIES` | Comma-separated `owner/repo` list. Deliveries and API calls for other repositories are dropped or refused. |
| `CF_CI_PROTECTED_BRANCHES` | `PROTECTED_BRANCHES` | Optional comma-separated branch names treated as protected (defaults to `["main"]` in `controlPlane(...)`). |
| `CF_CI_TOOLCHAIN_APT` | `TOOLCHAIN_APT` | Optional comma-separated Debian packages installed into the toolchain snapshot. |
| `TOOLCHAIN_KEEP_DOCS` | `TOOLCHAIN_KEEP_DOCS` | Optional `"1"` / `"true"` to keep Debian docs and manpages in the toolchain snapshot (changes the toolchain digest). |
| `NOTIFY_WEBHOOKS` | `NOTIFY_WEBHOOKS` | Optional JSON array of notification targets (`{ url, secret?, events?, repositories? }`) signed with `x-cf-ci-signature-256` and `x-cf-ci-timestamp`. |
| `CF_CI_CACHE_LIMIT_GB` | `CACHE_LIMIT_GB` | Optional per-repository cap in gigabytes across file caches and Turborepo objects (default `10`). Note: `deploy/alchemy.run.ts` does not pass `CACHE_LIMIT_GB` into Worker `env` by default. |
| `GITHUB_TOKEN` | `GITHUB_TOKEN` | Personal access token used when running without a GitHub App installation. |
| `GITHUB_APP_ID` | `GITHUB_APP_ID` | GitHub App numeric ID (optional when using `GITHUB_TOKEN`). |
| `GITHUB_APP_KEY_B64` / `GITHUB_APP_KEY` | `GITHUB_APP_KEY` | GitHub App private key PEM (`deploy/al.sh` base64-decodes `GITHUB_APP_KEY_B64` into `GITHUB_APP_KEY`; optional when using `GITHUB_TOKEN`). |
| `GITHUB_WEBHOOK_SECRET` | `GITHUB_WEBHOOK_SECRET` | Secret used to verify `POST /github` webhook signatures (App or repository webhooks; optional if using CLI/hooks/schedules only). |
| `CF_CI_SIGNING_KEY` | `SIGNING_KEY` | HMAC key for presigned `/blob` URLs, Turborepo cache tokens, and `/hooks/*` secrets. |
| `CF_CI_OPERATOR_TOKEN` | `OPERATOR_TOKEN` | Bearer token for `/api/*` and the console (must be at least 20 characters). |
| `CF_CI_VAULT_KEK` | `VAULT_KEK` | 32 random bytes, base64-encoded. Wraps per-environment Vault data keys. Losing it makes stored Vault secrets unreadable. |
| `CLOUDFLARE_ACCOUNT_ID` | — | Target Cloudflare account ID for Alchemy. |
| `CLOUDFLARE_API_TOKEN_FILE` | — | Path to a file containing the Cloudflare API token for `deploy/al.sh`. |

### Control plane code options

`deploy/src/worker.ts` calls `controlPlane(...)` (`packages/server/src/index.ts`), which accepts:

- `repositories`: allowed `owner/repo` list.
- `protectedBranches`: branch names treated as protected (default `["main"]`; the first entry also serves as the default branch for schedules and hooks).
- `policy`: admission and definition policy (default `Policy.safe`).
- `locationHint`: Durable Object location hint (`"apac"` in `deploy/src/worker.ts`, default `"enam"`).
- `maxMachines`: install-wide cap on concurrent containers across all sizes (default `40`).
- `earlyStart`: whether pushes to branches with open PRs start eligible pipelines before `pull_request` arrives (default `true`).
- `toolchain`: `{ apt, run, keepDocs? }` for extra Debian packages, an optional setup shell script, and keeping Debian docs/manpages (`keepDocs` or `TOOLCHAIN_KEEP_DOCS`). Every toolchain already has `git`, `curl`, `jq`, `zstd`, `build-essential`, `pkg-config`, `python3` and `eatmydata`.

### CLI environment variables

Configured in `packages/cli/src/config.ts`:

- `CF_CI_URL`: origin of the Worker (for example `https://ci.example.com`).
- `CF_CI_TOKEN`: operator bearer token matching `OPERATOR_TOKEN`.

## GitHub App

`deploy/create-app.mjs` runs a one-time manifest flow on `http://127.0.0.1:8976`, exchanges GitHub's conversion code, writes `.secrets/app.env`, and redirects to the GitHub App installation page.

- **Default permissions** (`packages/github/src/manifest.ts`): `checks: write`, `contents: read`, `pull_requests: read`, `metadata: read`, `statuses: read`. Subscribed events: `pull_request`, `push`, `check_run`, `check_suite`.
- **With `--deployments`**: adds `actions: read` (used to read environment protection rules), `environments: read`, `members: read` (team reviewer checks), `variables: read`, `deployments: write`, and the `deployment` webhook event.

## API and CLI

All `/api/*` requests require `Authorization: Bearer <token>` matching `OPERATOR_TOKEN`. Errors return `{ "error": { "tag": "...", "message": "..." } }`.

### Endpoints

Defined in `packages/api/src/client.ts` and `packages/server/src/api.ts`:

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/runs` | List runs (`?repository=&before=&limit=`, max 100). |
| `GET` | `/api/runs/:id` | Get run summary, pipeline problems, jobs, and steps. |
| `POST` | `/api/runs/:id/cancel` | Cancel a run or one job (`{ job?, key? }`). |
| `POST` | `/api/runs/:id/rerun` | Start a new run (`{ only: "failed" \| "all" }`). |
| `POST` | `/api/runs/:id/approve` | Record approval on a waiting job (`{ job, key }`). |
| `POST` | `/api/runs/:id/resolve` | Resolve an `unknown` job (`{ job, key, as: "success" \| "failure" }`) and release its lock. |
| `GET` | `/api/runs/:id/artifacts` | List confirmed artifacts for a run. |
| `GET` | `/api/artifacts` | Download an artifact (`?attempt=&name=`). |
| `GET` | `/api/attempts/:id/events` | Read or long-poll log/step events (`?from=&wait=`, `wait` 0..25 s). |
| `GET` | `/api/attempts/:id/times` | Inspect launch timestamps, trace, and attempt notes. |
| `POST` | `/api/attempts/:id/kill` | Destroy an attempt's container without reporting (for recovery testing). |
| `POST` | `/api/attempts/:id/release` | Release a held failed container (`holdOnFailure`). |
| `POST` | `/api/attempts/:id/shell` | Run a diagnostic shell command (`{ command, timeoutMs? }`) on a held container (output is redacted). |
| `POST` | `/api/dispatch` | Start a manual run (`{ repository, pipeline, ref?, inputs?, key? }`), returns `202` with dispatch ID. |
| `GET` | `/api/dispatch/:id` | Check dispatch status (`pending`, `started`, or `refused`). |
| `GET` | `/api/schedules` | List armed cron schedules (`?repository=`). |
| `GET` | `/api/early` | Inspect early-start records (`?repository=`). |
| `GET` | `/api/hooks/:owner/:name/:hook` | Read the HMAC secret for a custom webhook. |
| `GET` | `/api/caches` | List base/toolchain snapshots, disk generations, and 7-day hit/reuse stats (`?repository=`). |
| `GET` | `/api/stats` | Read wait percentiles, cost breakdown, and machine resize advice (`?repository=`). |
| `GET` | `/api/audit` | Query the append-only control audit log (`?repository=&action=&since=&before=&limit=`). |
| `POST` | `/api/warm` | Warm toolchain snapshots (`?size=standard-2&...`, add `retry=1` to clear failed builds). |
| `GET` | `/api/secrets` | List secret names, versions, and update timestamps (`?repository=&environment=`). |
| `GET` | `/api/secrets/key` | Get the repository Vault's public sealing key (`?repository=`). |
| `PUT` | `/api/secrets` | Store a client-sealed secret (`{ repository, environment, name, sealed }`). |
| `DELETE` | `/api/secrets` | Delete a secret (`?repository=&environment=&name=`). |
| `GET` | `/api/secrets/audit` | Read Vault audit entries (`?repository=&limit=`). |
| `GET` | `/api/secrets/diff` | Compare GitHub environment secret names/dates against the Vault (`?repository=&environment=`). |

Incoming webhook, preview, and OIDC routes on the Worker:

- `POST /github`: GitHub App webhook endpoint (25 MiB body limit, HMAC-verified).
- `POST /hooks/<owner>/<name>/<hook>`: custom webhook trigger authenticated with `x-cf-ci-timestamp` (unix seconds within 5 minutes) and `x-cf-ci-signature` (`HMAC-SHA256(<timestamp>.<body>)` using the secret from `GET /api/hooks/...`), 64 KiB body limit.
- `GET /preview/<attempt>/`: proxies HTTP requests to a held container's `previewPort` (requires `Authorization: Bearer <token>` or a signed `?_preview=` token).
- `GET /.well-known/openid-configuration` and `GET /.well-known/jwks.json`: OIDC discovery document and public JWKS for tokens minted by `JobContext.oidcToken`.

### CLI commands

`cf-ci` (`packages/cli/src/cli.ts`) reads `CF_CI_URL` and `CF_CI_TOKEN`:

- `cf-ci run <pipeline> --repo owner/repo [--ref <ref>] [--input KEY=VALUE] [--watch]`
- `cf-ci show <id> [--wait]`
- `cf-ci runs [--repository owner/repo] [--before <id>] [--limit <n>]`
- `cf-ci logs <id> [--job <name>] [--key <key>] [--follow]`
- `cf-ci cancel <id> [--job <name>] [--key <key>]`
- `cf-ci rerun <id> [--only failed|all]`
- `cf-ci approve <id> --job <name> [--key <key>]`
- `cf-ci resolve <id> --job <name> [--key <key>] --as success|failure`
- `cf-ci dispatch --repository owner/repo --pipeline <name> --ref <ref> [--input KEY=VALUE]`
- `cf-ci caches [--repository owner/repo]`
- `cf-ci schedules [--repository owner/repo]`
- `cf-ci stats [--repository owner/repo]`
- `cf-ci audit [--repository owner/repo] [--action <action>] [--since <ms>] [--before <ms>] [--limit <n>]`
- `cf-ci release <attempt-id>`
- `cf-ci shell <attempt-id> <command>`
- `cf-ci secrets set <name> --env <env> --repo owner/repo` (reads secret value from stdin, seals locally with Vault public key)
- `cf-ci secrets list --env <env> --repo owner/repo`
- `cf-ci secrets rm <name> --env <env> --repo owner/repo`
- `cf-ci secrets audit --repo owner/repo`
- `cf-ci secrets diff --env <env> --repo owner/repo`
- `cf-ci check` (not built yet: exits `2`)

Verdict commands (`show --wait`, `run --watch`, `logs --follow`) exit `0` on success, `1` on failure/cancelled/rejected, and `2` when no verdict is available (waiting for a person, skipped, or API unreachable).

## Console page

`GET /` serves a single-document web console (`@cf-ci/console`) under a strict Content-Security-Policy (`default-src 'none'`, SHA-256-hashed script and style, `connect-src 'self'`). Views are `#/runs`, `#/run/<id>`, `#/dispatch`, `#/schedules`, `#/caches`, `#/stats`, and `#/audit`.

`#/run/<id>` shows run total `costUsd`, end-to-end timeline deltas (`delivered -> queued -> start -> claim -> finish -> publish`, `bootMs`), per-job CPU ms / peak memory / cost / `sizeAdvice`, per-step CPU ms, and held-machine controls (release button, preview port button, and interactive diagnostic shell).

The page prompts for the operator token, keeps it in `sessionStorage` for that browser tab only, and sends it in `Authorization: Bearer`. Built, not yet proven on real machines.

## Machine sizes

`packages/server/src/run.ts` (`SIZES`) picks the smallest Cloudflare Container size that meets a job's `cpu`, `memoryMiB`, and `diskMiB`:

| Size | vCPU | Memory (MiB) | Disk (MiB) |
| --- | --- | --- | --- |
| `standard-1` | 0.5 | 4096 | 8,000 |
| `standard-2` | 1 | 6144 | 12,000 |
| `standard-3` | 2 | 8192 | 16,000 |
| `standard-4` | 4 | 12,288 | 20,000 |

`maxMachines` in `controlPlane(...)` caps total concurrent containers across all sizes.

## Caches, storage limits, and cleanup

- **File and Turborepo caches**: stored in R2 under `cache/<repo>/...` and `turbo/<repo>/...`. Once a day per repository, `Hub` sums their sizes and deletes the oldest-touched objects (`max(uploadedAt, lastUsedAt)`) until total usage is at or below `CF_CI_CACHE_LIMIT_GB` (default 10 GiB). Anything touched within the last hour is skipped. `cacheuse` records outlive deleted R2 objects for 60 days before cleanup.
- **How an archive is transferred**: a download is fetched in 4-32 parts at once, each checked against its own range and asked for again if it breaks or stalls. File caches, disks, and workspace archives unpack as their parts arrive, into a folder beside the target; the sha256 of every byte is checked when the last part lands, and only then is the tree renamed into place, so a corrupted or truncated download leaves the folder empty instead of half-restored. Cache saves pack archives in memory, alias unchanged exact keys without re-uploading, and upload only incremental delta layers on prefix-matched hits. A part's bytes wait in memory only until every earlier part has been written, and the window of them is sized from `MemAvailable` (a quarter of it, at most 128 MiB per restore), so a busy small machine buffers fewer parts instead of failing.
- **Disks (`Disk.make`)**: stored under `disk/<repo>/<name>/...` with compare-and-set generations in `Hub`. Only a passing, protected, non-`Once` job saves a new generation. Promoting generation `N+1` keeps `N` as `prev` (so in-flight jobs still finish downloading `N`) and deletes `N-1` from R2. Disks are also baked into start snapshots at most once every 3 minutes per disk set and size.
- **Container snapshots**: Cloudflare expires snapshots 30 days after their last restore and provides no API to delete snapshots early. `Hub` stops offering base and toolchain snapshots after 25 days idle (`BASE_IDLE_MILLIS`) and marks any snapshot that fails to restore as `expired` (`snapshotGone`).
- **Artifacts and multipart uploads**: `deploy/alchemy.run.ts` configures R2 lifecycle rules that delete objects under `artifact/` after 14 days and abort incomplete multipart uploads after 1 day.
- **Durable Object SQLite retention**: `Attempt` deletes all its storage 30 days after ending (`KEEP_MILLIS`). `Hub` prunes finished deliveries and dispatches after 14 days, closed PR rows after 30 days, early-start records after 7 days, hook rows after 1 day, and cache stats after 30 days.

## Updating

1. Run `pnpm build` if `@cf-ci/runner` or `@cf-ci/console` changed.
2. Deploy with `deploy/al.sh deploy --stage <stage> --yes`.

`deploy/alchemy.run.ts` sets `codeUpdateStrategy` to deferred with a 30-second max delay, so the previous Worker version may serve for up to 30 seconds after deploy. Running containers stay alive across deploys; when an `Attempt` Durable Object wakes up, it re-arms egress interception and restarts its container monitor. If `packages/server/src/toolchain.ts` or `CF_CI_TOOLCHAIN_APT` changed, warm the new toolchain snapshots with `POST /api/warm`.

### Back everything up before you need it

`.secrets/` holds the install's keys, and some of them cannot be re-derived:

- `CF_CI_VAULT_KEK` wraps every stored Vault secret. Losing it makes those secrets unreadable, permanently.
- `CF_CI_SIGNING_KEY` and `CF_CI_OPERATOR_TOKEN` can be rotated by writing new values and redeploying; outstanding signed URLs and CLI logins break until they pick the new ones up.
- A GitHub App private key can be regenerated in the App's settings; a PAT can be reissued.

Copy `.secrets/` (mode `600`) to wherever you keep private backups. It is
git-ignored; never commit it.

### Uninstall

```bash
export CF_CI_PUBLIC_URL=https://ci.example.com CF_CI_REPOSITORIES=owner/repo
CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN_FILE=... deploy/al.sh destroy --stage <stage> --yes
```

This deletes the Worker, the R2 bucket `cf-ci-<stage>`, the container class
and their local Alchemy state. If the bucket still holds objects, empty it
in the Cloudflare dashboard (R2 → the bucket) and re-run. Remove the
repository webhook in each GitHub repo's Settings → Webhooks afterwards.

### Publishing the npm package

Users install one package: `@rijudevx/cf-ci` on npm (the bare `cf-ci` name is blocked by the registry's staging uniqueness check, while the scoped name stages fine). It bundles the workspace
packages `plan`, `api`, `vault`, `pipeline` and `cli` — which stay
`@cf-ci/*` and private inside the monorepo — as subpaths (`@rijudevx/cf-ci/pipeline`,
`@rijudevx/cf-ci/plan`, `@rijudevx/cf-ci/api`, `@rijudevx/cf-ci/vault`) plus the `cf-ci` bin. The server
evaluator resolves the same `@rijudevx/cf-ci/pipeline` and `cf-ci/plan` specifiers
to `@cf-ci/pipeline` and `@cf-ci/plan` in its home (see `SHARED` in
`packages/runner/src/bundle.ts`), so one import works in the user's editor
and on the server.

```bash
pnpm build:cf-ci           # build the five dist folders, assemble packages/cf-ci/dist
pnpm publish:cf-ci         # build, then pnpm publish --filter @rijudevx/cf-ci --access public
npm login                  # once, on the machine that publishes
```

`scripts/build-cf-ci-package.mjs` copies each built `dist/` into
`packages/cf-ci/dist/<name>/` and rewrites cross-package imports to relative
paths between those folders. Bump `packages/cf-ci/package.json` (and the
five internal versions with it) per release and tag it. A dry run
(`pnpm publish --filter @rijudevx/cf-ci --access public --dry-run --no-git-checks`)
verifies the tarball without an npm login.

## Troubleshooting

When a job is stuck waiting or fails before starting, inspect its `reason` in the console, `cf-ci show <run-id>`, or `GET /api/runs/<id>`. Common reasons:

- **`the toolchain disk is being built`**: the install's toolchain snapshot for that size is still building or priming. Check `GET /api/caches` or run `POST /api/warm?size=<size>&retry=1` to retry a failed build.
- **`<size> machines are resting until <time>: Cloudflare had none`**: Cloudflare refused a container start (`capacity` or `rate-limited`). That size rests with backoff from 2 seconds up to 60 seconds; the next successful launch clears it.
- **`waiting for the workspace of <job>`**: the job has `from:` and waits until the producer uploads its workspace archive or finishes its workspace snapshot after reporting.
- **`all <maxMachines> machines are in use`**: the install reached `maxMachines`. The job joins the repository `Hub`'s machine queue, and its reason reads `waiting for capacity: position 3 of 7`; the Hub offers the first waiters by order as jobs end, and a run that hears nothing still asks again after 10 seconds.
- **`needs approval by ...` / `waits until ...` / `lock`**: a `Job.once` deploy or fork PR is waiting on GitHub Environment reviewers, a wait timer, an exclusive lock, or `unknown` deploy resolution (`cf-ci resolve`).

For deeper inspection of a single machine launch, call `GET /api/attempts/<attempt-id>/times` to see `startedAt`, `claimedAt`, `firstStepAt`, `endedAt`, `trace`, and recent `note` entries, or tail Worker logs with `deploy/logs.sh`.
