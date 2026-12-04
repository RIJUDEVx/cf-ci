# Docker layers

A job with `nestedContainers: true` and a disk over `/var/lib/docker` keeps its layer cache between
runs. The cold build downloads the disk; the cached build edits one source file and rebuilds on a
fresh machine (`bench/harness/pipeline.ts:137-175`).

Because the newest disk generation is baked into the start snapshot, a cached Docker job typically
reaches its first step in about 1 s rather than 13 s (`docs/features/disk-generations.md`).
Measured on the heavier v6 test app: cold 16.16 s, cached 7.69 s (`bench/cf-ci.json`). Only a
passing protected job saves a new generation, so a pull request cannot plant Docker layers that
main later restores.
