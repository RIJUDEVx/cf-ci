# Triggers and schedules

A pipeline declares what starts it: `Trigger.push`, `Trigger.pullRequest`, `Trigger.manual`,
`Trigger.mergeGroup` or a cron schedule (`packages/pipeline/src/index.ts`). Manual runs can also be
dispatched with `cf-ci run <pipeline> --repo owner/name`.

For a branch with an open pull request, a harmless pipeline can start on the **push** webhook and
let the pull_request event only confirm the run's facts; this saves about 2–4 s
(`packages/server/src/intent.ts:58-69`, `config.ts:29-30`, `docs/roadmap.md:35`). The early result is
not accepted until the event has confirmed it.

Armed schedules are listed with `cf-ci schedules` and in `GET /api/schedules`. Delivery ordering is
handled in the repository Hub: one ref or pull request stays in order, others run together, and a
delivery left running by a crash returns to new.
