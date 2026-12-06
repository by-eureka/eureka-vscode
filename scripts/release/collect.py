"""Check the four CI packages against this checkout before promotion."""
import argparse
import hashlib
import json
import os
import re
import subprocess
import tempfile
import zipfile
from pathlib import Path
from xml.etree import ElementTree

TARGETS = ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64"]


def require(condition, message):
    if not condition:
        raise ValueError(message)


def verify_runtime_source(lock):
    source = lock["dockerSourceCommit"]
    require(re.fullmatch(r"[0-9a-f]{40}", source), "Invalid runtime source commit")
    subprocess.run(["git", "merge-base", "--is-ancestor", source, "HEAD"], check=True)
    original = json.loads(subprocess.check_output(["git", "show", f"{source}:runtime-lock.json"]))
    build_fields = ("harnessRevision", "harnessTree", "leanToolchain", "rustToolchain", "packages")
    require(all(original[key] == lock[key] for key in build_fields), "Rebuild and pin the runtime for this lock")
    inputs = ["runtime", "scripts/build-docker-runtime.sh", "scripts/prepare-harness.py", "LICENSE"]
    changes = subprocess.check_output(["git", "diff", "--name-only", source, "HEAD", "--", *inputs], text=True)
    require(not changes, f"Rebuild and pin the runtime for changed build inputs: {changes}")


def verify_vsix(file, target, manifest, lock):
    with zipfile.ZipFile(file) as archive:
        require(json.loads(archive.read("extension/runtime-lock.json")) == lock, "Packaged runtime lock mismatch")
        require(json.loads(archive.read("extension/package.json")) == manifest, "Packaged manifest mismatch")
        document = ElementTree.fromstring(archive.read("extension.vsixmanifest"))
    namespace = {"v": "http://schemas.microsoft.com/developer/vsx-schema/2011"}
    identities = document.findall("v:Metadata/v:Identity", namespace)
    expected = {"TargetPlatform": target, "Id": manifest["name"],
                "Version": manifest["version"], "Publisher": manifest["publisher"]}
    require(len(identities) == 1 and all(identities[0].get(key) == value for key, value in expected.items()),
            f"VSIX identity mismatch for {file.name}")


def collect(run_id, destination):
    repo = os.environ["GITHUB_REPOSITORY"]
    revision = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
    run = json.loads(subprocess.check_output(["gh", "api", f"repos/{repo}/actions/runs/{run_id}"]))
    require(run["head_sha"] == revision and run["head_branch"] == "dev" and
            run["event"] == "push" and run["path"] == ".github/workflows/test.yml" and
            run["conclusion"] == "success", "Select the successful dev push test run for this commit")
    manifest = json.loads(Path("package.json").read_text())
    lock = json.loads(Path("runtime-lock.json").read_text())
    verify_runtime_source(lock)
    destination.mkdir()
    artifacts = []
    for platform in ["linux", "darwin"]:
        name = f"eureka-vscode-{platform}-{revision}"
        source = destination.parent / name
        subprocess.run(["gh", "run", "download", str(run_id), "--repo", repo,
                        "--name", name, "--dir", str(source)], check=True)
        info = json.loads((source / "build-info.json").read_text())
        require(info["repository"] == repo and info["sourceCommit"] == revision and info["sourceDirty"] is False and
                info["version"] == manifest["version"] and info["harness"] == lock, f"Unexpected provenance for {name}")
        for target in [t for t in TARGETS if t.startswith(platform)]:
            filename = f"{manifest['name']}-{manifest['version']}-{target}.vsix"
            file = source / filename
            digest = hashlib.sha256(file.read_bytes()).hexdigest()
            artifact = dict(target=target, filename=filename, sha256=digest)
            require(artifact in info["artifacts"], f"Wrong checksum for {filename}")
            verify_vsix(file, target, manifest, lock)
            file.rename(destination / filename)
            artifacts.append(artifact)
    demo = destination / "eureka-lean-core-demo.zip"
    fixture = Path("test/fixtures/core")
    tracked = subprocess.check_output(["git", "ls-files", "-z", "--", str(fixture)]).decode().split("\0")
    with zipfile.ZipFile(demo, "w") as archive:
        for filename in filter(None, tracked):
            relative = Path(filename).relative_to(fixture)
            entry = zipfile.ZipInfo(f"eureka-lean-core-demo/{relative.as_posix()}")
            entry.external_attr = 0o100644 << 16
            archive.writestr(entry, Path(filename).read_bytes(), compress_type=zipfile.ZIP_DEFLATED)
    checksums = "".join(f"{a['sha256']}  {a['filename']}\n" for a in artifacts)
    (destination / "SHA256SUMS").write_text(checksums + f"{hashlib.sha256(demo.read_bytes()).hexdigest()}  {demo.name}\n")
    (destination / "build-info.json").write_text(json.dumps({
        "repository": repo, "version": manifest["version"], "sourceCommit": revision, "sourceDirty": False,
        "ciRun": run["html_url"], "harness": lock, "artifacts": artifacts,
    }, indent=2) + "\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("run_id", type=int)
    parser.add_argument("destination", type=Path)
    args = parser.parse_args()
    destination = args.destination
    if destination.exists() or destination.is_symlink():
        parser.error(f"destination already exists: {destination}")
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=destination.parent) as temporary:
        staged = Path(temporary) / "candidate"
        collect(args.run_id, staged)
        staged.rename(destination)


if __name__ == "__main__":
    main()
