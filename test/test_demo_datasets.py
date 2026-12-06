import hashlib
import json
from pathlib import Path
import runpy
import sys
import tempfile
import unittest
from unittest.mock import patch

import pyarrow as pa
import pyarrow.parquet as pq


SCRIPT = Path(__file__).resolve().parents[1] / "scripts/prepare-demo-datasets.py"


class DemoDatasetTests(unittest.TestCase):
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

    def write_parquet(self, tasks):
        rows = [{"task_id": task, "lean_function": "Demo.Solver.solve", "lean_types": "structure Input",
                 "lean_funs": "def solve := 1", "lean_funs_external": None, "lean_specs": "theorem spec : True := by sorry",
                 "rust_solution": "fn solve() {}", "test_cases": ["123"], "hidden_trajectory": "omit", "description": task}
                for task in tasks]
        pq.write_table(pa.Table.from_pylist(rows), self.parquet)

    def prepare(self):
        argv = [str(SCRIPT)]
        for name, value in self.options.items():
            argv.extend(["--" + name, str(value)])
        with patch.object(sys, "argv", argv), patch("urllib.request.urlopen", side_effect=AssertionError("unexpected network access")):
            runpy.run_path(str(SCRIPT), run_name="__main__")

    def test_real_parquet_creates_four_projects_and_preserves_edits_on_retry(self):
        self.write_parquet(["add-digits", "unused", "reverse-integer"])
        self.prepare()
        base = self.demo / "datasets"
        workspace = json.loads((self.demo / "EurekaExamples.code-workspace").read_text())
        self.assertEqual([f["path"] for f in workspace["folders"]], [
            ".", "datasets/stochbench/q38", "datasets/stochbench/q57", "datasets/leetcode/add-digits", "datasets/leetcode/reverse-integer",
        ])
        self.assertEqual((base / "licenses/StochBench.txt").read_text(), "Stoch license")
        for number in (38, 57):
            project = base / "stochbench" / f"q{number}"
            proof = (project / "Proofs/Solution.lean").read_text()
            self.assertIn(f"theorem Q{number}", proof)
            self.assertEqual("MeasurableSpace" in proof, number == 57)
            self.assertEqual((project / ".lake/packages").resolve(), self.options["stoch-packages"])
        for task, target in (("add-digits", "AegisSpec.AddDigits.spec_4"), ("reverse-integer", "AegisSpec.Reverse.spec_12")):
            project = base / "leetcode" / task
            config = json.loads((project / ".eureka/project.json").read_text())
            self.assertEqual(config["verification"]["theorem_names"], [target])
            self.assertEqual(config["proof_files"], ["Specs.lean"])
            self.assertTrue((project / "Demo/Solver/Code/Funs.lean").is_file())
            self.assertFalse((project / "Demo/Solver/Code/FunsExternal.lean").exists())
            self.assertNotIn("hidden_trajectory", json.loads((project / "program.json").read_text()))
            self.assertEqual((project / ".lake/packages").resolve(), self.options["aeneas-packages"])
        provenance = json.loads((base / "provenance.json").read_text())
        self.assertEqual(provenance["stochbench_revision"], self.tools["STOCH"])
        self.assertEqual(provenance["leetcode_revision"], self.tools["LEET"])
        for entry in provenance["files"]:
            self.assertEqual(hashlib.sha256((base / entry["path"]).read_bytes()).hexdigest(), entry["sha256"])
        proof = base / "stochbench/q38/Proofs/Solution.lean"
        proof.write_text("my finished proof\n")
        self.prepare()
        self.assertEqual(proof.read_text(), "my finished proof\n")

    def test_rejects_incompatible_or_incomplete_inputs(self):
        toolchain = self.options["stoch-template"] / "lean-toolchain"
        correct = toolchain.read_text()
        toolchain.write_text("wrong")
        with self.assertRaisesRegex(ValueError, "must select"):
            self.prepare()
        toolchain.write_text(correct)
        manifest = self.options["leetcode-template"] / "lake-manifest.json"
        manifest.unlink()
        with self.assertRaisesRegex(ValueError, "pinned lake-manifest"):
            self.prepare()
        manifest.write_text("{}")
        self.options["aeneas-packages"].rmdir()
        with self.assertRaisesRegex(ValueError, "Prepare dependencies"):
            self.prepare()
        self.assertFalse(self.demo.exists())
        self.options["aeneas-packages"].mkdir()
        self.write_parquet(["add-digits", "unused"])
        with self.assertRaisesRegex(ValueError, "exactly two"):
            self.prepare()
        self.assertFalse((self.demo / "EurekaExamples.code-workspace").exists())

    def test_duplicate_parquet_task_cannot_replace_a_missing_exercise(self):
        self.write_parquet(["add-digits", "add-digits"])
        with self.assertRaisesRegex(ValueError, "exactly two"):
            self.prepare()
        self.assertFalse((self.demo / "EurekaExamples.code-workspace").exists())
