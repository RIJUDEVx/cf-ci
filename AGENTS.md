# cf-ci

Self-hosted CI on Cloudflare, authored in Effect 4 TypeScript. Objective, in order: correct, fast, proper caching.
Design: `docs/design/synthesis.md` (decisions), `docs/design/rationale.md` (crash table, trust rules), `docs/design/reference/sketch.ts` (API).
Where `packages/plan/src` and the sketch differ, `packages/plan/src` wins. It is the frozen contract: report a needed
change, do not edit it.

Where the time goes (measured on a large monorepo): the gate runs 2-52 s; setup around it is ~60 s (install 23-25, cache
save 12-14, browser 11-31, checkout 7). So: warm disks (`base`), reuse of finished work (`reuse`), build-tool remote
cache, no walk of a file tree to make a key, upload after the verdict rather than before it.

Rules
- Effect 4 (`effect` 4.1.7). Read the installed typings in node_modules/effect rather than remembering v3.
- No `any`, no `as never` outside the authoring Proxy, no ts-ignore, no lint disables. Erasable TypeScript only, `.ts` imports.
- Pure modules stay pure: no clock, random or I/O in `plan` and `run`.
- Tests: first list the ways the code can fail silently or destructively; test those. No tests that mirror the code, no mocks of our own modules.
- No new dependencies. Only edit the package you were given. Do not commit, push, deploy, or touch any cloud account.
- `pnpm check-types` and `pnpm test` at the root must pass before you finish.
