# CLI

`cf-ci` commands, grouped by what they do:

- **Trigger and inspect**: `run`, `show`, `runs`, `logs`, `cancel`, `rerun`, `approve`, `resolve`.
- **Operate**: `dispatch`, `caches`, `schedules`, `stats`, `resize`, `audit`.
- **Debug**: `release`, `shell`.
- **Secrets**: `secrets set|list|rm|audit|diff`.
- `cf-ci check` exists but deliberately reports that local bundling is not built.

Every command reads `CF_CI_URL` and `CF_CI_TOKEN`; see `packages/cli/src/config.ts:14-20`.
`--repo` is the flag on `run`; other repository-scoped commands use `--repository`. Commands that
finally decide a verdict exit 0 on success, 1 on failure and 2 when there is no verdict.
