#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo "Usage: $0 cold|cached" >&2
}

if [ $# -ne 1 ]; then
  usage
  exit 1
fi

mode="$1"
case "$mode" in
  cold|cached) ;;
  -h|--help)
    usage
    exit 0
    ;;
  *)
    echo "Unknown mode: $mode" >&2
    usage
    exit 1
    ;;
esac

if ! command -v docker >/dev/null 2>&1; then
  echo "docker is required" >&2
  exit 1
fi

if ! command -v jq >/dev/null 2>&1; then
  echo "jq is required" >&2
  exit 1
fi

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
docker_dir="$script_dir/../runnersbench/docker"

if [ ! -d "$docker_dir" ]; then
  echo "Missing directory: $docker_dir" >&2
  exit 1
fi

tmp_dir=$(mktemp -d)
cleanup() {
  rm -rf "$tmp_dir"
}
trap cleanup EXIT

now_ns() {
  local ns
  ns=$(date +%s%N 2>/dev/null || true)
  case "$ns" in
    ''|*[!0-9]*)
      if command -v python3 >/dev/null 2>&1; then
        python3 -c 'import time; print(int(time.time() * 1_000_000_000))'
      else
        echo $(( $(date +%s) * 1000000000 ))
      fi
      ;;
    *)
      echo "$ns"
      ;;
  esac
}

elapsed_sec() {
  awk -v t0="$1" -v t1="$2" 'BEGIN { printf "%.3f", (t1 - t0) / 1000000000 }'
}

log_file="$tmp_dir/build.log"

if [ "$mode" = "cold" ]; then
  t0=$(now_ns)
  if ! docker buildx build --no-cache --progress=plain "$docker_dir" >"$log_file" 2>&1; then
    cat "$log_file" >&2
    exit 1
  fi
  t1=$(now_ns)
  secs=$(elapsed_sec "$t0" "$t1")
  jq -n --argjson cold_seconds "$secs" '{ cold_seconds: $cold_seconds }'
else
  ctx_dir="$tmp_dir/ctx"
  cp -a "$docker_dir" "$ctx_dir"
  printf '\n// cached build %s\n' "$(now_ns)" >> "$ctx_dir/src/App.tsx"

  t0=$(now_ns)
  if ! docker buildx build --progress=plain "$ctx_dir" >"$log_file" 2>&1; then
    cat "$log_file" >&2
    exit 1
  fi
  t1=$(now_ns)
  secs=$(elapsed_sec "$t0" "$t1")

  step_id=$(awk '/RUN npm ci/ { print $1; exit }' "$log_file")
  npm_ci_cached=false
  if [ -n "$step_id" ] && grep -qE "^${step_id}[[:space:]]+CACHED" "$log_file"; then
    npm_ci_cached=true
  fi

  jq -n \
    --argjson cached_seconds "$secs" \
    --argjson npm_ci_cached "$npm_ci_cached" \
    '{ cached_seconds: $cached_seconds, npm_ci_cached: $npm_ci_cached }'
fi
