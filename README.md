# Eureka for Lean

Run a proof workflow in VS Code, watch Lean check the candidate, then review the diff before saving it to your project. Eureka runs on the machine where VS Code opens the workspace. For the command-line interface, see the [Eureka harness](https://github.com/by-eureka/eureka).

## Install

This is a development preview. You need a VSIX for your **extension host**, Docker on that host, and either read access to the private runtime image or a matching locally built image. To generate proofs, you also need a model endpoint that supports the Responses API.

| Where the workspace opens | VSIX target | Runtime |
| --- | --- | --- |
| Apple silicon Mac | `darwin-arm64` | Docker Desktop with Linux containers |
| Linux, local or Remote SSH | `linux-x64` or `linux-arm64` | Docker Engine with a local Unix socket |
| Intel Mac | `darwin-x64` | Editor install tested. Full Docker Desktop workflow is experimental. |
| Windows client | Linux target for a Remote SSH or WSL2 window | Use Docker on the Linux host. Local WSL2 integration is experimental. |

1. Sign in to GitHub and open a successful [tests run on dev](https://github.com/by-eureka/eureka-vscode/actions/workflows/test.yml?query=branch%3Adev+event%3Apush). Download and extract the Linux or Darwin artifact. It contains both architectures for that OS, `SHA256SUMS` and `build-info.json`.
2. In the extracted directory, run `shasum -a 256 -c SHA256SUMS` on macOS or `sha256sum -c SHA256SUMS` on Linux. Both entries should say `OK`. Preview packages share version `0.1.0`. The `sourceCommit` in `build-info.json` identifies your build.
3. In the window where you will open the project, run **Extensions: Install from VSIX…**, choose the file for your host, and reload if prompted.

**[Run your first proof](docs/first-proof.md)** to set up the runtime, prove two theorems, and try accepting and undoing the result.

## Use Eureka

| Task | Guide |
| --- | --- |
| <a name="runtime-setup"></a><a name="native-linux-setup"></a><a name="choose-your-model"></a>Connect Docker or a model, or diagnose a setup failure | [Runtime and model setup](docs/setup.md) |
| <a name="work-on-an-existing-project"></a><a name="autoformalize-notes"></a><a name="eureka-home"></a>Choose editable files, verify your own declarations or translate notes | [Work on a Lake project](docs/projects.md) |
| <a name="browse-and-delete-runs"></a><a name="follow-and-review-a-run"></a>Inspect a trace, interpret verification or recover a candidate | [Review and manage runs](docs/runs.md) |
| <a name="develop-and-verify"></a>Test a change or build a VSIX | [Contributor guide](CONTRIBUTING.md) |
| <a name="recovery-and-removal"></a>Roll back or remove a build | [Recovery and removal](docs/setup.md#roll-back-or-uninstall) |
| Understand workspace trust, model access and saved data | [Security review](SECURITY_REVIEW.md) |

For a correction, include the heading, build commit and what you expected in a [documentation issue](https://github.com/by-eureka/eureka-vscode/issues/new). Attribution for the reused eureka-web frontend and dependencies is in [third-party notices](THIRD_PARTY.md).
