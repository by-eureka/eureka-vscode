import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[1] / "scripts/prepare-harness.py"


class HarnessPreparationTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        (self.root / "runtime").mkdir()
        self.upstream = self.root / "upstream"
        self.upstream.mkdir()
        self.target = self.root / "build/pinned"
        self.git(self.upstream, "init", "--quiet")
        (self.upstream / "source").write_text("upstream\n")
        self.git(self.upstream, "add", "source")
        self.git(self.upstream, "-c", "user.name=Fixture", "-c", "user.email=test@example.org", "commit", "-qm", "Initial")
        self.revision = self.git(self.upstream, "rev-parse", "HEAD").strip()
        (self.upstream / "source").write_text("prepared\n")
        (self.root / "runtime/harness.patch").write_text(self.git(self.upstream, "diff"))
        self.git(self.upstream, "add", "source")
        self.tree = self.git(self.upstream, "write-tree").strip()
        self.write_lock(self.revision, self.tree)

    @staticmethod
    def git(cwd, *args):
        return subprocess.check_output(["git", *args], cwd=cwd, text=True)

    def write_lock(self, revision, tree):
        (self.root / "runtime-lock.json").write_text(json.dumps({"harnessRevision": revision, "harnessTree": tree}))

    def prepare(self, *args):
        main = runpy.run_path(str(SCRIPT))["main"]
        with patch.dict(main.__globals__, {"ROOT": self.root, "UPSTREAM": self.upstream.as_uri()}), \
             patch.object(sys, "argv", ["prepare-harness.py", str(self.target), *args]), \
             patch.dict(os.environ, {"GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull}):
            main()

    def test_prepare_reuse_and_detect_unstaged_change(self):
        self.prepare("--expect-tree", self.tree)
        self.assertEqual(self.git(self.target, "rev-parse", "HEAD").strip(), self.revision)
        self.assertEqual((self.target / "source").read_text(), "prepared\n")
        self.upstream.rename(self.root / "offline")
        self.prepare()
        (self.target / "source").write_text("user change\n")
        with self.assertRaises(subprocess.CalledProcessError):
            self.prepare()
        self.assertEqual((self.target / "source").read_text(), "user change\n")

    def test_invalid_pins_create_no_destination(self):
        for revision, tree in (("dev", self.tree), (self.revision, "bad")):
            with self.subTest(revision=revision, tree=tree):
                self.write_lock(revision, tree)
                with self.assertRaisesRegex(SystemExit, "Invalid harness pin"):
                    self.prepare()
        self.write_lock(self.revision, self.tree)
        with self.assertRaisesRegex(SystemExit, "disagree"):
            self.prepare("--expect-tree", "f" * 40)
        self.assertFalse(self.target.parent.exists())

    def test_failed_tree_verification_cleans_staging_for_retry(self):
        self.write_lock(self.revision, "0" * 40)
        with self.assertRaisesRegex(SystemExit, "does not match"):
            self.prepare()
        self.assertEqual(list(self.target.parent.iterdir()), [])
        self.write_lock(self.revision, self.tree)
        self.prepare()
        self.assertTrue((self.target / "source").is_file())

    def test_preexisting_target_must_be_a_matching_checkout(self):
        self.target.mkdir(parents=True)
        with self.assertRaisesRegex(SystemExit, "Unexpected harness checkout"):
            self.prepare()
        self.target.rmdir()
        self.target.symlink_to(self.upstream, target_is_directory=True)
        with self.assertRaisesRegex(SystemExit, "must be a directory"):
            self.prepare()
        self.assertTrue(self.target.is_symlink())

    def test_command_usage(self):
        result = subprocess.run([sys.executable, str(SCRIPT), "--help"], text=True, capture_output=True, check=True)
        self.assertIn("--expect-tree", result.stdout)
