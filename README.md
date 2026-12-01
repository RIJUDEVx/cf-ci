# cf-ci

> Early and experimental: expect breaking changes, and do not give it production credentials yet.

Self-hosted CI on Cloudflare, authored in Effect TypeScript. Pipelines live in your repository's `ci/` folder; the control plane is one Worker, three Durable Object classes and one R2 bucket. No Docker and no image push.

## Why it is fast
- **Base**: a machine's whole disk after your setup steps, snapshotted once per key. Later jobs start on it (about 0.1 s in Singapore); a changed lockfile starts from the previous base.
- **Reuse**: a job whose inputs already passed is not started at all.
- **Remote cache**: Turborepo's protocol, with nothing to configure.
- **Verdict first**: results are reported before caches are saved.

Measurements: [docs/speed.md](docs/speed.md). Design: [docs/synthesis.md](docs/synthesis.md).

## Status
Works (run for real on a test repo): push and pull request triggers, checks, live logs, shell and Effect steps, dynamic matrix, conditions, retries, timeouts, cancel, re-run, bases, reuse, Turborepo cache, file caches, artifact upload, network off by default.
Not yet: artifact download, services, `Job.compute`, workspaces, OCI images, schedules, manual dispatch, secrets, deploys (`Job.once`), platforms other than Cloudflare. Most are refused on the check, with file and line; an artifact download fails at its step; schedules and manual triggers do not fire.

## Layout
`packages/plan` contract · `pipeline` authoring · `run` scheduler · `runner` in the machine · `github` · `blobs` caches · `server` control plane · `api`, `console`, `cli` · `deploy` this install's stack.

## Deploy
1. `pnpm install && pnpm build`
2. `node tooling/create-app.mjs <public url> <app name> [org]`, then install the App on the repositories you want
3. `export CF_CI_PUBLIC_URL=https://… CF_CI_REPOSITORIES=owner/name,owner/name`
4. `CLOUDFLARE_ACCOUNT_ID=… CLOUDFLARE_API_TOKEN_FILE=… deploy/al.sh deploy --stage dev --yes`
5. `tooling/api.sh "/api/warm?size=standard-2&size=standard-3&size=standard-4" -X POST` until every size is `true`

After a deploy the old version keeps serving for a few minutes, and calls can hang for up to a minute while it is replaced.

`pnpm check` type-checks and tests.

MIT licensed.
