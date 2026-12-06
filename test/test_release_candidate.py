"""Run the preview collector against real Git and VSIX files with an offline Actions archive."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import zipfile

from preview_fixture import write_vsix


COLLECT = Path(__file__).resolve().parents[1] / "scripts/release/collect.py"
REPO = "by-eureka/eureka-vscode"
TARGETS = ("linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64")


def write_json(path, value):
    path.write_text(json.dumps(value))


class PreviewCandidate(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.checkout = self.root / "checkout"
        self.checkout.mkdir()
        self.candidate = self.root / "output/candidate"
        self.archive = self.root / "actions"
        self.archive.mkdir()
        self.env = {**os.environ, "GITHUB_REPOSITORY": REPO, "ARCHIVE": str(self.archive),
                    "GIT_CONFIG_GLOBAL": os.devnull, "PATH": str(self.root) + os.pathsep + os.environ["PATH"]}
        gh = self.root / "gh"
        gh.write_text("""#!/usr/bin/env python3
import os, shutil, sys
from pathlib import Path
archive = Path(os.environ['ARCHIVE'])
args = sys.argv[1:]
if args == ['api', 'repos/by-eureka/eureka-vscode/actions/runs/42']:
    print((archive / 'run.json').read_text())
elif args[:6] == ['run', 'download', '42', '--repo', 'by-eureka/eureka-vscode', '--name'] and args[7] == '--dir':
    shutil.copytree(archive / args[6], args[8], dirs_exist_ok=True)
else:
    raise SystemExit('Unexpected gh arguments: ' + repr(args))
""")
        gh.chmod(0o755)
        self.git("init", "-q")
        self.manifest = {"name": "eureka-lean", "publisher": "by-eureka", "version": "0.1.0"}
        self.lock = {"harnessRevision": "b" * 40, "harnessTree": "c" * 40,
                     "leanToolchain": "lean-fixture", "rustToolchain": "rust-fixture", "packages": []}
        write_json(self.checkout / "package.json", self.manifest)
        write_json(self.checkout / "runtime-lock.json", self.lock)
        self.demo = self.checkout / "test/fixtures/core"
        self.demo.mkdir(parents=True)
        (self.demo / "Demo.lean").write_text("example : True := by trivial\n")
        self.commit("Runtime source")
        self.lock["dockerSourceCommit"] = self.git("rev-parse", "HEAD")
        write_json(self.checkout / "runtime-lock.json", self.lock)
        self.commit("Pin runtime")
        self.revision = self.git("rev-parse", "HEAD")
        self.run = {"head_sha": self.revision, "head_branch": "dev", "event": "push", "conclusion": "success",
                    "path": ".github/workflows/test.yml", "html_url": "https://example.org/runs/42"}
        write_json(self.archive / "run.json", self.run)
        for platform in ("linux", "darwin"):
            source = self.archive / f"eureka-vscode-{platform}-{self.revision}"
            source.mkdir()
            artifacts = []
            for target in TARGETS:
                if target.startswith(platform):
                    package = source / f"eureka-lean-0.1.0-{target}.vsix"
                    write_vsix(package, self.manifest, self.lock, [
                        {"Id": "eureka-lean", "Version": "0.1.0", "Publisher": "by-eureka", "TargetPlatform": target}
                    ])
                    artifacts.append(dict(target=target, filename=package.name,
                                          sha256=hashlib.sha256(package.read_bytes()).hexdigest()))
            write_json(source / "build-info.json", dict(repository=REPO, sourceCommit=self.revision,
                       version=self.manifest["version"], sourceDirty=False, harness=self.lock, artifacts=artifacts))

    def git(self, *args):
        return subprocess.check_output(["git", *args], cwd=self.checkout, env=self.env, text=True).strip()

    def commit(self, message):
        self.git("add", ".")
        self.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.org", "commit", "-qm", message)

    def collect(self):
        return subprocess.run([sys.executable, str(COLLECT), "42", str(self.candidate)],
                              cwd=self.checkout, env=self.env, capture_output=True, text=True)

    def test_four_unchanged_packages_and_only_tracked_demo_files(self):
        (self.demo / "scratch.lean").write_text("untracked")
        result = self.collect()
        self.assertEqual(result.returncode, 0, result.stderr)
        info = json.loads((self.candidate / "build-info.json").read_text())
        self.assertEqual([a["target"] for a in info["artifacts"]], list(TARGETS))
        self.assertEqual((info["ciRun"], info["sourceCommit"], info["harness"]),
                         (self.run["html_url"], self.revision, self.lock))
        for artifact in info["artifacts"]:
            name = artifact["filename"]
            original, = self.archive.glob("*/" + name)
            self.assertEqual(original.read_bytes(), (self.candidate / name).read_bytes())
        demo = self.candidate / "eureka-lean-core-demo.zip"
        with zipfile.ZipFile(demo) as example:
            self.assertEqual(example.namelist(), ["eureka-lean-core-demo/Demo.lean"])
            self.assertEqual(example.read(example.namelist()[0]), (self.demo / "Demo.lean").read_bytes())
        sums = {}
        for line in (self.candidate / "SHA256SUMS").read_text().splitlines():
            digest, name = line.split("  ")
            sums[name] = digest
        self.assertEqual(set(sums), {demo.name} | {a["filename"] for a in info["artifacts"]})
        for name, digest in sums.items():
            self.assertEqual(digest, hashlib.sha256((self.candidate / name).read_bytes()).hexdigest())

    def test_only_successful_dev_pushes_from_the_selected_workflow_and_commit_qualify(self):
        for field, value in (("head_sha", "a" * 40), ("head_branch", "other"), ("event", "pull_request"),
                             ("path", ".github/workflows/other.yml"), ("conclusion", "failure")):
            with self.subTest(field=field):
                write_json(self.archive / "run.json", {**self.run, field: value})
                result = self.collect()
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("Select the successful dev push", result.stderr)
                self.assertFalse(self.candidate.exists())

    def test_changed_build_input_requires_a_new_runtime_pin(self):
        (self.checkout / "LICENSE").write_text("changed build input")
        self.commit("Change a runtime input")
        write_json(self.archive / "run.json", {**self.run, "head_sha": self.git("rev-parse", "HEAD")})
        result = self.collect()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Rebuild and pin the runtime for changed build inputs: LICENSE", result.stderr)
        self.assertFalse(self.candidate.exists())

    def test_downloaded_packages_must_match_the_build_identity(self):
        metadata, = self.archive.glob("*darwin*/build-info.json")
        info = json.loads(metadata.read_text())
        for field, value in (("repository", "other/project"), ("sourceCommit", "d" * 40),
                             ("sourceDirty", True), ("harness", {}), ("version", "0.0.1")):
            with self.subTest(field=field):
                write_json(metadata, {**info, field: value})
                result = self.collect()
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("Unexpected provenance", result.stderr)
                self.assertFalse(self.candidate.exists())

    def test_matching_digest_still_requires_matching_packaged_metadata(self):
        package, = self.archive.glob("*/*-darwin-arm64.vsix")
        metadata = package.parent / "build-info.json"
        info = json.loads(metadata.read_text())
        artifact = next(a for a in info["artifacts"] if a["filename"] == package.name)
        for name, error in (("runtime-lock.json", "Packaged runtime lock mismatch"),
                            ("package.json", "Packaged manifest mismatch")):
            with self.subTest(name=name):
                contents = {"runtime-lock.json": self.lock, "package.json": self.manifest, name: {}}
                with zipfile.ZipFile(package, "w") as bundle:
                    for member, value in contents.items():
                        bundle.writestr("extension/" + member, json.dumps(value))
                artifact["sha256"] = hashlib.sha256(package.read_bytes()).hexdigest()
                write_json(metadata, info)
                result = self.collect()
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(error, result.stderr)
                self.assertFalse(self.candidate.exists())

    def test_incomplete_candidate_can_be_retried_after_a_checksum_failure(self):
        package, = self.archive.glob("*/*-darwin-arm64.vsix")
        original = package.read_bytes()
        package.write_bytes(original + b"unexpected content")
        result = self.collect()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Wrong checksum for " + package.name, result.stderr)
        self.assertFalse(self.candidate.exists())
        package.write_bytes(original)
        retry = self.collect()
        self.assertEqual(retry.returncode, 0, retry.stderr)
        self.assertEqual((self.candidate / package.name).read_bytes(), original)

    def test_mislabeled_vsix_is_rejected_even_with_a_matching_checksum(self):
        arm, = self.archive.glob("*/*-darwin-arm64.vsix")
        intel, = self.archive.glob("*/*-darwin-x64.vsix")
        arm.write_bytes(intel.read_bytes())
        metadata = arm.parent / "build-info.json"
        info = json.loads(metadata.read_text())
        artifact = next(a for a in info["artifacts"] if a["filename"] == arm.name)
        artifact["sha256"] = hashlib.sha256(arm.read_bytes()).hexdigest()
        write_json(metadata, info)
        result = self.collect()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("VSIX identity mismatch for " + arm.name, result.stderr)
        self.assertFalse(self.candidate.exists())

    def test_existing_candidate_is_preserved(self):
        self.candidate.mkdir(parents=True)
        marker = self.candidate / "keep.txt"
        marker.write_text("earlier candidate")
        result = self.collect()
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(list(self.candidate.iterdir()), [marker])
        self.assertEqual(marker.read_text(), "earlier candidate")


if __name__ == "__main__":
    unittest.main()
