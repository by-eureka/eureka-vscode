import json
from pathlib import Path
import runpy
import sys
import tempfile
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[1] / "scripts/prepare-demo-datasets.py"


class DemoFixture(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.demo = self.root / "demo"
        self.cache = self.root / "cache"
        self.tools = runpy.run_path(str(SCRIPT))
        self.options = {"demo": self.demo, "cache": self.cache}
        for name, version in (("stoch-template", "4.35.0"), ("leetcode-template", "4.36.0")):
            template = self.root / name
            template.mkdir()
            (template / "lean-toolchain").write_text("leanprover/lean4:v" + version)
            (template / "lake-manifest.json").write_text('{"packages":[]}')
            (template / "lakefile.toml").write_text('name = "Demo"\n')
            self.options[name] = template
        for name in ("stoch-packages", "aeneas-packages"):
            self.options[name] = self.root / name
            self.options[name].mkdir()
        self.stoch = self.cache / "StochBench" / self.tools["STOCH"]
        self.stoch.mkdir(parents=True)
        (self.stoch / "LICENSE.txt").write_text("Stoch license")
        rows = [{"question_id": n, "lean_statement": "theorem Q%d : True := by sorry" % n,
                 "informal_statement": "Exercise %d" % n} for n in (38, 57)]
        (self.stoch / "statements.json").write_text(json.dumps(rows))
        leet = self.cache / "leetcode-rust-lean" / self.tools["LEET"]
        leet.mkdir(parents=True)
        (leet / "LICENSE").write_text("Leetcode license")
        self.parquet = leet / "data/programs/train.parquet"
        self.parquet.parent.mkdir(parents=True)

    @staticmethod
    def program_rows(tasks):
        return [{"task_id": task, "lean_function": "Demo.Solver.solve", "lean_types": "structure Input",
                 "lean_funs": "def solve := 1", "lean_funs_external": None, "lean_specs": "theorem spec : True := by sorry",
                 "rust_solution": "fn solve() {}", "test_cases": ["123"], "hidden_trajectory": "omit", "description": task}
                for task in tasks]

    def prepare(self):
        argv = [str(SCRIPT)]
        for name, value in self.options.items():
            argv.extend(["--" + name, str(value)])
        with patch.object(sys, "argv", argv), patch("urllib.request.urlopen", side_effect=AssertionError("unexpected network access")):
            runpy.run_path(str(SCRIPT), run_name="__main__")
