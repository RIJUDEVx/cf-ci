#!/bin/bash
# push-time.sh <dir>: pushes HEAD and prints when each check appears and ends, from the moment push returns.
cd "$1"; t0=$(python3 -c 'import time;print(time.time())'); git push -q 2>&1 | tail -2; sha=$(git rev-parse HEAD); last=""
repo=$(git remote get-url origin | sed -E 's#.*[:/]([^/]+/[^/]+)(\.git)?$#\1#; s#\.git$##')
for i in $(seq 100); do o=$(gh api repos/$repo/commits/$sha/check-runs --jq '[.check_runs[]|select(.name|startswith("cf-ci /"))|"\(.name)=\(.status)/\(.conclusion)"]|join(" ; ")'); if [ "$o" != "$last" ]; then printf '%6.1fs %s\n' $(python3 -c "import time;print(time.time()-$t0)") "$o"; last=$o; fi; case "$o" in *"=completed"*) break;; esac; sleep 1; done
