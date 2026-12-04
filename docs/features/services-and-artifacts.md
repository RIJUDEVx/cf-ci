# Services and artifacts

A job can declare OCI services (`Service.oci`) that the runner starts beside the steps, and can
publish or fetch named artifacts with `ArtifactPut` / `ArtifactGet` steps (`packages/pipeline/src/index.ts`,
`packages/runner/src/steps.ts`). Service images are restricted by trust: fork and member jobs may
pull only from the public image registry allow-list (`packages/server/src/policy.ts:23-49,91`).

Artifacts are stored in R2 with presigned PUT/GET URLs and a 14-day lifecycle; list and download
them through `GET /api/runs/:id/artifacts` and `GET /api/artifacts`
(`packages/server/src/api.ts:65-66`, `packages/runner/src/steps.ts`).

Caches, disks and workspaces are separate mechanisms: they restore a prepared path or filesystem,
whereas artifacts are explicit named outputs a later job requests.
