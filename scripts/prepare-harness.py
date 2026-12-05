#!/usr/bin/env python3
"""Materialize and check the plugin's pinned Eureka source in a private build directory."""
import argparse
import json
import re
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
UPSTREAM = "https://github.com/by-eureka/eureka.git"


def git(directory, *args):
    return subprocess.check_output(["git", "-C", str(directory), *args], text=True).strip()


def check_source(directory, revision, tree):
    if not (directory / ".git").is_dir() or git(directory, "rev-parse", "HEAD") != revision:
        raise SystemExit(f"Unexpected harness checkout at {directory}")
    if git(directory, "write-tree") != tree:
        raise SystemExit("The prepared harness does not match runtime-lock.json")
    git(directory, "diff", "--quiet", "--ignore-submodules=untracked", tree, "--")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("destination", type=Path)
    parser.add_argument("--expect-tree")
    args = parser.parse_args()
    lock = json.loads((ROOT / "runtime-lock.json").read_text())
    revision, tree = lock["harnessRevision"], lock["harnessTree"]
    if not all(re.fullmatch(r"[0-9a-f]{40}", value) for value in (revision, tree)):
        raise SystemExit("Invalid harness pin in runtime-lock.json")
    if args.expect_tree and tree != args.expect_tree:
        raise SystemExit("The installer and the bundled runtime lock disagree")
    destination = args.destination.absolute()
    if destination.exists() or destination.is_symlink():
        if destination.is_symlink():
            raise SystemExit("The managed checkout must be a directory")
        check_source(destination, revision, tree)
        return
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=destination.parent) as temporary:
        source = Path(temporary) / "source"
        subprocess.run(["git", "init", "--quiet", str(source)], check=True)
        git(source, "remote", "add", "origin", UPSTREAM)
        git(source, "fetch", "--quiet", "--depth=1", "origin", revision)
        git(source, "checkout", "--quiet", "--detach", "FETCH_HEAD")
        git(source, "apply", "--index", str(ROOT / "runtime/harness.patch"))
        check_source(source, revision, tree)
        source.rename(destination)


if __name__ == "__main__":
    main()
