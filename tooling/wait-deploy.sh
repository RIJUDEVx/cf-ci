#!/bin/bash
# Waits until the deployed Worker serves the locally built runner.
cd "$(dirname "$0")/.."; d=$(grep -oE 'sha256: "[0-9a-f]{64}"' packages/server/src/generated/assets.ts | head -1 | cut -d'"' -f2)
for i in $(seq 100); do [ "$(curl -s -m 5 -o /dev/null -w '%{http_code}' "${CF_CI_PUBLIC_URL:?}/runner/$d.mjs")" = 200 ] && { echo deployed; exit 0; }; sleep 2; done; echo "not yet"; exit 1
