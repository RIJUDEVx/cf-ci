#!/usr/bin/env python3
"""Runs the vendored runnersbench PostHog lint/typecheck workloads sharded across containers.

A cf-ci harness adapter: it imports the byte-identical vendored `run.py`, reuses its
`posthog_checkout` and `sh` helpers and pinned tool versions, and splits the source tree's
directories across shards. The tools receive a subset of paths in each container, so the union of
shards covers the same files the vendored workload checks. Upstream is never edited.

Usage:
  posthog_shard.py --mode lint|typecheck --shard 1/3 --output /tmp/posthog.json [--workdir /tmp]
"""
import argparse
import importlib.util
import json
import os
import re
import shutil
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
RUN_PY = HERE.parent / "runnersbench" / "run.py"
_spec = importlib.util.spec_from_file_location("runnersbench", RUN_PY)
rb = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(rb)


PY_EXT = {".py", ".pyi"}
JS_EXT = {".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".mts", ".cts", ".vue"}

def shard_entries(src, extensions):
    """Every source path the tools would see under `ruff check .` / `oxlint --quiet`.

    Subdirectories are split out for balance, but files directly inside a parent directory and
    at the repository root must be listed too, or the union of shards checks less than upstream.
    Non-source files (uv.lock, configs) are filtered by extension so tool config still applies.
    """
    entries = []
    for name in sorted(os.listdir(src)):
        path = os.path.join(src, name)
        if not os.path.isdir(path):
            if Path(name).suffix in extensions:
                entries.append(name)
            continue
        subs = sorted(s for s in os.listdir(path) if os.path.isdir(os.path.join(path, s)) and not s.startswith("."))
        files = sorted(f for f in os.listdir(path) if os.path.isfile(os.path.join(path, f)) and Path(f).suffix in extensions)
        if subs:
            entries.extend(os.path.join(name, s) for s in subs)
            entries.extend(os.path.join(name, f) for f in files)
        else:
            entries.append(name)
    return sorted(set(entries))


def shard_paths(src, index, count, extensions):
    entries = shard_entries(src, extensions)
    return [entry for i, entry in enumerate(entries) if i % count == index - 1]


def run_lint(workdir, index, count):
    target = rb.rust_target()
    root = os.path.join(workdir, "posthog-lint")
    try:
        start = time.monotonic()
        src, tools = rb.posthog_checkout(root, [
            (f"https://github.com/astral-sh/ruff/releases/download/{rb.RUFF_VERSION}/ruff-{target}.tar.gz", 1),
            (f"https://github.com/oxc-project/oxc/releases/download/apps_v{rb.OXLINT_VERSION}/oxlint-{target}.tar.gz", 0),
        ])
        ruff, oxlint = os.path.join(tools, "ruff"), os.path.join(tools, f"oxlint-{target}")
        setup = time.monotonic() - start
        py_paths = shard_paths(src, index, count, PY_EXT)
        steps = {
            "ruff_check": [ruff, "check", "--no-cache", *py_paths],
            "ruff_format": [ruff, "format", "--check", "--no-cache", *py_paths],
            "oxlint": [oxlint, "--quiet", *shard_paths(src, index, count, JS_EXT)],
        }
        timings = {}
        for name, cmd in steps.items():
            start = time.monotonic()
            rb.sh(cmd, cwd=src)
            timings[f"{name}_seconds"] = time.monotonic() - start
    finally:
        shutil.rmtree(root, ignore_errors=True)
    return {"seconds": sum(timings.values()), **timings, "setup_seconds": setup, "shard": f"{index}/{count}",
            "commit": rb.POSTHOG_COMMIT, "ruff": rb.RUFF_VERSION, "oxlint": rb.OXLINT_VERSION}


def run_typecheck(workdir, index, count):
    root = os.path.join(workdir, "posthog-typecheck")
    try:
        start = time.monotonic()
        src, tools = rb.posthog_checkout(root, [
            (f"https://github.com/astral-sh/ty/releases/download/{rb.TY_VERSION}/ty-{rb.rust_target()}.tar.gz", 1),
        ])
        env = os.path.join(root, "env")
        os.makedirs(os.path.join(env, "lib", "python3.14", "site-packages"))
        with open(os.path.join(env, "pyvenv.cfg"), "w") as f:
            f.write("home = /usr/bin\nversion = 3.14.0\n")
        setup = time.monotonic() - start
        start = time.monotonic()
        rb.sh([os.path.join(tools, "ty"), "check", "--no-progress", "--output-format", "concise", "--exit-zero",
               "--python", env, "--python-platform", "linux", *shard_paths(src, index, count, PY_EXT)], cwd=src)
        seconds = time.monotonic() - start
    finally:
        shutil.rmtree(root, ignore_errors=True)
    return {"seconds": seconds, "setup_seconds": setup, "shard": f"{index}/{count}",
            "commit": rb.POSTHOG_COMMIT, "ty": rb.TY_VERSION}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mode", required=True, choices=["lint", "typecheck"])
    parser.add_argument("--shard", required=True, help="Shard index/total, e.g. 1/3")
    parser.add_argument("--output", required=True)
    parser.add_argument("--workdir", default=os.environ.get("RUNNER_TEMP", "/tmp"))
    args = parser.parse_args()
    m = re.fullmatch(r"([1-9]\d*)/([1-9]\d*)", args.shard)
    if m is None:
        parser.error("--shard must look like 1/3")
    index, count = int(m.group(1)), int(m.group(2))
    if index > count:
        parser.error("shard index cannot exceed total")
    os.makedirs(args.workdir, exist_ok=True)
    started = time.monotonic()
    result = (run_lint if args.mode == "lint" else run_typecheck)(args.workdir, index, count)
    result["mode"] = args.mode
    result["wall_seconds"] = time.monotonic() - started
    os.makedirs(os.path.dirname(os.path.abspath(args.output)), exist_ok=True)
    with open(args.output, "w") as f:
        json.dump(result, f, indent=2)
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
