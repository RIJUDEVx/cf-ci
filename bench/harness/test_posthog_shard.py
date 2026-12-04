#!/usr/bin/env python3
"""Checks that the union of PostHog shards covers the same source paths as upstream's scan."""
import os
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import posthog_shard as ps  # noqa: E402

FILES = [
    "conftest.py",
    "manage.py",
    "uv.lock",
    "posthog/a.py",
    "posthog/deep/b.py",
    "frontend/index.js",
    "frontend/src/x.ts",
    "ee/c.py",
]

def main():
    with tempfile.TemporaryDirectory() as tmp:
        src = os.path.join(tmp, "src")
        for name in FILES:
            path = os.path.join(src, name)
            os.makedirs(os.path.dirname(path), exist_ok=True)
            Path(path).write_text("")
        for extensions, required, excluded in [
            (ps.PY_EXT, {"conftest.py", "manage.py", "posthog/a.py", "posthog/deep/b.py", "ee/c.py"}, {"uv.lock", "frontend/index.js"}),
            (ps.JS_EXT, {"frontend/index.js", "frontend/src/x.ts"}, {"uv.lock", "conftest.py"}),
        ]:
            all_entries = set(ps.shard_entries(src, extensions))
            union = set()
            for index in range(1, 4):
                union |= set(ps.shard_paths(src, index, 3, extensions))
            assert union == all_entries, (extensions, union, all_entries)
            for name in required:
                covered = name in union or any(name.startswith(p + os.sep) for p in union)
                assert covered, f"{name} missing from shards"
            for name in excluded:
                assert name not in union, f"{name} should not be checked"
    print("posthog shard coverage OK")

if __name__ == "__main__":
    main()
