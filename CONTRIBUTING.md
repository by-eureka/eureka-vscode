# Contribute to Eureka for VS Code

Work from `dev`, track the change in an issue, and target the PR at `dev`. Merge after required checks pass. Stable promotion requires explicit approval. Use separate development checkouts, packages and image tags for the extension and the harness. Preserve dependencies used by active runs.

## Build and test the extension

Use Node 22.13+ and run these commands from the repository root:

~~~sh
npm ci
npm test
npm run package
~~~

The build produces platform VSIX files, `SHA256SUMS` and `build-info.json`. For a preview keep `0.1.0` and use the commit and checksum to distinguish builds. To debug, open the checkout in VS Code and launch the included F5 configuration.

| Change to test | Check |
| --- | --- |
| Trace parsing, project snapshots, settings or dashboard behavior | `npm test` compiles the extension and runs the automated tests. |
| VS Code API or toolchain updates | `npm run compile` checks the minimum supported API. `npm run check:current-api` checks the same source against the newer declarations pinned in the lockfile. CI installs the generated VSIX on both the minimum and stable editors. |
| Editor commands, review, save or Undo | `npm run test:host` launches an isolated VS Code profile. On headless Linux use `xvfb-run -a npm run test:host`. Set `EUREKA_VSCODE_EXECUTABLE` to reuse a downloaded executable. |
| Installed VSIX or controller lifecycle | [CI jobs](.github/workflows/test.yml) install the built packages on the minimum and current VS Code, run controller regressions, and exercise the Docker proof, review and cancellation paths with a scripted model. |
| Integration with the Lean editor | [Lean host test](scripts/test-lean-host.cjs) uses a prepared Lake project, real Lean extension and a declaration fixture. Run `npm run test:lean-host`. |
| An existing runtime or provider | [Runtime test](test/runtime-e2e.cjs) uses the configured host. [Model smoke test](test/model-e2e.cjs) uses private stdin for a key and makes bounded paid requests. [Package](test/package-runtime.cjs) and [notes](test/notes-runtime.cjs) tests exercise those workflows. |

## Change a guide

Start a user-facing change by writing the reader’s task and expected outcome in the issue. Invite testers to try the example. Update the relevant guide in the same PR, use the UI’s exact command labels, and record the build and host you tried. A reader can [report a confusing step](https://github.com/by-eureka/eureka-vscode/issues/new) with just a heading, an expectation and what happened.

Keep install and navigation in the README, the first worked example in [First proof](docs/first-proof.md), and detailed procedures alongside it in `docs/`. Link to the authoritative setting, fixture or procedure when another page needs it. For a delivered version, use the checkout at `sourceCommit` in its build information. [Write the Docs principles](https://www.writethedocs.org/guide/writing/docs-principles/)

## Update the pinned harness

The extension originated in Eureka PRs [32](https://github.com/by-eureka/eureka/pull/32), [34](https://github.com/by-eureka/eureka/pull/34) and [36](https://github.com/by-eureka/eureka/pull/36). The public [harness repository](https://github.com/by-eureka/eureka) has its own release process.

[prepare-harness.py](scripts/prepare-harness.py) fetches the commit in [runtime-lock.json](runtime-lock.json), applies [harness.patch](runtime/harness.patch), and verifies the resulting Git tree. The patch includes provider redirect handling, unlimited turns and container-based verification. Both the installer and Docker build use this process.

When updating upstream, use a fresh checkout. Remove patch changes already present upstream, stage the remaining changes and record the resulting `git write-tree` along with the new base revision. Run the controller regressions and Docker integration checks before merging the pin.

## Test and promote a preview

1. Use a successful **tests** push on protected `dev`. Share that run's CI artifacts with preview testers. They install a matching VSIX and use their own package read access or a locally built image. [Tester installation](README.md#install)
2. For a runtime change, dispatch **runtime images** on `dev` for `core` with publishing enabled. The two Linux architectures must pass before the manifest is assembled. Keep the registry package private. Verify the index digest and both architectures with an authorized login, then submit the digest and runtime source commit in a lock-update PR.
3. Public promotion is on hold while the prebuilt runtime requires credentials. The [GitHub preview workflow](.github/workflows/preview.yml) takes the successful dev run ID, verifies the four CI packages and checksums, installs them in clean editors, and exercises anonymous Linux installs and verified proofs. If an earlier public preview exists, it also reopens a saved proof after upgrading.
4. After public qualification succeeds, the `release` environment reviewer can approve the commit-named GitHub prerelease. It includes the exact VSIX files, demo project, checksums, build information and attestations. A fresh runner repeats the public download and proof check. If that check fails, direct testers to the preceding known-good build and fix the failure through `dev`.

Development continues during the hold. Marketplace and Open VSX publication require publisher identities and a separately approved release version.

## Test a harness or receipt change

Run `npm run test:coverage` for the host-side unit suite. CI combines the Linux and macOS unit reports and requires every executable line in the extension TypeScript and dashboard JavaScript to run on at least one platform. CI requires complete line, branch and function coverage for candidate receipts, controller arguments and the native and Docker launchers. The Docker job installs the VSIX in a fresh editor, proves both a single-file problem and a project with two editable Lean modules, then applies and undoes the verified changes. It also checks that editing one module during review preserves both workspace files.

After compiling, run `node test/workflow-contract.cjs /path/to/eureka` against a harness checkout with the v1 workflow contract. PRs use the pinned contract revision. The nightly job reads harness `dev` to catch workflow changes while the packaged runtime stays pinned.

For Python changes, install `test/python-requirements.txt` in a virtual environment and run `bash test/python-coverage.sh` with that environment active. The `extension-python-coverage` CI artifact contains `unit.json` for isolated tests and `coverage.json` for the full suite, which also prepares a real Git checkout, reads Parquet exercises and collects preview packages. Both reports count every tracked Python program under `scripts/` and `runtime/`.
