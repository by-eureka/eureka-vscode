import json
from unittest.mock import Mock, patch

from demo_fixture import DemoFixture


class DemoWorkspaceUnitTests(DemoFixture):
    def test_ambiguous_or_missing_stochastic_exercise_leaves_no_demo(self):
        self.parquet.touch()
        statements = self.stoch / "statements.json"
        first, second = json.loads(statements.read_text())
        for rows in ([first, {**first, "lean_statement": "wrong exercise"}, second], [second]):
            with self.subTest(rows=rows):
                statements.write_text(json.dumps(rows))
                with patch("pyarrow.parquet.read_table") as table, self.assertRaisesRegex(ValueError, "StochBench"):
                    self.prepare()
                table.assert_not_called()
                self.assertFalse(self.demo.exists())

    def test_validates_selected_programs_before_writing_exercises(self):
        result = Mock()
        result.to_pylist.return_value = self.program_rows(["reverse-integer", "reverse-integer"])
        self.parquet.touch()
        with patch("pyarrow.parquet.read_table", return_value=result), self.assertRaisesRegex(ValueError, "exactly two"):
            self.prepare()
        self.assertFalse(self.demo.exists())

    def test_rerun_builds_all_targets_and_preserves_edited_files_and_package_links(self):
        table = Mock()
        table.to_pylist.return_value = self.program_rows(["reverse-integer", "add-digits"])
        table.to_pylist.return_value[0]["lean_funs_external"] = "def helper := 1"
        self.parquet.touch()
        solution = self.demo / "datasets/stochbench/q38/Proofs/Solution.lean"
        solution.parent.mkdir(parents=True)
        solution.write_text("-- local proof\n")
        packages = self.demo / "datasets/stochbench/q38/.lake/packages"
        packages.parent.mkdir()
        packages.symlink_to(self.root / "unavailable-packages", target_is_directory=True)
        with patch("pyarrow.parquet.read_table", return_value=table) as reader:
            self.prepare()
            self.prepare()
        self.assertEqual(reader.call_count, 2)
        reader.assert_called_with(self.parquet, filters=[("task_id", "in", ["add-digits", "reverse-integer"])])
        self.assertEqual(solution.read_text(), "-- local proof\n")
        self.assertEqual(packages.readlink(), self.root / "unavailable-packages")
        base = self.demo / "datasets"
        for project, target in (("stochbench/q38", "StochDemo.q38_coupon_collector_expected"),
                                ("stochbench/q57", "StochDemo.q57_doob_martingale"),
                                ("leetcode/add-digits", "AegisSpec.AddDigits.spec_4"),
                                ("leetcode/reverse-integer", "AegisSpec.Reverse.spec_12")):
            config = json.loads((base / project / ".eureka/project.json").read_text())
            self.assertEqual(config["verification"]["theorem_names"], [target])
        self.assertEqual((base / "leetcode/reverse-integer/Demo/Solver/Code/FunsExternal.lean").read_text(),
                         "def helper := 1")
        self.assertFalse((base / "leetcode/add-digits/Demo/Solver/Code/FunsExternal.lean").exists())

    def test_invalid_local_runtime_fails_before_loading_the_datasets(self):
        version = self.options["stoch-template"] / "lean-toolchain"
        correct = version.read_text()
        version.write_text("unexpected toolchain")
        with self.assertRaisesRegex(ValueError, "must select"):
            self.prepare()
        version.write_text(correct)
        manifest = self.options["leetcode-template"] / "lake-manifest.json"
        manifest.unlink()
        with self.assertRaisesRegex(ValueError, "pinned lake-manifest"):
            self.prepare()
        manifest.write_text("{}")
        self.options["stoch-packages"].rmdir()
        with self.assertRaisesRegex(ValueError, "Prepare dependencies"):
            self.prepare()
        self.assertFalse(self.demo.exists())
