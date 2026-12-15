#!/bin/bash
# Run the whole cf-ci stack locally with Alchemy's emulation: the Worker in
# workerd, Durable Objects and the R2 bucket emulated, job containers via
# Docker. No Cloudflare account is needed; nothing is deployed.
#
#   pnpm install && pnpm build   # once
#   deploy/local.sh              # console + API at http://localhost:1337
#
# The operator token is printed from .secrets/placeholder.env (generated on
# first run). Docker must be running for job containers. Real repository
# clones still need a GitHub token: put GITHUB_TOKEN in .secrets/token.env.
set -euo pipefail
cd "$(dirname "$0")"

if ! docker info >/dev/null 2>&1; then
  echo "warning: Docker is not running; the console and API will work, but job containers will fail to start" >&2
fi

export CF_CI_STAGE="${CF_CI_STAGE:-local}"
export CF_CI_PUBLIC_URL="${CF_CI_PUBLIC_URL:-http://localhost:1337}"
export CF_CI_REPOSITORIES="${CF_CI_REPOSITORIES:-owner/repo}"
export CLOUDFLARE_ACCOUNT_ID="${CLOUDFLARE_ACCOUNT_ID:-local}"
# Alchemy's local providers never call the Cloudflare API, but al.sh insists
# on a token file existing. The placeholder secrets file (created by al.sh on
# first run, before it reads this) is a fine stand-in locally.
export CLOUDFLARE_API_TOKEN_FILE="${CLOUDFLARE_API_TOKEN_FILE:-$PWD/../.secrets/placeholder.env}"

exec ./al.sh dev --stage local "$@"
