#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export EUREKA_EXTENSION_ROOT="$(pwd -P)"
export EUREKA_PYTHON_COVERAGE_DIR="$EUREKA_EXTENSION_ROOT/coverage/python"
export COVERAGE_RCFILE="$EUREKA_EXTENSION_ROOT/test/python-coverage.ini"
mkdir -p "$EUREKA_PYTHON_COVERAGE_DIR"
python_bin="${PYTHON:-python3}"
files=()
while IFS= read -r -d '' file; do
  files+=("$file")
done < <(git ls-files -z -- 'scripts/*.py' 'runtime/*.py')
"$python_bin" -m coverage erase
"$python_bin" -m coverage run -m unittest discover -s test -p 'test_unit_*.py' -v
"$python_bin" -m coverage combine
"$python_bin" -m coverage json -o "$EUREKA_PYTHON_COVERAGE_DIR/unit.json" "${files[@]}"
"$python_bin" -m coverage report --fail-under=71 "${files[@]}"
"$python_bin" -m coverage report --fail-under=100 runtime/controller.py runtime/preflight.py scripts/native-controller.py scripts/release/pin-core.py scripts/release/collect.py
"$python_bin" -m coverage erase
"$python_bin" -m coverage run -m unittest discover -s test -p 'test_*.py' -v
"$python_bin" -m coverage combine
"$python_bin" -m coverage json -o "$EUREKA_PYTHON_COVERAGE_DIR/coverage.json" "${files[@]}"
"$python_bin" -m coverage report --fail-under=100 "${files[@]}"
