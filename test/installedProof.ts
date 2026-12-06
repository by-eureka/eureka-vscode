import * as vscode from 'vscode';
import * as assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import * as http from 'node:http';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import type { Frame, Page } from 'playwright-core';

async function managedSetup(expectedDigest: string) {
  const extension = vscode.extensions.getExtension('by-eureka.eureka-lean')!;
  const { dockerImages, dockerSourceCommit } = JSON.parse(await fs.readFile(path.join(extension.extensionPath, 'runtime-lock.json'), 'utf8'));
  if (process.env.EUREKA_UPGRADE_PHASE !== 'seed') assert.equal(dockerImages.core, expectedDigest);
  let started = false, finished = false;
  const events = vscode.tasks.onDidStartTaskProcess(e => {
    if (e.execution.task.definition.type === 'eureka-setup') started = true;
  });
  let exitCode: number | undefined;
  const completion = vscode.tasks.onDidEndTaskProcess(e => {
    if (e.execution.task.definition.type === 'eureka-setup') exitCode = e.exitCode;
  });
  try {
    const setup = vscode.commands.executeCommand('eureka.setup').then(() => { finished = true; });
    // Choose the first runtime in the actual setup picker in this isolated window.
    for (let i = 0; i < 150 && !started && !finished; i++) {
      await delay(200);
      if (!started && !finished) await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
    }
    assert.ok(started, 'Setup started the Docker download task');
    await setup;
    assert.equal(exitCode, 0, 'Docker must pull the packaged runtime without a registry login');
    const [inspected] = JSON.parse(execFileSync('docker', ['image', 'inspect', dockerImages.core], { encoding: 'utf8' }));
    assert.equal(inspected.Config.Labels['org.opencontainers.image.revision'], dockerSourceCommit, 'Downloaded runtime matches the recorded source');
    const expectedId = inspected.Id;
    assert.equal(vscode.workspace.getConfiguration('eureka').get('image'), expectedId, 'Setup verified the sample and selected the pinned download');
  } finally { events.dispose(); completion.dispose(); }
}

interface ProofEdit { file: string; before: string; after: string }

async function launchInNewRun(launch: () => Thenable<unknown>) {
  const runs = path.join(process.env.EUREKA_SMOKE_PROFILE!, 'User/globalStorage/by-eureka.eureka-lean/runs');
  const list = () => fs.readdir(runs).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const prior = new Set(await list());
  await launch();
  for (let i = 0; i < 150; i++) {
    const id = (await list()).find(value => !prior.has(value));
    if (id && await fs.stat(path.join(runs, id, 'run.json')).catch(() => undefined)) return path.join(runs, id);
    await delay(100);
  }
  throw new Error('Controller did not create a new run');
}

async function proveAndReview(root: string, edits: ProofEdit[], launch: () => Thenable<unknown>, checkPartial = false) {
  const run = await launchInNewRun(launch);
  let hashes: Record<string, string> | undefined;
  for (let i = 0; i < 480; i++) {
    const record = JSON.parse(await fs.readFile(path.join(run, 'run.json'), 'utf8'));
    if (record.status === 'completed') {
      const receipts = Object.values(record.receipts ?? {}) as { status: string; hashes: Record<string, string> }[];
      hashes = receipts.find(receipt => receipt.status === 'verified')?.hashes;
      if (hashes) break;
    }
    if (['failed', 'stopped', 'unfinished'].includes(record.status)) break;
    await delay(250);
  }
  assert.ok(hashes, await fs.readFile(path.join(run, 'run.log'), 'utf8'));
  const expectedHashes = Object.fromEntries(edits.map(edit => [edit.file, createHash('sha256').update(edit.after).digest('hex')]));
  assert.deepEqual(hashes, expectedHashes, 'Receipt covers the exact verified source of every selected module');
  async function checkWorkspace(state: 'before' | 'after') {
    for (const edit of edits) assert.equal(await fs.readFile(path.join(root, edit.file), 'utf8'), edit[state], edit.file);
  }
  await checkWorkspace('before');
  await vscode.commands.executeCommand('eureka.reviewChanges');
  if (edits.length > 1) {
    const helper = edits[1];
    const doc = await vscode.workspace.openTextDocument(path.join(root, helper.file));
    const note = '-- changed during review\n';
    const change = new vscode.WorkspaceEdit();
    change.insert(doc.uri, doc.positionAt(helper.before.length), note);
    assert.ok(await vscode.workspace.applyEdit(change));
    assert.ok(await doc.save());
    await vscode.commands.executeCommand('eureka.applyReviewedChanges');
    assert.equal(await fs.readFile(path.join(root, edits[0].file), 'utf8'), edits[0].before, 'Conflicting batch left the primary untouched');
    assert.equal(await fs.readFile(doc.uri.fsPath, 'utf8'), helper.before + note, 'Review preserved the user edit');
    const restore = new vscode.WorkspaceEdit();
    restore.delete(doc.uri, new vscode.Range(doc.positionAt(helper.before.length), doc.positionAt(doc.getText().length)));
    assert.ok(await vscode.workspace.applyEdit(restore));
    assert.ok(await doc.save());
  }
  if (checkPartial) {
    await withDashboard(async frame => {
      await frame.getByRole('tab', { name: /Changes/ }).click();
      await frame.locator('.review-file').filter({ hasText: edits[0].file }).click();
      await frame.locator('#diff-filename').filter({ hasText: edits[0].file }).waitFor();
      await frame.getByRole('button', { name: 'Accept file & save', exact: true }).click();
      await frame.locator('#review-description').filter({ hasText: '2 files · 1 accepted' }).waitFor();
      await frame.getByRole('tab', { name: 'Task', exact: true }).click();
      await frame.getByText('1 of 2 files accepted', { exact: true }).waitFor();
      assert.equal(await fs.readFile(path.join(root, edits[0].file), 'utf8'), edits[0].after);
      assert.equal(await fs.readFile(path.join(root, edits[1].file), 'utf8'), edits[1].before);
      await frame.getByRole('button', { name: 'Continue review' }).click();
      await frame.locator('.review-file').filter({ hasText: edits[1].file }).click();
      await frame.locator('#diff-filename').filter({ hasText: edits[1].file }).waitFor();
      await frame.getByRole('button', { name: 'Accept file & save', exact: true }).waitFor();
    });
    console.log('PASS The installed review counted one saved module and preserved the other for review');
  }
  await vscode.commands.executeCommand('eureka.applyReviewedChanges');
  await checkWorkspace('after');
  await vscode.commands.executeCommand('eureka.undoReviewedChanges');
  await checkWorkspace('before');
  console.log('PASS verified, applied and restored ' + edits.map(edit => edit.file).join(', '));
  return run;
}

async function withWorkbench(action: (page: Page) => Promise<void>) {
  const { chromium } = await import('playwright-core');
  const portFile = path.join(process.env.EUREKA_SMOKE_PROFILE!, 'DevToolsActivePort');
  const [port] = (await fs.readFile(portFile, 'utf8')).split('\n');
  assert.match(port, /^\d+$/);
  const browser = await chromium.connectOverCDP('http://127.0.0.1:' + port);
  try {
    const page = browser.contexts().flatMap(context => context.pages()).find(page => page.url().includes('workbench.html'));
    assert.ok(page, 'Find the isolated VS Code workbench');
    page.setDefaultTimeout(15000);
    await action(page);
  } finally { await browser.close(); }
}

async function chooseWorkflowFor(launch: () => Thenable<unknown>, whileChoosing?: () => void) {
  await withWorkbench(async page => {
    const widget = page.locator('.quick-input-widget:visible');
    async function chooseWorkflow() {
      await widget.getByText('Eureka: choose a workflow', { exact: true }).waitFor();
      whileChoosing?.();
      await widget.getByText('autoprove', { exact: true }).click();
      await widget.getByText('Eureka: autoprove', { exact: true }).waitFor();
      await widget.locator('input:visible').press('Enter');
    }
    await Promise.all([launch(), chooseWorkflow()]);
  });
}

async function withDashboard(action: (frame: Frame) => Promise<void>) {
  await vscode.commands.executeCommand('eureka.openDashboard');
  // Attach the browser driver before VS Code creates the isolated webview frame.
  await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
  await withWorkbench(async page => {
    await vscode.commands.executeCommand('eureka.openDashboard');
    for (let i = 0; i < 150; i++) {
      for (const frame of page.frames()) {
        const task = frame.locator('body[data-layout="editor"] button[data-tab="task"]');
        if (!await task.isVisible()) continue;
        await action(frame);
        return;
      }
      await delay(100);
    }
    const frames = await Promise.all(page.frames().map(frame => frame.evaluate(() => ({
      url: location.protocol, title: document.title, layout: document.body?.dataset.layout,
      tabs: document.querySelectorAll('button[data-tab]').length, frames: document.querySelectorAll('iframe').length,
    }))));
    throw new Error('The installed dashboard did not show its Task tab: ' + JSON.stringify(frames));
  });
}

async function continueFromResult() {
  await withDashboard(async frame => {
    await frame.getByRole('tab', { name: 'Task', exact: true }).click();
    await frame.getByLabel('Continue from this result').check();
    const prompt = frame.getByLabel('Task instructions');
    await prompt.fill('Submit the saved proof without changing either file.');
    const nextDraft = 'Explain the second proof next.';
    // Enter the next draft in the submit event, before the host can acknowledge the launch.
    await prompt.evaluate((field: HTMLTextAreaElement, draft) => {
      field.form!.addEventListener('submit', () => {
        field.value = draft;
        field.dispatchEvent(new Event('input', { bubbles: true }));
      }, { once: true });
    }, nextDraft);
    await frame.getByRole('button', { name: 'Send task', exact: true }).click();
    await frame.locator('#composer.pending').waitFor({ state: 'detached' });
    assert.equal(await prompt.inputValue(), nextDraft, 'The launching controller preserved the next task draft');
  });
}

async function twoModuleProject(workspace: string, original: ProofEdit) {
  const root = await fs.mkdtemp(path.join(workspace, 'multi-'));
  await fs.mkdir(path.join(root, 'Proofs'));
  for (const file of ['lean-toolchain', 'lakefile.toml', 'lake-manifest.json', 'config.json', 'Proofs.lean', 'Proofs/Challenge.lean']) {
    await fs.copyFile(path.join(workspace, file), path.join(root, file));
  }
  const helper = 'theorem helper_comm (a b : Nat) : a + b = b + a := ';
  const edits = [
    { file: original.file, before: 'import Proofs.Helper\n\n' + original.before,
      after: 'import Proofs.Helper\n\n' + original.after.replace('Nat.add_comm a b', 'helper_comm a b') },
    { file: 'Proofs/Helper.lean', before: helper + 'by\n  sorry\n', after: helper + 'Nat.add_comm a b\n' },
  ];
  await fs.writeFile(path.join(root, 'proof-files.json'), JSON.stringify(edits.map(edit => edit.file)));
  for (const edit of edits) await fs.writeFile(path.join(root, edit.file), edit.before);
  return { root, edits };
}

/** Exercise public commands, a scripted Responses provider and the real verifier. */
export async function installedProof(workspace: string, image: string) {
  assert.ok(process.env.EUREKA_INSTALLED_ROOT && process.env.EUREKA_SMOKE_PROFILE);
  const file = 'Proofs/Solution.lean', original = path.join(workspace, file);
  const before = await fs.readFile(original, 'utf8');
  const proof = before.replace('by\n  sorry', 'Nat.add_comm a b').replace('by\n  sorry', 'Nat.two_mul n');
  const single = { file, before, after: proof };
  let edits = [single];
  let requests = 0;
  const userMessages: string[] = [];
  let modelStep: 'prove' | 'submitSeed' | 'diagnose' | 'wait' = 'prove';
  const diagnosticName = 'missingLemmaForEurekaTrace';
  const server = http.createServer(async (req, res) => {
    if (req.url !== '/responses' || req.method !== 'POST') { res.writeHead(404).end(); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString()) as { input: { role?: string; content?: { text?: string }[] }[] };
    userMessages.push(body.input.filter(item => item.role === 'user').flatMap(item => item.content ?? []).map(part => part.text).join('\n'));
    const call = (name: string, args: object, index = 0) => ({ type: 'function_call', call_id: `call-${requests}-${name}-${index}`, name, arguments: JSON.stringify(args) });
    requests++;
    if (modelStep === 'wait') return;
    let calls;
    if (modelStep === 'diagnose') {
      const helper = edits[1];
      calls = [call('write_file', { path: helper.file, content: helper.before.replace('  sorry', '  exact ' + diagnosticName) }),
        call('lean_update', { path: helper.file }), call('lean_sync', { path: helper.file })];
      modelStep = 'wait';
    } else if (modelStep === 'submitSeed') {
      calls = [call('submit', {})];
    } else {
      calls = [...edits.map((edit, index) => call('write_file', { path: edit.file, content: edit.after }, index)), call('submit', {})];
    }
    const events = calls.map(item => ({ type: 'response.output_item.done', item }));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end([...events, { type: 'response.completed', response: { usage: { input_tokens: 10, output_tokens: 7 } } }].map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const config = vscode.workspace.getConfiguration('eureka');
  try {
    const address = server.address(); assert.ok(address && typeof address === 'object');
    for (const [name, value] of Object.entries({ ...(process.env.EUREKA_VERIFY_MANAGED_SETUP ? {} : { executionBackend: 'docker', image }), baseUrl: `http://127.0.0.1:${address.port}`, model: 'fixture', noBearerAuth: true, logprobs: false, maxTurns: 3, agents: 1 })) {
      await config.update(name, value, vscode.ConfigurationTarget.Global);
    }
    if (process.env.EUREKA_VERIFY_MANAGED_SETUP) await managedSetup(image);
    await proveAndReview(workspace, edits, () => vscode.commands.executeCommand('eureka.runAtSelection',
      vscode.Uri.file(original), new vscode.Range(0, 0, 2, 0), 'autoprove'));
    assert.ok(requests > 0, 'Single-file proof reached the model fixture');
    if (process.env.EUREKA_UPGRADE_PHASE !== 'seed') {
      const firstTheorem = before.split('\n').slice(0, 2).join('\n') + '\n';
      assert.ok(userMessages[0].includes(`Focus on this passage in ${file} (lines 1–2). The editable scope is the whole file; review the resulting diff.\n\n${firstTheorem}`),
        'The controller sends the selected declaration and its inclusive lines in the model request');
      const editor = await vscode.window.showTextDocument(vscode.Uri.file(original));
      const secondTheorem = new vscode.Selection(3, 0, 4, 7);
      editor.selection = secondTheorem;
      const secondPassage = editor.document.getText(secondTheorem);
      const nextRequest = requests;
      await proveAndReview(workspace, edits, () => chooseWorkflowFor(() => vscode.commands.executeCommand('eureka.runSelection'),
        () => { editor.selection = new vscode.Selection(0, 0, 0, 0); }));
      assert.ok(userMessages[nextRequest].includes(`Focus on this passage in ${file} (lines 4–5). The editable scope is the whole file; review the resulting diff.\n\n${secondPassage}`));
      console.log('PASS Moving the caret while choosing a workflow preserved the original passage in the controller request');
      const project = await twoModuleProject(workspace, single);
      edits = project.edits;
      const priorRequests = requests;
      const files = edits.map(edit => vscode.Uri.file(path.join(project.root, edit.file)));
      await vscode.window.showTextDocument(vscode.Uri.file(original));
      const parent = await proveAndReview(project.root, edits, () => chooseWorkflowFor(() =>
        vscode.commands.executeCommand('eureka.runFolder', vscode.Uri.file(path.join(project.root, 'Proofs')))), true);
      assert.ok(requests > priorRequests, 'Two-module proof reached the model fixture');

      modelStep = 'submitSeed';
      const followup = await proveAndReview(project.root, edits, continueFromResult);
      const history = JSON.parse(await fs.readFile(path.join(followup, 'run.json'), 'utf8'));
      assert.equal(history.parentRun, path.basename(parent));
      for (const edit of edits) assert.equal(await fs.readFile(path.join(followup, 'seed', edit.file), 'utf8'), edit.after);
      console.log('PASS The installed dashboard continued from both saved modules and Lean verified them without a model edit');

      modelStep = 'diagnose';
      const beforeStop = requests;
      const run = await launchInNewRun(() => chooseWorkflowFor(() => vscode.commands.executeCommand('eureka.runFiles', files[0], files)));
      try {
        for (let i = 0; i < 480 && requests < beforeStop + 2; i++) await delay(250);
        assert.equal(requests, beforeStop + 2, 'The controller returned the Lean tool results to the waiting model');
        const helper = edits[1], helperUri = vscode.Uri.file(path.join(project.root, helper.file));
        const line = helper.before.split('\n').findIndex(source => source.includes('sorry'));
        assert.ok(line > 0);
        await withDashboard(async frame => {
          await frame.getByRole('tab', { name: 'Task', exact: true }).click();
          await frame.getByRole('button', { name: /Check Lean.*Helper\.lean/ }).click();
          await frame.locator('#inspector-body .detail-text').filter({ hasText: diagnosticName }).waitFor();
          await frame.getByRole('button', { name: 'Show in Problems' }).click();
          const finding = () => vscode.languages.getDiagnostics(helperUri).find(d =>
            d.source === 'Eureka candidate' && d.message.includes(diagnosticName));
          for (let i = 0; i < 100 && !finding(); i++) await delay(50);
          assert.equal(finding()?.severity, vscode.DiagnosticSeverity.Error);
          assert.equal(finding()?.range.start.line, line);
          await frame.getByRole('button', { name: 'Open source ↗' }).click();
          const sourceOpened = () => vscode.window.activeTextEditor?.document.uri.fsPath === helperUri.fsPath &&
            vscode.window.activeTextEditor.selection.active.line === line;
          for (let i = 0; i < 100 && !sourceOpened(); i++) await delay(50);
          assert.ok(sourceOpened(), 'Trace inspector opened the original proof file on its diagnostic line');
        });
        assert.equal(await fs.readFile(helperUri.fsPath, 'utf8'), helper.before);
        console.log('PASS The installed trace inspector showed the Lean error, populated Problems and opened its source line');
      } finally {
        await vscode.commands.executeCommand('eureka.stop');
      }
      let record;
      for (let i = 0; i < 240; i++) {
        record = JSON.parse(await fs.readFile(path.join(run, 'run.json'), 'utf8'));
        if (!['starting', 'running', 'stopping'].includes(record.status)) break;
        await delay(250);
      }
      assert.equal(record.status, 'stopped', 'The installed extension persisted the cancellation');
      assert.deepEqual(record.files, edits.map(edit => edit.file));
      for (const edit of edits) assert.equal(await fs.readFile(path.join(project.root, edit.file), 'utf8'), edit.before);
      console.log('PASS Stop saved the terminal status and preserved both workspace modules');
    }
  } finally { server.close(); server.closeAllConnections(); }
}
