import io
from pathlib import Path
import runpy
import tempfile
import unittest
from unittest.mock import Mock, call, patch


ROOT = Path(__file__).resolve().parents[1]


class PreparationUnitTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.cache = Path(temp.name)
        self.tools = runpy.run_path(str(ROOT / "scripts/prepare-demo-datasets.py"))

    def test_fetch_pins_revision_and_reuses_completed_file(self):
        fetch = self.tools["fetch"]
        with patch("urllib.request.urlopen", return_value=io.BytesIO(b"data")) as request:
            path = fetch(self.cache, "owner/data", "revision", "sub/data.json")
            self.assertEqual(fetch(self.cache, "owner/data", "revision", "sub/data.json"), path)
        request.assert_called_once_with("https://huggingface.co/datasets/owner/data/resolve/revision/sub/data.json", timeout=120)
        self.assertEqual(path.read_bytes(), b"data")
        self.assertFalse(path.with_suffix(".json.part").exists())

    def test_fresh_preserves_even_an_empty_existing_file(self):
        path = self.cache / "project/note.md"
        self.tools["fresh"](path, "starter")
        self.assertEqual(path.read_text(), "starter")
        path.write_text("")
        self.tools["fresh"](path, "new example")
        self.assertEqual(path.read_text(), "")

    def test_existing_harness_must_match_revision_and_tree_before_reuse(self):
        check = runpy.run_path(str(ROOT / "scripts/prepare-harness.py"))["check_source"]
        with patch.dict(check.__globals__, {"git": None}), self.assertRaisesRegex(SystemExit, "Unexpected harness"):
            check(self.cache, "pin", "tree")
        (self.cache / ".git").mkdir()
        for responses, error in ((["other"], "Unexpected harness"), (["pin", "other"], "does not match")):
            with self.subTest(responses=responses), patch.dict(check.__globals__, {"git": Mock(side_effect=responses)}), self.assertRaisesRegex(SystemExit, error):
                check(self.cache, "pin", "tree")
        git = Mock(side_effect=["pin", "tree", ""])
        with patch.dict(check.__globals__, {"git": git}):
            check(self.cache, "pin", "tree")
            self.assertEqual(git.call_args_list, [call(self.cache, "rev-parse", "HEAD"), call(self.cache, "write-tree"),
                                                 call(self.cache, "diff", "--quiet", "--ignore-submodules=untracked", "tree", "--")])
