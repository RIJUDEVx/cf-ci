# GitHub App setup

`deploy/create-app.mjs` creates the GitHub App and `deploy/gh-app.mjs` prints or updates its
credentials; both are one-time operator commands documented in `deploy/README.md`. The App's
installation token is minted per request and scoped to the repository and grant
(`packages/github/src/client.ts:263-340`), so a job's GitHub token never carries more permission
than its declaration.

The webhook route verifies the signature before creating a delivery
(`packages/github/src/webhook.ts:25-49`), and deliveries are deduplicated by repository, commit and
pipeline. Webhook secrets live in `.secrets` and are never printed by the CLI.
