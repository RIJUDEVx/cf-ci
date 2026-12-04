#!/bin/bash
# logs.sh <attempt>: prints an attempt's log.
cd "$(dirname "$0")"; ./api.sh "/api/attempts/$(jq -rn --arg a "$1" '$a|@uri')/events" | jq -rj '.events[].text'
