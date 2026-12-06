import contextlib
import hashlib
import io
import json
import os
from pathlib import Path
import runpy
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

from preview_fixture import write_vsix


SCRIPT = Path(__file__).resolve().parents[1] / "scripts/release/collect.py"
TARGETS = ("linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64")


class PreviewUnitTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.manifest = {"name": "eureka-lean", "publisher": "by-eureka", "version": "0.1.0"}
        self.identity = {"Id": "eureka-lean", "Publisher": "by-eureka", "Version": "0.1.0"}
        self.lock = {"dockerSourceCommit": "a" * 40, "harnessRevision": "b" * 40, "harnessTree": "c" * 40,
                     "leanToolchain": "lean", "rustToolchain": "rust", "packages": ["core"]}
        self.revision = "d" * 40
        self.repo = "by-eureka/eureka-vscode"
        self.run_info = {"head_sha": self.revision, "head_branch": "dev", "event": "push", "conclusion": "success",
                         "path": ".github/workflows/test.yml", "html_url": "https://example.org/runs/17"}
        self.candidate = self.root / "release/candidate"
        self.demo = Path("test/fixtures/core/Example.lean")
        (self.root / self.demo).parent.mkdir(parents=True)
        (self.root / self.demo).write_bytes(b"example : True := trivial\n")
        (self.root / "package.json").write_text(json.dumps(self.manifest))
        (self.root / "runtime-lock.json").write_text(json.dumps(self.lock))

    def git_or_actions(self, command, **kwargs):
        commands = {
            ("git", "rev-parse", "HEAD"): self.revision + "\n",
            ("gh", "api", f"repos/{self.repo}/actions/runs/17"): json.dumps(self.run_info).encode(),
            ("git", "show", "a" * 40 + ":runtime-lock.json"): json.dumps(self.lock).encode(),
            ("git", "diff", "--name-only", "a" * 40, "HEAD", "--", "runtime", "scripts/build-docker-runtime.sh",
             "scripts/prepare-harness.py", "LICENSE"): "",
            ("git", "ls-files", "-z", "--", "test/fixtures/core"): str(self.demo).encode() + b"\0",
        }
        return commands[tuple(command)]

    def download_or_check_ancestry(self, command, *, check):
        self.assertTrue(check)
        if command[0] == "git":
            self.assertEqual(command, ["git", "merge-base", "--is-ancestor", "a" * 40, "HEAD"])
            return
        destination = Path(command[-1])
        self.assertEqual(command[:-1], ["gh", "run", "download", "17", "--repo", self.repo,
                                        "--name", destination.name, "--dir"])
        platform = destination.name.split("-")[2]
        self.assertEqual(destination.name, f"eureka-vscode-{platform}-{self.revision}")
        destination.mkdir()
        artifacts = []
        for target in TARGETS:
            if target.startswith(platform):
                file = destination / f"eureka-lean-0.1.0-{target}.vsix"
                write_vsix(file, self.manifest, self.lock, [{**self.identity, "TargetPlatform": target}])
                artifacts.append({"target": target, "filename": file.name, "sha256": hashlib.sha256(file.read_bytes()).hexdigest()})
        (destination / "build-info.json").write_text(json.dumps({
            "repository": self.repo, "sourceCommit": self.revision, "sourceDirty": False, "version": "0.1.0",
            "harness": self.lock, "artifacts": artifacts,
        }))

    def collect(self):
        with contextlib.chdir(self.root), patch.dict(os.environ, GITHUB_REPOSITORY=self.repo), \
             patch.object(sys, "argv", [str(SCRIPT), "17", str(self.candidate)]), \
             patch("subprocess.check_output", side_effect=self.git_or_actions), \
             patch("subprocess.run", side_effect=self.download_or_check_ancestry):
            runpy.run_path(str(SCRIPT), run_name="__main__")

    def test_qualified_candidate_has_four_distinct_installers_and_a_tracked_demo(self):
        self.collect()
        info = json.loads((self.candidate / "build-info.json").read_text())
        self.assertEqual([artifact["target"] for artifact in info["artifacts"]], list(TARGETS))
        self.assertEqual(info["ciRun"], self.run_info["html_url"])
        self.assertEqual(info["sourceCommit"], self.revision)
        expected = {artifact["filename"]: artifact["sha256"] for artifact in info["artifacts"]}
        demo = self.candidate / "eureka-lean-core-demo.zip"
        with zipfile.ZipFile(demo) as archive:
            self.assertEqual(archive.namelist(), ["eureka-lean-core-demo/Example.lean"])
            self.assertEqual(archive.read(archive.namelist()[0]), (self.root / self.demo).read_bytes())
        expected[demo.name] = hashlib.sha256(demo.read_bytes()).hexdigest()
        self.assertEqual((self.candidate / "SHA256SUMS").read_text().splitlines(),
                         [f"{digest}  {name}" for name, digest in expected.items()])
        for name, digest in expected.items():
            self.assertEqual(hashlib.sha256((self.candidate / name).read_bytes()).hexdigest(), digest)

    def test_failed_ci_run_and_existing_candidate(self):
        self.run_info["conclusion"] = "cancelled"
        with self.assertRaisesRegex(ValueError, "successful dev push"):
            self.collect()
        self.assertFalse(self.candidate.exists())
        self.candidate.mkdir()
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            self.collect()
        self.assertEqual(list(self.candidate.iterdir()), [])

    def test_vsix_must_declare_one_matching_installation_identity(self):
        verify = runpy.run_path(str(SCRIPT))["verify_vsix"]
        path = self.root / "extension.vsix"
        valid = {**self.identity, "TargetPlatform": "linux-x64"}
        cases = [[], [valid, valid]] + [[{**valid, field: "other"}] for field in valid]
        for identities in cases:
            with self.subTest(identities=identities):
                write_vsix(path, self.manifest, self.lock, identities)
                with self.assertRaisesRegex(ValueError, "VSIX identity mismatch"):
                    verify(path, "linux-x64", self.manifest, self.lock)
