#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
profile=${1:-core}
[[ "$profile" = core || "$profile" = mathlib ]] || { echo 'Choose core or mathlib.' >&2; exit 1; }
image=${IMAGE:-eureka-vscode-runtime:dev-$profile}
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
source_dir="$stage/source"
python3 scripts/prepare-harness.py "$source_dir"
beam_revision=$(git -C "$source_dir" rev-parse HEAD:lean-beam)
revision=$(git rev-parse HEAD)
cp runtime/{runtime.Dockerfile,runtime.Dockerfile.dockerignore,controller.py,preflight.py,SECCOMP-LICENSE,verifier-seccomp.json} "$source_dir/harness/deploy/"
cp LICENSE "$source_dir/harness/deploy/EUREKA-LICENSE"
docker build --target "$profile" --build-arg "BEAM_REV=$beam_revision" --build-arg "EUREKA_REVISION=$revision" \
  -f "$source_dir/harness/deploy/runtime.Dockerfile" -t "$image" "$source_dir"
echo "Built $image. In Eureka setup choose Use an existing runtime image."
