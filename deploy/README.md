# Deploy

Everything about running this install: the Cloudflare stack, one-time setup, and the operator commands.

## Stack

| File | Purpose |
| --- | --- |
| `alchemy.run.ts` | Provisions one `CfCi` stack per stage: container policy, R2 bucket, Worker, Durable Objects. |
| `src/worker.ts` | Worker entry: `controlPlane(...)` wiring for this install. |
| `al.sh <alchemy args>` | Deploy entrypoint. Reads `.secrets/app.env` (or `.secrets/placeholder.env` + `.secrets/token.env` / `GITHUB_TOKEN`), generates missing keys, runs Alchemy non-interactively. |
| `local.sh` | Runs the same stack locally via Alchemy emulation (`al.sh dev`): Worker in workerd, emulated Durable Objects and R2, job containers via Docker. No Cloudflare account needed. |
| `install.mjs [--dry-run]` | Experimental installer wizard: preflight checks, questions (Cloudflare account/token, GitHub auth, repositories, public URL, stage), then build → deploy → warm → webhook → smoke run. `--dry-run` prints the plan and changes nothing. |

```sh
CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN_FILE=... ./deploy/al.sh deploy --stage dev --yes
```

## Setup

| File | Purpose |
| --- | --- |
| `create-app.mjs <url> <name> [org] [--deployments]` | One-time GitHub App manifest flow; writes `.secrets/app.env` (mode 600). |
| `gh-app.mjs [app|installations]` | Inspects the App's permissions, events, and installations. |

```sh
node deploy/create-app.mjs https://ci.example.com my-cf-ci
```

## Operator

Run these from the repository root after a deploy.

| File | Purpose |
| --- | --- |
| `api.sh <path> [curl args]` | Calls the operator API with the local token. |
| `logs.sh <attempt>` | Prints one attempt's log. |
| `last-run.sh [run-id]` | Prints the latest (or named) run, its jobs, and step timings. |
| `push-run.sh <repo> <pipeline>` | Pushes a repo and waits for its new run of that pipeline. |
| `push-time.sh <dir>` | Pushes a repo and prints when each check appears and ends. |
| `wait-deploy.sh` | Waits until the deployed Worker serves the locally built runner. |

```sh
./deploy/api.sh "/api/warm?size=standard-2&size=standard-3&size=standard-4" -X POST
```

The asset bundle that the Worker serves is built by `packages/server/scripts/build-assets.mjs` (`pnpm build`).
