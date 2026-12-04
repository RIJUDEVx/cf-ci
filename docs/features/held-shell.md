# Held jobs and shell

A job with `holdOnFailure: true` keeps its failed container alive for inspection. The operator can
then run a command inside it through `/api/attempts/:id/shell` or `cf-ci shell <attempt> <command>`
(`packages/server/src/api.ts`, `packages/cli/src/cli.ts`), and open a preview URL with `previewPort`
(`/preview/<attempt>/`). `/api/attempts/:id/release` ends the hold.

Approvals for fork pull requests are a separate gate: `cf-ci approve` resolves a run that is
`needs-approval`. Both the hold and the approval are recorded in the audit log.
