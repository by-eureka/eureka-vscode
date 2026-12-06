import contextlib
import io
import json
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[1] / "scripts/prepare-harness.py"


class PinnedCheckoutUnitTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.target = self.root / "build/source"
        self.revision = "a" * 40
        self.tree = "b" * 40
        self.lock = self.root / "runtime-lock.json"
        self.lock.write_text(json.dumps({"harnessRevision": self.revision, "harnessTree": self.tree}))
        self.main = runpy.run_path(str(SCRIPT))["main"]
        self.commands = []

    def init(self, command, *, check):
        self.assertTrue(check)
        self.assertEqual(command[:3], ["git", "init", "--quiet"])
        (Path(command[3]) / ".git").mkdir(parents=True)

    def git(self, command, *, text):
        self.assertTrue(text)
        self.assertEqual(command[:2], ["git", "-C"])
        args = command[3:]
        self.commands.append(args)
        return {"rev-parse": self.revision, "write-tree": self.tree}.get(args[0], "") + "\n"

    def prepare(self, *options, git=None):
        with patch.object(sys, "argv", [str(SCRIPT), str(self.target), *options]), \
             patch.dict(self.main.__globals__, {"ROOT": self.root, "UPSTREAM": "local-upstream"}), \
             patch("subprocess.run", side_effect=self.init) as init, \
             patch("subprocess.check_output", side_effect=git or self.git):
            self.main()
        return init

    def test_failed_patch_can_retry_then_reuse_the_verified_checkout_offline(self):
        def fail_patch(command, **kwargs):
            if command[3] == "apply":
                raise subprocess.CalledProcessError(1, command)
            return self.git(command, **kwargs)

        with self.assertRaises(subprocess.CalledProcessError):
            self.prepare(git=fail_patch)
        self.assertEqual(list(self.target.parent.iterdir()), [])
        self.commands.clear()
        self.prepare("--expect-tree", self.tree).assert_called_once()
        verify = [["rev-parse", "HEAD"], ["write-tree"], ["diff", "--quiet", "--ignore-submodules=untracked", self.tree, "--"]]
        self.assertEqual(self.commands, [
            ["remote", "add", "origin", "local-upstream"], ["fetch", "--quiet", "--depth=1", "origin", self.revision],
            ["checkout", "--quiet", "--detach", "FETCH_HEAD"], ["apply", "--index", str(self.root / "runtime/harness.patch")],
            *verify,
        ])
        self.assertTrue((self.target / ".git").is_dir())
        self.commands.clear()
        self.prepare().assert_not_called()
        self.assertEqual(self.commands, verify)

    def test_wrong_installer_pin_invalid_lock_and_dangling_destination_stop_before_git(self):
        with self.assertRaisesRegex(SystemExit, "disagree"):
            self.prepare("--expect-tree", "f" * 40)
        self.target.parent.mkdir()
        self.target.symlink_to(self.root / "unavailable")
        with self.assertRaisesRegex(SystemExit, "must be a directory"):
            self.prepare()
        self.lock.write_text(json.dumps({"harnessRevision": "dev", "harnessTree": self.tree}))
        with self.assertRaisesRegex(SystemExit, "Invalid harness pin"):
            self.prepare()
        self.assertTrue(self.target.is_symlink())
        self.assertEqual(self.commands, [])

    def test_cli_exposes_installer_tree_check(self):
        output = io.StringIO()
        with patch.object(sys, "argv", [str(SCRIPT), "--help"]), contextlib.redirect_stdout(output), self.assertRaises(SystemExit) as done:
            runpy.run_path(str(SCRIPT), run_name="__main__")
        self.assertEqual(done.exception.code, 0)
        self.assertIn("--expect-tree", output.getvalue())
