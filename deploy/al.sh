#!/bin/bash
# al.sh <alchemy args>. Credentials are read for this one command only and never printed.
set -euo pipefail
cd "$(dirname "$0")"
_env_github_token="${GITHUB_TOKEN:-}"
_env_github_webhook_secret="${GITHUB_WEBHOOK_SECRET:-}"
[ -f ../.secrets/app.env ] || [ -f ../.secrets/placeholder.env ] || { mkdir -p -m 700 ../.secrets; umask 077; printf 'GITHUB_APP_ID=0\nGITHUB_APP_KEY_B64=%s\nGITHUB_WEBHOOK_SECRET=%s\nCF_CI_SIGNING_KEY=%s\nCF_CI_OPERATOR_TOKEN=%s\n' "$(printf placeholder | base64)" "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > ../.secrets/placeholder.env; }
set -a; if [ -f ../.secrets/app.env ]; then . ../.secrets/app.env; else . ../.secrets/placeholder.env; fi; [ -f ../.secrets/token.env ] && . ../.secrets/token.env; set +a
[ -n "$_env_github_token" ] && export GITHUB_TOKEN="$_env_github_token"
[ -n "$_env_github_webhook_secret" ] && export GITHUB_WEBHOOK_SECRET="$_env_github_webhook_secret"
if [ -z "${CF_CI_VAULT_KEK:-}" ]; then # installs older than the vault; kept, because losing it loses every stored secret
  CF_CI_VAULT_KEK="$(openssl rand -base64 32)"; export CF_CI_VAULT_KEK
  f=../.secrets/app.env; [ -f $f ] || f=../.secrets/placeholder.env; printf '\nCF_CI_VAULT_KEK=%s\n' "$CF_CI_VAULT_KEK" >> $f
fi
export GITHUB_APP_KEY="$(printf '%s' "${GITHUB_APP_KEY_B64:-}" | base64 -d)"; unset GITHUB_APP_KEY_B64
export CF_CI_STAGE="${CF_CI_STAGE:-dev}" CF_CI_PUBLIC_URL="${CF_CI_PUBLIC_URL:?set it to the Worker URL}"
export CI=true CLOUDFLARE_ACCOUNT_ID="${CLOUDFLARE_ACCOUNT_ID:?}" CLOUDFLARE_API_TOKEN="$(cat "${CLOUDFLARE_API_TOKEN_FILE:?}")"
exec pnpm exec alchemy "$@" --no-input
