# Network egress

A job has no outbound network unless it asks for one. `Network.open`, `Network.registries` or
`Network.hosts(...)` narrow what is reachable; fork jobs are limited to package registries
(`packages/server/src/policy.ts:23-49,91`, `docs/pipelines.md`).

The egress gateway intercepts outbound HTTP and HTTPS and allows read-only GET/HEAD to two Debian
apt hosts (`deb.debian.org`, `security.debian.org`) under `Network.registries`
(`policy.ts:14-22`, `packages/server/src/worker.ts:168-196`). Custom mirrors need explicit hosts.

cf-ci does not offer a static source IP: traffic leaves through Cloudflare's network. If a target
requires IP allowlisting, allow Cloudflare's egress ranges rather than a single address.
