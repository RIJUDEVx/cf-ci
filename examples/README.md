# Examples

Copy one `ci/` folder into the root of your repository, adjust the commands
to your project, and push. cf-ci evaluates `ci/index.ts` on every commit.

- [node-pnpm](node-pnpm/ci/index.ts) — reusable dependency base, lint + typecheck in parallel, sharded tests with JUnit timing, then build.
- [python-uv](python-uv/ci/index.ts) — `uv sync --frozen` into a base keyed on `uv.lock`, then ruff, mypy and pytest.
- [go](go/ci/index.ts) — `go mod download` base keyed on `go.sum`, then vet, test and build.

These files are covered by `packages/pipeline/test/examples.test.ts`, which
evaluates each one to a plan, so they cannot drift from the API silently.

To typecheck `ci/index.ts` in your own repo, install the authoring package:

```bash
pnpm add -D @rijudevx/cf-ci effect
```

Then point your editor (or `tsc`) at `ci/index.ts`. The package ships its
types as TypeScript source, so your tsconfig needs
`"allowImportingTsExtensions": true` for editor checking. The cf-ci server
provides the same modules when it evaluates the pipeline, so the package is
not needed at runtime beyond your editor and CI checks.
