# Checkout packs

The control plane fetches a depth-1 pack for a commit **while the container boots**, stores it in
R2, and signs a `get` URL into the claim (`packages/server/src/checkout-pack.ts:30-55`,
`packages/server/src/run.ts:510-526,614-637`). The runner verifies the digest, imports the pack
and checks out the commit (`packages/runner/src/checkout.ts:129-163`). It falls back to a bounded
`git fetch` if the pack misses the 700 ms deadline or fails.

Measured: checkout went from a median of 815 ms (p90 1.2 s) to ~100–120 ms, roughly 7×
(`docs/roadmap.md:37`). The remaining cost is process spawning, not transfer: the packs in these
measurements were 0.1 MiB. Workspaces skip checkout entirely (`docs/features/bases-and-images.md`).
