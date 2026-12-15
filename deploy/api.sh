#!/bin/bash
# api.sh <path> [curl args]: calls the operator API with the local token, which is never printed.
cd "$(dirname "$0")/.."; f=.secrets/app.env; [ -f $f ] || f=.secrets/placeholder.env; [ -f $f ] && . $f; [ -f .secrets/token.env ] && . .secrets/token.env
p=$1; shift; curl -s -m 60 -H @<(printf 'Authorization: Bearer %s' "$CF_CI_OPERATOR_TOKEN") "${CF_CI_PUBLIC_URL:?}$p" "$@"; echo
