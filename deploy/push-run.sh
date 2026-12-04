#!/bin/bash
# push-run.sh <repo dir> <pipeline>: pushes and waits for the new run of that pipeline, then prints it.
here=$(cd "$(dirname "$0")"; pwd); cd "$1"; old=$("$here/api.sh" /api/runs | jq -r --arg p "$2" '[.runs[]|select(.pipeline==$p)][0].id'); git push -q 2>&1 | tail -1
for i in $(seq 150); do sleep 2; R=$("$here/api.sh" /api/runs | jq -r --arg p "$2" '[.runs[]|select(.pipeline==$p)][0]|"\(.id) \(.status)"'); case "$R" in "$old "*|*running|*queued) ;; *) break;; esac; done; echo "$R" | cut -d' ' -f1
