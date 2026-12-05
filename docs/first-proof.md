# Run your first proof

Start with the [installed VSIX](../README.md#install). You will ask Eureka to fill two proof holes, inspect the candidate, save it, and undo the edit.

## Open the sample

Get the source at the `sourceCommit` from your artifact’s `build-info.json`. On the extension host, clone the repository and replace `YOUR_BUILD_COMMIT` with that value:

~~~sh
git clone https://github.com/by-eureka/eureka-vscode.git
cd eureka-vscode
git checkout --detach YOUR_BUILD_COMMIT
~~~

In VS Code, open [test/fixtures/core](../test/fixtures/core) **as the workspace folder** and trust the sample you just checked out. Open `Proofs/Solution.lean`. You should see `add_comm_nat` and `two_mul_eq`, each with a `sorry`. Both are already listed in the [project configuration](../test/fixtures/core/config.json).

## Check the runtime

Start Docker on the extension host. In the Command Palette, run **Eureka: Set Up Local Runtime**. Choose **Lean core** if Docker is signed in to the private package with read access. For a locally built image, choose **Use an existing runtime image** and enter its name. [Runtime options and local build instructions](setup.md#choose-a-docker-runtime)

Wait for Eureka to confirm that Docker and independent Lean verification passed. This check uses a known proof and needs no model account. If it fails, resolve the [setup error](setup.md#troubleshoot-setup) before configuring a provider.

## Prove the two theorems

1. Run **Eureka: Configure Model and API Key**. Enter your provider's final API base and served model name. Choose the authentication and log-probability options your endpoint supports. [Model requirements](setup.md#connect-a-model)
2. With `Proofs/Solution.lean` active, run **Eureka: Run Workflow on Current File** and select `autoprove`. Enter “Complete both proofs while preserving their statements.” This step sends the task to your model and can incur provider charges.
3. Open the Eureka sidebar and follow **Task**. On a successful attempt, **Review changes** shows the candidate for `Proofs/Solution.lean` and its verified status. Both named obligations were checked against the original challenge. A partial result can still be inspected. [Read a verification result](runs.md#read-the-verification-result)

## Accept and undo the edit

Read the plaintext diff. Choose **Accept & save** and reopen the file to see the proofs in place of the two holes. Then choose **Undo accepted changes** before making other edits. The sample returns to its starting contents. For practice on your own code, [configure a project’s proof targets](projects.md#configure-proof-targets).
