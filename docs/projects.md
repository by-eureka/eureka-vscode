# Work on a Lake project

Open the Lake project on a [configured extension host](setup.md). For a runnable example with proof targets already chosen, follow [Run your first proof](first-proof.md).

## Configure proof targets

Save your files and run **Eureka: Configure Project Proof Targets**. Select the Lean files an agent may edit and enter the fully qualified theorem names you need checked. The wizard writes `.eureka/project.json`. For example, [the local demo’s configuration](../examples/local-demo/.eureka/project.json) makes `Demo.lean` editable and requires both `Demo.add_comm_nat` and `Demo.two_mul_eq`.

List every required declaration, including obligations in imported files. To check definitions, add their names under `verification.definition_names`. A definitions-only project can have an empty `theorem_names` list in the file. Review the statement and permitted axioms before starting.

Eureka also reads harness templates with a root `config.json` and optional `proof-files.json`. Automatic snapshots support root-layout Lake projects with TOML or Lean build files. Keep the project's toolchain and manifest. Projects with a custom `srcDir`, external path dependencies or extra build inputs need an explicitly prepared template and a matching runtime.

Automatic snapshots import every configured proof file, even for a single-file run. If a file moves, run **Eureka: Configure Project Proof Targets** to update the list.

## Choose a file and scope

In **Eureka: Open Home**, choose **Choose proof file…** to find a configured file, including one in a nested Lake project. The project card shows its compiler and whether the active file is a proof target.

| Start from | What the scope selects |
| --- | --- |
| A declaration or highlighted passage | CodeLens or **Eureka: Ask about Selection** puts that passage in the prompt. The configured file remains editable. |
| A Lean file | **Eureka: Run Workflow on Current File** selects that file. |
| Files or a folder in Explorer | The context action selects configured proof files within the selection. |
| The whole project | **Eureka: Run Workflow on Project** includes every configured proof file. |

You can move the cursor while choosing a workflow. Eureka keeps the passage you originally selected. If the proof file changes before launch, select the passage again.

Verification checks all configured obligations even when you narrow the edit scope. Choose project scope if completing the proof requires edits in several files. For CodeLens, enable **Editor: Code Lens** and let the Lean extension finish processing declarations. You can also use the Command Palette or the sidebar composer. In the composer, Enter sends and Shift+Enter adds a line.

## Choose a workflow

| Goal | Workflow |
| --- | --- |
| Complete proofs or work through a proof with guidance | `autoprove` or `prove` |
| Try to prove a conjecture false | `disprove`. Choose the configured theorem to negate. |
| Draft a statement or translate informal material | `draft`, `formalize` or `autoformalize` |
| Improve or shorten an existing proof | `refactor` or `golf` |
| Inspect, troubleshoot or explain source | `review`, `diagnose` or `learn` |
| Save a finished proof or report remaining work | `checkpoint` |

Enter a task that names the desired result, for example “Explain why the induction hypothesis applies to this case.” See [Read the verification result](runs.md#read-the-verification-result) before using a proposed change.

## Translate notes into Lean

1. Open a Lean file in the destination project. Run **Eureka: Autoformalize Notes into Lean** and select Markdown, plain text, LaTeX, or a folder of those files. The input limit is 128 UTF-8 files, 4 MiB per file and 64 MiB total.
2. Choose a **new** output folder under a declared Lean library and enter any conventions. Review the proposed file count before starting. Eureka copies the selected text into the run snapshot and maps each note to a proposed Lean module.
3. Review coverage, assumptions and proof holes. A translation report needs mathematical review even when the code type-checks. Use **Accept & save** for one file or **Accept all & save** to create the modules. Undo can remove a newly created module while its contents still match the accepted proposal.

To prove obligations in the resulting modules, configure them as proof targets. For larger examples and their specific Mathlib or Aeneas requirements, see the [dataset playground](../examples/datasets.md).
