# Runtime and model setup

The runtime checks Lean projects. The model proposes candidates. Set up the runtime first so you can diagnose Docker or dependency problems without spending model tokens.

## Choose a Docker runtime

Use the machine shown by VS Code as the extension host. In Remote SSH, that is the remote Linux machine. Run `docker info` there as the user running VS Code. Fresh Linux installations and macOS default to Docker. A Linux installation with a configured native checkout keeps using that checkout.

| Situation | What to do in **Eureka: Set Up Local Runtime** |
| --- | --- |
| Your Docker login has read access to the private GHCR image and the project uses the bundled Lean core toolchain | Choose **Lean core**. Setup pulls the digest pinned in this build and independently verifies a sample proof. |
| You have a trusted, compatible Eureka runtime image on the host | Choose **Use an existing runtime image** and enter its image name. Setup runs the same preflight and proof check. |
| Your project needs Mathlib or different compiler or package revisions | Build or obtain an image matching the project’s `lean-toolchain` and `lake-manifest.json`. Select that image on the host. |

To build the core image from this repository, use the checkout matching the VSIX and a fresh local tag. Run from the repository root:

~~~sh
image="eureka-vscode-runtime:$(git rev-parse --short HEAD)-core"
IMAGE="$image" bash scripts/build-docker-runtime.sh core
echo "$image"
~~~

Enter the printed tag in the existing-image picker. The script uses Git, Python 3 and Docker and fetches the pinned public harness source. For the bundled Mathlib profile, use `mathlib` for the build argument and a distinct tag. The [runtime lock](../runtime-lock.json) identifies the compiler, prepared package revisions and private image digest.

## Connect a model

Run **Eureka: Configure Model and API Key**. Supply the API base and exact model identifier your provider serves. Eureka appends `/responses` and expects streamed tool calls. A service exposing only `/messages` or `/chat/completions` needs a Responses-compatible gateway.

- **Authentication.** Use the provider's final HTTPS endpoint. Localhost, `127.0.0.1` and `::1` may use HTTP. Docker Desktop forwards loopback model connections to the host. The bundled controller rejects redirects. Enter bearer keys in the password prompt. VS Code stores each key in SecretStorage for that endpoint. Use **Eureka: Remove Saved API Key** to remove it. For a local endpoint without bearer authentication, choose that option in the picker.
- **Token probabilities.** Eureka requires log probabilities by default. Choose the option allowing responses without logprobs if the provider omits them on tool-only turns. The setting is `eureka.logprobs`.
- **Run length.** `eureka.maxTurns` limits turns. Set it to `0` for unlimited turns with the bundled controller. `eureka.maxOutputTokens` applies per response, including reasoning. Long runs can continue spending tokens across context compactions until you stop them.

Open VS Code Settings and search for `@ext:by-eureka.eureka-lean` to see all options and their defaults. The CLI has additional authentication options. [Harness gateway configuration](https://github.com/by-eureka/eureka/blob/main/harness/deploy/README.md#litellm-and-tapis-authentication)

## Native Linux setup

On Ubuntu, set `eureka.executionBackend` to `native` in user settings, then run **Eureka: Set Up Local Runtime**. The native backend uses a Rust controller, Docker, elan, Bubblewrap and a systemd user session.

- **Set up a managed runtime** uses the system tools and Docker access you already have. It builds the pinned harness and prepares packages in extension storage.
- **Set up runtime and missing system dependencies** can install system prerequisites on Ubuntu 24.04. Review the terminal's sudo prompts for changes such as Docker group membership or a scoped Bubblewrap AppArmor policy. Reconnect after a group change.
- **Use an existing Eureka stable checkout** selects your own built controller. Set `eureka.packagesPath` and `eureka.image` to matching dependencies and image. Read the [harness runtime guide](https://github.com/by-eureka/eureka/blob/main/harness/deploy/README.md#setup) when preparing a checkout.

### Select a runtime per project

Set `eureka.projectRuntimes` in user or remote machine settings. Use the absolute folder path as opened on that host. For example, a native Linux project can select its own image and package directory:

~~~json
{
  "eureka.projectRuntimes": {
    "/home/me/math-project": {
      "image": "eureka-lean:mathlib-435",
      "packagesPath": "/home/me/runtimes/mathlib-435/packages"
    }
  }
}
~~~

Open a Lean file in that project and run **Eureka: Check Runtime Setup**. New runs use that project's profile. Other projects use the global defaults.

## Troubleshoot setup

| Symptom | Check |
| --- | --- |
| The image pull reports `401` or `denied` | Check Docker's GHCR login and package read access on the extension host. A trusted locally built image also works. |
| Docker is unavailable | Start Docker Desktop or Engine on the host. Check access to its local Unix socket with `docker info`. |
| Setup reports a toolchain or package mismatch | Compare the project's `lean-toolchain` and `lake-manifest.json` with the selected runtime. Choose a matching image or native profile. |
| Native setup stops at systemd or Bubblewrap | Read the setup terminal for the failed check. Reconnect if prompted, then rerun setup. |
| No model output or an authentication error | Confirm the final API base, served model and key for that endpoint. Check the logprobs requirement on tool-only turns. |

For a report, include the first failed step, `sourceCommit`, extension-host OS and architecture, VS Code version and Docker version. Review logs for private source or model output before sharing them. [Report a setup problem](https://github.com/by-eureka/eureka-vscode/issues/new)

## Roll back or uninstall

Stop active runs. To roll back, reinstall a previous known-good VSIX in the same extension host, using `code --install-extension <file.vsix> --force` if needed. Reload and rerun runtime setup with the matching image.

To remove your data, remove the saved API key and delete any unwanted runs in Eureka before uninstalling the extension. Docker images and `eureka-packages-<image ID>` volumes may be shared by other installations. Remove only unused resources after their runs have finished.
