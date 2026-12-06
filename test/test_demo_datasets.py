import hashlib
import json

import pyarrow as pa
import pyarrow.parquet as pq

from demo_fixture import DemoFixture


class DemoDatasetTests(DemoFixture):
    def write_parquet(self, tasks):
        pq.write_table(pa.Table.from_pylist(self.program_rows(tasks)), self.parquet)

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

    def test_real_parquet_with_a_missing_exercise_creates_no_demo(self):
        self.write_parquet(["add-digits", "unused"])
        with self.assertRaisesRegex(ValueError, "exactly two"):
            self.prepare()
        self.assertFalse(self.demo.exists())

    def test_duplicate_parquet_task_cannot_replace_a_missing_exercise(self):
        self.write_parquet(["add-digits", "add-digits"])
        with self.assertRaisesRegex(ValueError, "exactly two"):
            self.prepare()
        self.assertFalse(self.demo.exists())
