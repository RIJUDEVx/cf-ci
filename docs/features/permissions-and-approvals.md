# Permissions and approvals

Trust comes from two facts: where the **definition** came from and where the **checked-out code**
came from. Both must be protected for the `trusted` scope; a fork on either side is `fork` and
needs approval before it starts (`packages/server/src/policy.ts:53-58,68,80,97,112`).

| Provenance | Cache read | Cache write | Start |
| --- | --- | --- | --- |
| protected definition + protected code | `trusted` | `trusted` | automatic |
| member branch or same-repo PR | `trusted`, `members` | `members` | automatic |
| fork PR | `trusted` | none | needs approval |

The barrier is one-way: protected builds never read the `members` scope, so a pull request cannot
feed them. `Job.once` deploys get no cache at all and are refused for forks. Secrets are opened at
the gateway from the job's declared grants; a fork never sees a protected environment secret.
Required reviewers and fork approvals are covered in `packages/server/test/approval-flow.test.ts`.
