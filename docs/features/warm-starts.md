# Warm starts

A base is a snapshot of the machine after a job's setup steps. `Base.make("deps", { key, steps })`
with a content-derived key such as `Expr.filesHash("pnpm-lock.yaml")` means a pull request hits the
same snapshot as main instead of reinstalling. On a miss the job runs the steps while a builder
bakes the snapshot (`packages/server/src/hub.ts:1776-1805,1932-1939`).

Every job also starts from an install-wide toolchain snapshot, primed per machine size
(`packages/server/src/toolchain.ts:12-15`, `hub.ts:2280-2296`).

Measured: first restore of a prepared disk 42.6 s, later restores 0.12–0.30 s with a ~0.4 s no-op
install; job start to first user step about 2 s on a base hit (`bench/speed.md:13-14,44`). Warmth
is per host and per size — a different size can cost ~29 s the first time (`bench/speed.md:26`).

Do not put branch-specific values in base steps: network, env, service references and the image are
folded into base identity (`packages/server/src/run.ts:700-720`). Put them in the job's environment.
