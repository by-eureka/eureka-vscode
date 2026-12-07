#!/usr/bin/env bash
set -euo pipefail
source_dir=$1
repo=$(cd "$(dirname "$0")/.." && pwd)
python3 "$repo/scripts/prepare-harness.py" "$source_dir"
cp "$repo"/runtime/{runtime.Dockerfile,runtime.Dockerfile.dockerignore,controller.py,preflight.py,SECCOMP-LICENSE,verifier-seccomp.json} "$source_dir/harness/deploy/"
cp "$repo/LICENSE" "$source_dir/harness/deploy/EUREKA-LICENSE"
