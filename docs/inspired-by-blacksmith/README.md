# Inspired by Blacksmith docs

These pages follow the structure and topics of the [Blacksmith documentation](https://docs.blacksmith.sh/),
but describe **cf-ci**. They are a map of what we already have, what is still missing, and where to
change it. The original pages are linked from each one; the wording here is ours, not a copy.

| Blacksmith page | cf-ci page |
| --- | --- |
| [Unlimited concurrency](https://docs.blacksmith.sh/blacksmith-runners/concurrency) | [Concurrency](concurrency.md) |
| [Right-sizing](https://docs.blacksmith.sh/blacksmith-runners/rightsizing) | [Right-sizing](rightsizing.md) |
| [Sticky Disks](https://docs.blacksmith.sh/blacksmith-caching/dependencies-sticky-disks) | [Sticky disks](sticky-disks.md) |
| [Machine definitions](https://docs.blacksmith.sh/blacksmith-caching/machine-definitions) | [Machine definitions](machine-definitions.md) |
| [Turborepo Build Caching](https://docs.blacksmith.sh/blacksmith-caching/turborepo-build-caching) | [Build caching](build-caching.md) |
| [Vitest Test Selection](https://docs.blacksmith.sh/blacksmith-selective-execution/vitest) | [Selective execution](selective-execution.md) |
| [Logs](https://docs.blacksmith.sh/blacksmith-cli/logs) | [Logs](logs.md) |
| [Run History](https://docs.blacksmith.sh/blacksmith-observability/history) | [Run history](history.md) |
| [Metrics](https://docs.blacksmith.sh/blacksmith-observability/metrics) | [Metrics](metrics.md) |

Two rules from the Blacksmith pages are worth keeping in mind: a cache or disk job must not be
allowed to poison trusted state, and a limit sized for the average job blocks the peaks. cf-ci
encodes both — one-way scope barriers and a single queue — so "more speed" usually means more
parallel containers or a warmer snapshot, not a looser trust boundary.
