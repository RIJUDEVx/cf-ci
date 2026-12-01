# Design decisions

## Decision
Base: candidate A (pipeline as data). Files here: usage.md, sketch.ts, rationale.md, amended by the changes below. Candidate B is kept in candidate-b/.

Why A: the control plane never runs user code; crash behaviour has one exact line (the claim); the sandbox seam is four calls; step bodies are real Effect programs; no process reattach is needed. sketch.ts typechecks under effect 4.1.5 (re-run independently, exit 0).

Why not B: it was asked for a durable program but froze a graph too, so it kept the engine's replay cost and lost its expressiveness. Step bodies are strings, pipelines are plain objects with `${{ }}` strings, and the install imports user pipelines into the control plane: against decisions 3 and 4. Its crash story depends on reattaching to a process, the unproven fact. sketch.ts does not typecheck (Effect v3 names).

From B: publish the job list to GitHub before a machine starts, as an option (`checks: "pipeline" | "job"`); explicit "run this fork" approval.

## Changes to A
1. Images: a pool uses the platform's native images first (declared in the pool). Unpacking any OCI image into a root filesystem is a later feature behind Spike 1, not stage A.
2. Effect step programs move into stage A: they are the point of the product.
3. Two adapters before the seam is frozen: Cloudflare, then Modal. Then E2B, Archil, Daytona, Boat, AWS. Rivet last: no Rivet sandbox in beta.87, and it cannot run Linux images.
4. Unknown GitHub protection rule kinds fail closed.
5. Trigger.deployment uses the deployment that fired it; `Job.once` must not create a second one.

## Found while reviewing
- Apps that cut straight to prod (no QA stage, not npm) make the release commit locally and push it only after the deploy succeeds. GitHub cannot create a Deployment for a commit it does not have, so those apps need a flow change.
- Verified in beta.87: durable_object containers, exec/snapshot/interception, SandboxAgent, Modal headerReplacements, E2B rules, Archil headers, fromApp, makeCallback, Worker `access`.

## Settled
The expression language stays small. Teammates' pull requests use their own pipeline, forks use the base branch's; the operator can change it. Platforms refuse jobs they cannot isolate. Spike 0 (a job survives control-plane deploys and restarts) passed.

## Refinement (2026-12-01)
Input: a production monorepo's CI and deploy workflows written as plans (reference/paper-test.ts; compiles with sketch.ts under effect 4.1.5, including three misuse cases that must not compile; nothing was run).

Also decided:
- Workers + R2 cannot run the jobs (no child processes, 128 MB, 5 min CPU, no shared disk). Sharding does not pool memory. unkernel in a Worker is rejected.
- Adopted: `Job.compute`, a small Effect program in a Worker isolate apart from the control plane. Eligibility is a type: its requirements must be a subset of ComputeServices. It removes the weakest point of candidate A (a machine started to compute one boolean). No secrets.
- Adopted: prebuilt layers in R2, whole-layer objects with edge caching, never one request per block. This is the existing workspace tarball plus a shared base layer per lockfile.

From the paper test (what A could not say before):
1. Pull request title, labels, draft: added to Event. Absent on other events.
2. Docs-only: filesChanged gained `except`.
3. Deploy of a tag: checkout gained `ref`. Security: policy judged only where the DEFINITION came from; now also where the CODE came from. Secrets need both.
4. All jobs skipped turned the required check green. Now fails unless whenNothingRuns: "pass".
5. A deployment-triggered run had no access to its environment or id: added to Event.
6. Release tags need a git push: the git proxy honours a granted contents: write for protected Job.once only.
7. Image builds need Docker: nestedContainers on the job, matched against the platform.
8. `pool` and `environment` cannot depend on run-time inputs, so each app and stage is its own job with a condition. Nine targets; acceptable, and the plan shows all of them.
9. Today's deploy is one job that gates, cuts, deploys and tags. It must split into a restartable gate and a run-once ship; tagging after the deploy stays inside ship.
10. Conditions fail closed: if the verdict job fails, neither gate nor ship runs.
Not expressible and not added: reusing a job result by git tree as a built-in. Job.compute covers it.

## Added tests
Spike 0 unchanged and first. Spike 3 (before Job.compute is built): an Effect bundle in a WorkerLoader isolate; measure bundle size, start time and CPU; confirm no outbound except granted hosts. If it fails, Job.compute runs in a small sandbox with the same types.

## Stages, revised
A plan, reducer, evaluator, Cloudflare, push/PR, shell AND Effect steps, logs, checks. B matrix, artifacts, caches, R2 layers, services, re-run, cancel, console, CLI, Job.compute. C Modal, then other platforms. D Vault, Job.once, Environments, Deployments.
