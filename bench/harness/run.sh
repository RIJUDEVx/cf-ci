#!/usr/bin/env bash
# Runs the vendored runnersbench suite (bench/runnersbench/run.py) on this machine.
# The cf-ci adapter only adds Python bootstrap and the argument names our pipelines use.
set -uo pipefail

usage() {
  echo "Usage: $0 --output FILE [--workdir DIR] [--cache-result FILE]" >&2
}

output_file=""
workdir=""
cache_result=""

while [ $# -gt 0 ]; do
  case "$1" in
    --output|--out)
      output_file="${2:-}"; shift 2 ;;
    --output=*|--out=*)
      output_file="${1#*=}"; shift ;;
    --workdir)
      workdir="${2:-}"; shift 2 ;;
    --workdir=*)
      workdir="${1#*=}"; shift ;;
    --cache-result)
      cache_result="${2:-}"; shift 2 ;;
    --cache-result=*)
      cache_result="${1#*=}"; shift ;;
    -h|--help)
      usage; exit 0 ;;
    *)
      echo "Unknown argument: $1" >&2; usage; exit 1 ;;
  esac
done

if [ -z "$output_file" ]; then
  echo "--output FILE is required" >&2
  usage
  exit 1
fi

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
runner="$here/../runnersbench/run.py"
if [ ! -f "$runner" ]; then
  echo "Missing $runner; re-copy it from github.com/lockyer-labs/runnersbench" >&2
  exit 1
fi

if ! command -v python3 >/dev/null 2>&1; then
  echo "python3 is required; installing it (add python3 to CF_CI_TOOLCHAIN_APT to avoid this)" >&2
  if [ "$(id -u)" -eq 0 ]; then
    apt-get update -qq && apt-get install -y -qq python3
  elif command -v sudo >/dev/null 2>&1; then
    sudo apt-get update -qq && sudo apt-get install -y -qq python3
  else
    echo "python3 is missing and cannot be installed" >&2
    exit 1
  fi
fi

args=(--output "$output_file")
[ -n "$workdir" ] && args+=(--workdir "$workdir")
[ -n "$cache_result" ] && args+=(--cache-result "$cache_result")

exec python3 "$runner" "${args[@]}"
