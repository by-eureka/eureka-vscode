# Working on Eureka for VS Code

Start feature branches from `dev`, track changes in issues, and target pull requests at `dev`. Merge after the required checks pass. Stable promotions require explicit approval. Keep the unreleased extension at 0.1.0 and identify a build by its commit and SHA256SUMS.

The Eureka harness has its own repository and release process. Work here must use an isolated runtime checkout and separate development image tags. Preserve existing checkouts and packages used by active runs.

## Runtime source

The plugin came from [Eureka PR #32](https://github.com/by-eureka/eureka/pull/32) and [PR #36](https://github.com/by-eureka/eureka/pull/36), including the macOS work from [PR #34](https://github.com/by-eureka/eureka/pull/34). The imported plugin and deployment commits retain their original authors. The harness source comes from the public Eureka commit in `runtime-lock.json`. The Linux installer and the Docker build both use `scripts/prepare-harness.py` to apply `runtime/harness.patch` and check the resulting Git tree before building. Neither build needs an open PR or a sibling harness checkout.

The patch carries the controller changes from the preview branches, including rejection of model-provider redirects, unlimited turns and container-based verification. To update the harness, test a new upstream commit in a fresh checkout, drop any patch changes already present upstream, and update both the base revision and the resulting tree from `git write-tree` after staging the patch. Run the controller regressions and Docker integration test before merging the update.

Run `npm ci` and `npm test` at the repository root. Build the development runtime with `bash scripts/build-docker-runtime.sh core`. The image name defaults to `eureka-vscode-runtime:dev-core`. VSIX builds and their checksums are CI artifacts. Publishing a runtime image requires a separate manual workflow invocation.

## Testing and releasing a preview

1. Merge reviewed changes into the protected `dev` branch after its required checks pass. CI builds the four VSIX packages and tests the installed extension on the minimum VS Code version and current Stable. The Docker job exercises the native proof, accept, undo and cancellation paths using a scripted Responses provider.
2. When the runtime changes, dispatch **runtime images** on `dev` with profile `core` and publishing enabled. It tests amd64 and arm64 before assembling the commit-specific registry manifest. Keep the GHCR package private. Record the index digest from the successful manifest job in `runtime-lock.json` together with its source commit. Verify the digest and both Linux architectures using an authorized registry login before merging a lock update through CI.
3. For testing with the private runtime, share the successful **tests** push run for the chosen `dev` commit. Testers use the VSIX from that run and their own package read access on the Docker host.
4. Public GitHub prereleases are on hold while the documented download requires registry access. The **GitHub preview** workflow checks anonymous installation using a successful **tests** push run for the selected commit. It validates provenance and checksums, installs all four CI artifacts on fresh Linux and Mac editors, then runs a verified proof on both Linux architectures from the packaged starter project. When an earlier public preview exists, it exercises an in-place upgrade and reopens the old proof for review.
5. After public installation succeeds, review the qualification results in the `release` environment approval screen. Approval publishes the exact artifacts as a commit-named GitHub prerelease with checksums, build information, a starter project and provenance attestations. A separate runner fetches the public download and proves the fixture again. If the public install fails, stop rollout and direct testers to the preceding known-good release. Fix forward via `dev`. A new commit produces a distinct preview tag.

Development continues through the protected `dev` branch while public promotion is on hold. Marketplace and Open VSX distribution require their own publisher identities and a separate approved release version.
