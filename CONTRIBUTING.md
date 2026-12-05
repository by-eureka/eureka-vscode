# Working on Eureka for VS Code

Start feature branches from `dev`, track changes in issues, and target pull requests at `dev`. Merge after the required checks pass. Stable promotions require explicit approval. Keep the unreleased extension at 0.1.0 and identify a build by its commit and SHA256SUMS.

The Eureka harness has its own repository and release process. Work here must use an isolated runtime checkout and separate development image tags. Preserve existing checkouts and packages used by active runs.

## Runtime source

The plugin came from [Eureka PR #32](https://github.com/by-eureka/eureka/pull/32) and [PR #36](https://github.com/by-eureka/eureka/pull/36), including the macOS work from [PR #34](https://github.com/by-eureka/eureka/pull/34). The imported plugin and deployment commits retain their original authors. The harness source comes from the public Eureka commit in `runtime-lock.json`. The Linux installer and the Docker build both use `scripts/prepare-harness.py` to apply `runtime/harness.patch` and check the resulting Git tree before building. Neither build needs an open PR or a sibling harness checkout.

The patch carries the controller changes from the preview branches, including redirect handling, cancellation of compaction, unlimited turns and container-based verification. To update the harness, test a new upstream commit in a fresh checkout, drop any patch changes already present upstream, and update both the base revision and the resulting tree from `git write-tree` after staging the patch. Run the controller regressions and Docker integration test before merging the update.

Run `npm ci` and `npm test` at the repository root. Build the development runtime with `bash scripts/build-docker-runtime.sh core`. The image name defaults to `eureka-vscode-runtime:dev-core`. VSIX builds and their checksums are CI artifacts. Publishing a runtime image requires a separate manual workflow invocation.
