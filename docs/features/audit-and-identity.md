# Audit and job identity

Each job receives a short-lived OIDC token through `JobContext.oidcToken`, with
`/.well-known/openid-configuration` and `/.well-known/jwks.json` served by the control plane
(`packages/server/src/worker.ts`). A job can use it to authenticate to a deployment target without
a long-lived secret.

Operator-visible actions are written to the audit log and readable at `GET /api/audit` or with
`cf-ci audit` (`packages/server/src/audit.ts`, `packages/cli/src/cli.ts`). Notifications can be
sent to a webhook on verdicts (`packages/server/src/notify.ts`).

Secrets are opened by the gateway from the job's declared grants, never from the repository files;
a fork never receives a protected environment secret (`packages/server/src/policy.ts:56-58`).
