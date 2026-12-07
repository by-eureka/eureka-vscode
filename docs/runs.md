# Review and manage runs

## Follow a live run

Open the Eureka sidebar or **Eureka: Show Runs and Trajectory**. **Task** shows the instructions, phase and result. **Trace** shows one row per model turn. Expand a turn to inspect tool input, output, Lean diagnostics, the model request or provider-returned reasoning. Search loaded turns, filter by agent, or select a point on the token chart. Scrolling up pauses following. **Jump to latest** resumes it.

Use **Full record** or **Raw JSONL** for detail beyond the bounded live view. For a Lean diagnostic, choose **Show in Problems** in the tool inspector. **Open source** takes you to the corresponding line of the workspace file. Closing the dashboard leaves an active run running. **Eureka: Stop Run and Save Candidate** asks the controller to stop and capture available work.

Lean command batches show a count of successful checks. A raw response with no Lean verdict is listed separately. Open the tool row for the recorded command, diagnostics and any shortened preview.

## Read the verification result

| What you see | What it establishes |
| --- | --- |
| Verified candidate from an owned run | The independent verifier accepted the named obligations against the captured project. Eureka checks the saved candidate's SHA-256 receipt before applying it. |
| Report, partial candidate or old run without a receipt | You can inspect the work. Its saved source has no verified receipt for acceptance as a certified proof. |
| Imported trace | Status and tool output are claims from the imported file. The extension can display them without a model account or runtime. |

Recheck the proof after changing dependencies or the project around it. A verified theorem also says nothing about side effects of other Lean declarations in the file.

## Review, accept and undo

1. Open **Review changes**. Inspect the file list, verification label and diff. **Full comparison** opens two read-only plaintext snapshots so reviewing generated Lean doesn't run it.
2. Choose **Accept & save** for the selected file or **Accept all & save** for a multi-file review. After saving part of a result, the Task tab shows how many files you accepted. Choose **Continue review** to open the remaining changes. Acceptance writes executable Lean source into the open project. Normal Lean tooling may elaborate it. **Discard changes** dismisses the proposal and keeps the saved run available under **Review again**.
3. Use **Undo accepted changes** to restore the previous contents. An edit made since acceptance can prevent automatic Undo. If the project changed during a review, reopen its folder, choose **Refresh comparison** and inspect the current diff.

When a lead attempt saves a candidate in a workspace proof run, **Continue from this result** starts a new model run with its own copy and the same proof files. Once it starts, you can delete the earlier run. If the candidate is missing or its recorded checksum has changed, Eureka stops before contacting the model.

## Find a previous run

Open **Eureka: Browse Runs**. Search tasks, files, models and projects. Filters and date sorting apply across saved history. Use **Next** and **Previous** to page through matches while active runs continue to update. Use the star to pin a run, the pencil to rename it, or **Eureka: Switch Run** to open a searchable picker.

A failed launch can have a run log before it has a trace. Open the log for the controller diagnostic. An unfinished run started and may have saved a candidate.

Owned runs live under `runs/<uuid>/` in the extension host's private VS Code global storage. Look for `run.json`, `run.log`, `trace.jsonl`, the project snapshot and `store/`. Requests and traces can contain private project source and model output. To read a CLI trace, run **Eureka: Open JSONL Trajectory** and select its file. Keep associated request and response files in the run directory to inspect them.

## Delete a run or recover after disconnect

**Eureka: Delete Saved Runs** lets you select runs and confirm deletion. For owned runs this removes saved traces, snapshots and candidates. Accepted workspace edits are separate. For an imported trace it removes the history entry only.

Stop active runs before deleting them. If the window lost contact with a controller, return to the original session to confirm it exited. Ambiguous detached runs are protected from deletion. For recovery and trust details, read the [security review](../SECURITY_REVIEW.md#trust-boundaries-and-remaining-limits).
