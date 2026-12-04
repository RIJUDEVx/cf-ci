#!/usr/bin/env python3
"""Runs the vendored runnersbench Zod workload with Vitest sharding.

This is a cf-ci harness adapter: it imports helpers from the byte-identical vendored
`bench/runnersbench/run.py` and reproduces its `bench_zod_test` setup and timing, adding only
Vitest's `--shard=i/n` to the test command so the suite can be split across several 4-vCPU
containers. The vendored file itself is never edited.

Usage: zod_shard.py --shard 1/3 --output /tmp/zod.json [--workdir /tmp]
"""
import argparse
import importlib.util
import json
import os
import re
import shutil
import subprocess
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
RUN_PY = HERE.parent / "runnersbench" / "run.py"
_spec = importlib.util.spec_from_file_location("runnersbench", RUN_PY)
rb = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(rb)


def zod_target():
    return {
        ("Linux", "x86_64"): "linux-x64",
        ("Linux", "aarch64"): "linux-arm64",
        ("Darwin", "arm64"): "darwin-arm64",
        ("Darwin", "x86_64"): "darwin-x64",
    }[(os.uname().sysname, os.uname().machine)]


def run_shard(workdir, shard):
    """Mirrors runnersbench's bench_zod_test, adding --shard to the measured test command."""
    target = zod_target()
    root = os.path.join(workdir, "zod")
    shutil.rmtree(root, ignore_errors=True)
    src, nub_dir, node_dir = (os.path.join(root, d) for d in ("src", "nub", "node"))
    for d in (src, nub_dir, node_dir):
        os.makedirs(d)
    path = os.pathsep.join([os.path.join(nub_dir, "bin"), os.path.join(node_dir, "bin"), os.environ["PATH"]])
    env = {**os.environ, "PATH": path, "XDG_CACHE_HOME": os.path.join(root, "cache"), "CI": "true"}

    def nub(*args):
        proc = subprocess.run(["nub", *args], cwd=src, env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True)
        if proc.returncode != 0:
            tail = "\n".join((proc.stdout + proc.stderr).strip().splitlines()[-20:])
            raise rb.CommandError(f"nub {' '.join(args)} exited {proc.returncode}: {tail}")
        return re.sub(r"\x1b\[[0-9;]*m", "", proc.stdout + proc.stderr)

    try:
        start = time.monotonic()
        tarball = os.path.join(root, "download.tar.gz")
        for url, dest, strip in [
            (rb.ZOD_URL, src, 1),
            (f"https://github.com/nubjs/nub/releases/download/v{rb.NUB_VERSION}/nub-{target}.tar.gz", nub_dir, 0),
            (f"https://nodejs.org/dist/v{rb.NODE_VERSION}/node-v{rb.NODE_VERSION}-{target}.tar.gz", node_dir, 1),
        ]:
            rb.curl(url, tarball)
            rb.sh(["tar", "xzf", tarball, "-C", dest, f"--strip-components={strip}"])
        os.remove(tarball)
        with open(os.path.join(src, ".nvmrc"), "w") as f:
            f.write(f"{rb.NODE_VERSION}\n")
        nub("install", "--frozen-lockfile")
        nub("run", "build")
        setup = time.monotonic() - start
        start = time.monotonic()
        # package.json's test script is `nub exec --node vitest run`; --shard is appended.
        out = nub("exec", "--node", "vitest", "run", f"--shard={shard}")
        seconds = time.monotonic() - start
    finally:
        shutil.rmtree(root, ignore_errors=True)

    tests = re.search(r"Tests\s+(\d+) passed", out)
    return {
        "seconds": seconds,
        "setup_seconds": setup,
        "tests": int(tests.group(1)) if tests else None,
        "shard": shard,
        "commit": rb.ZOD_COMMIT,
        "nub": rb.NUB_VERSION,
        "node": rb.NODE_VERSION,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--shard", required=True, help="Vitest shard, e.g. 1/3")
    parser.add_argument("--output", required=True)
    parser.add_argument("--workdir", default=os.environ.get("RUNNER_TEMP", "/tmp"))
    args = parser.parse_args()
    if not re.fullmatch(r"[1-9]\d*/(?:[1-9]\d*)", args.shard):
        parser.error("--shard must look like 1/3")
    os.makedirs(args.workdir, exist_ok=True)
    started = time.monotonic()
    result = run_shard(args.workdir, args.shard)
    result["wall_seconds"] = time.monotonic() - started
    os.makedirs(os.path.dirname(os.path.abspath(args.output)), exist_ok=True)
    with open(args.output, "w") as f:
        json.dump(result, f, indent=2)
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
