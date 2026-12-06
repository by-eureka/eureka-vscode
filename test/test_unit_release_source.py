import json
from pathlib import Path
import runpy
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[1] / "scripts/release/collect.py"


class ReleaseSourceTests(unittest.TestCase):
    def test_each_runtime_build_field_requires_a_matching_source_lock(self):
        verify = runpy.run_path(str(SCRIPT))["verify_runtime_source"]
        original = {"dockerSourceCommit": "a" * 40, "harnessRevision": "b" * 40, "harnessTree": "c" * 40,
                    "leanToolchain": "lean", "rustToolchain": "rust", "packages": ["base"]}
        for field in ("harnessRevision", "harnessTree", "leanToolchain", "rustToolchain", "packages"):
            with self.subTest(field=field), patch("subprocess.run") as ancestry, \
                 patch("subprocess.check_output", return_value=json.dumps(original)) as read_lock:
                with self.assertRaisesRegex(ValueError, "Rebuild and pin"):
                    verify({**original, field: "changed"})
                ancestry.assert_called_once_with(["git", "merge-base", "--is-ancestor", "a" * 40, "HEAD"], check=True)
                read_lock.assert_called_once_with(["git", "show", "a" * 40 + ":runtime-lock.json"])
