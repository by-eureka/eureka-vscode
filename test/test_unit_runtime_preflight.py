import io
import json
from pathlib import Path
import runpy
import subprocess
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[1] / "runtime/preflight.py"


class PreflightTests(unittest.TestCase):
    def run_preflight(self, request, installed=("mathlib",), revision="pinned"):
        with patch("sys.stdin", io.StringIO(json.dumps(request))), patch("sys.stdout", new_callable=io.StringIO) as output, \
             patch.object(Path, "is_dir", lambda directory: directory in [Path("/opt/eureka/packages", p) for p in installed]), \
             patch("subprocess.run") as toolchain, patch("subprocess.check_output", return_value=revision + "\n") as git:
            runpy.run_path(str(SCRIPT))
        return toolchain, git, output.getvalue()

    def test_confirms_selected_toolchain_and_checks_only_git_revisions(self):
        toolchain, git, message = self.run_preflight({
            "toolchain": "  leanprover/lean4:v4.35.0\n",
            "packages": [{"name": "mathlib", "type": "git", "rev": "pinned"}, {"name": "Local", "type": "path"}],
        }, installed=("mathlib", "Local"))
        toolchain.assert_called_once_with(["elan", "run", "leanprover/lean4:v4.35.0", "lean", "--githash"], check=True)
        git.assert_called_once_with(["git", "-C", "/opt/eureka/packages/mathlib", "rev-parse", "HEAD"], text=True)
        self.assertIn("dependency pins match", message)

    def test_empty_project_needs_no_tools(self):
        toolchain, git, message = self.run_preflight({})
        toolchain.assert_not_called()
        git.assert_not_called()
        self.assertIn("pins match", message)

    def test_invalid_names_and_missing_dependencies_report_the_reason(self):
        for name in (None, "", ".", "..", "a/b", "a\\b"):
            with self.subTest(name=name), self.assertRaisesRegex(SystemExit, "Invalid project package name"):
                self.run_preflight({"packages": [{"name": name}]})
        with self.assertRaisesRegex(SystemExit, "missing package Batteries"):
            self.run_preflight({"packages": [{"name": "Batteries"}]})
        with self.assertRaisesRegex(SystemExit, "different revision of mathlib"):
            self.run_preflight({"packages": [{"name": "mathlib", "type": "git", "rev": "other"}]})
