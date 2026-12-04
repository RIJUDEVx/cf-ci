# Size advice

`recommendMachineSize` (`packages/server/src/hub.ts:259-296`) needs at least three samples. It
suggests a larger size when p95 CPU or memory is above 85%, and a smaller one when both fit under
65% of the next smaller size. Samples are kept for 30 days (`hub.ts:2143-2156`).

The advice appears on each run in the console, in `cf-ci stats`, and as a PR-ready table from
`cf-ci resize`. It is advice only: nothing changes a job's declared `machine` automatically.
Forecasts of savings are estimates from the recorded samples, not a new measurement.
