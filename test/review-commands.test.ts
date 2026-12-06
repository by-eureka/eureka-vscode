import * as assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { test, type TestContext } from 'node:test';
import { candidateReceipt } from '../src/candidate';
import type { publicReview } from '../src/review';
import * as host from './fixtures/activationHost';
import { activate, profile } from './fixtures/testExtension';

const before = 'theorem demo : True := by sorry\n', candidate = 'theorem demo : True := trivial\n';
const command = (name: string) => host.handlers.get('eureka.' + name)!();

async function openProofReview(t: TestContext, files: 'proof' | 'with helper' | 'new proof' = 'proof') {
  const { context, storage, state } = await profile(t);
  const root = path.join(storage, 'workspace'), id = randomUUID(), directory = path.join(storage, 'runs', id);
  const isNew = files === 'new proof', withHelper = files === 'with helper';
  const sources = [{ file: 'Proof.lean', before: isNew ? '' : before, text: candidate }];
  if (withHelper) sources.push({ file: 'Helper.lean', before: 'def n := 1\n', text: 'def n := 2\n' });
  const original = path.join(root, 'Proof.lean'), artifact = path.join(directory, withHelper ? 'candidate' : 'candidate.lean');
  await fs.mkdir(root);
  await fs.mkdir(path.join(directory, 'template'), { recursive: true });
  if (withHelper) await fs.mkdir(artifact);
  for (const source of sources) {
    if (!isNew) {
      await fs.writeFile(path.join(root, source.file), source.before);
      await fs.writeFile(path.join(directory, 'template', source.file), source.before);
    }
    await fs.writeFile(withHelper ? path.join(artifact, source.file) : artifact, source.text);
  }
  const agent = 'attempt-000001';
  await fs.writeFile(path.join(directory, 'trace.jsonl'), [
    { event: 'attempt_start', attempt: agent, role: 'Lead', label: 'Test proof' },
    { event: 'attempt_end', attempt: agent, status: 'verified', candidate: artifact },
  ].map(event => JSON.stringify({ ...event, ts_ms: 1 })).join('\n') + '\n');
  state.set('runs', [{ id, directory, root, files: sources.map(s => s.file), workflow: isNew ? 'autoformalize' : 'autoprove', newFiles: isNew ? ['Proof.lean'] : [], started: 1,
    status: 'completed', receipts: { [agent]: candidateReceipt('verified', sources) } }]);
  let lastReview: ReturnType<typeof publicReview> | undefined;
  const panel = host.window.createWebviewPanel();
  let send!: (message: unknown) => void;
  t.mock.method(panel.webview, 'onDidReceiveMessage', (listener: typeof send) => { send = listener; return host.resource(); });
  let read!: (uri: ReturnType<typeof host.Uri.file>) => string;
  t.mock.method(host.workspace, 'registerTextDocumentContentProvider', (...[_scheme, provider]: Parameters<typeof host.workspace.registerTextDocumentContentProvider>) => {
    read = provider.provideTextDocumentContent; return host.resource();
  });
  const publish = t.mock.method(panel.webview, 'postMessage', async (message: unknown) => {
    const event = message as { type: string; review?: typeof lastReview };
    if (event.type === 'state') lastReview = event.review;
    return true;
  });
  t.mock.method(host.window, 'createWebviewPanel', () => panel);
  t.mock.method(host.workspace, 'getConfiguration', () => ({
    get: (key: string, fallback?: unknown) => key === 'baseUrl' ? 'https://fixture.example/v1' : key === 'noBearerAuth' ? true : fallback,
    update: async () => {},
  }));
  const folder = t.mock.method(host.workspace, 'getWorkspaceFolder', () => ({ uri: host.Uri.file(root) }));
  const documents = sources.map(source => ({
    uri: host.Uri.file(path.join(root, source.file)), text: source.before, isDirty: false,
    getText() { return this.text; }, positionAt(offset: number) { return offset; },
    async save() { await fs.writeFile(this.uri.fsPath, this.text); this.isDirty = false; return true; },
  }));
  const find = (uri: ReturnType<typeof host.Uri.file>) => {
    const document = documents.find(doc => doc.uri.fsPath === uri.fsPath);
    assert.ok(document, uri.fsPath);
    return document;
  };
  t.mock.method(host.workspace, 'openTextDocument', async (uri: ReturnType<typeof host.Uri.file>) => uri.scheme === 'eureka-record' ? { uri } : find(uri));
  const apply = t.mock.method(host.workspace, 'applyEdit', async (edit: host.WorkspaceEdit) => {
    for (const { uri, options } of edit.creations) {
      assert.equal(options.overwrite, false);
      await fs.writeFile(uri.fsPath, '', { flag: 'wx' });
      host.workspace.textDocuments.push(find(uri));
    }
    for (const { uri, position, text } of edit.insertions) {
      assert.deepEqual(position, new host.Position(0, 0));
      const doc = find(uri);
      assert.equal(doc.text, '');
      doc.text = text;
      doc.isDirty = true;
    }
    for (const file of edit.deletions) await fs.unlink(file.fsPath);
    for (const change of edit.replacements) {
      const document = find(change.uri);
      document.text = document.text.slice(0, change.range.start) + change.text + document.text.slice(change.range.end);
      document.isDirty = true;
    }
    return true;
  });
  if (!isNew) host.workspace.textDocuments.push(...documents);
  host.workspace.isTrusted = true;
  t.after(() => { host.workspace.textDocuments.length = 0; host.workspace.isTrusted = false; });
  activate(context);
  await command('reviewChanges');
  assert.equal(lastReview?.files[0].status, 'pending', JSON.stringify(host.window.showErrorMessage.mock.calls));
  return { original, root, folder, directory, document: documents[0], helper: documents[1], artifact, apply, publish, send, read, review: () => lastReview! };
}

test('review navigation opens the selected file and its read-only comparison, then reopens a discarded result', async t => {
  const x = await openProofReview(t, 'with helper');
  const comparison = t.mock.method(host.commands, 'executeCommand', async (_name: string, ..._args: unknown[]) => {});
  const opened = t.mock.method(host.window, 'showTextDocument');
  const reviewId = x.review().id;
  x.send({ type: 'reviewFile', reviewId, file: 'Helper.lean' });
  await t.waitFor(() => assert.equal(x.review().selectedFile, 'Helper.lean'));
  x.send({ type: 'openReviewedFile', reviewId });
  await t.waitFor(() => assert.equal(opened.mock.calls.at(-1)?.arguments[0].fsPath, x.helper.uri.fsPath));
  await command('openFullComparison');
  const [name, left, right, title] = comparison.mock.calls.at(-1)!.arguments as unknown as
    [string, ReturnType<typeof host.Uri.file>, ReturnType<typeof host.Uri.file>, string];
  assert.equal(name, 'vscode.diff'); assert.match(title, /Helper.lean/);
  assert.equal(left.scheme, 'eureka-record'); assert.equal(right.scheme, 'eureka-record');
  assert.equal(x.read(left), 'def n := 1\n'); assert.equal(x.read(right), 'def n := 2\n');
  await command('discardReviewedChanges');
  const saved = async () => JSON.parse(await fs.readFile(path.join(x.directory, 'run.json'), 'utf8'));
  assert.equal((await saved()).dismissed, true);
  assert.equal(await fs.readFile(x.original, 'utf8'), before);
  await command('reviewChanges');
  assert.equal((await saved()).dismissed, false);
  await t.waitFor(() => assert.ok(x.review() && x.review().id !== reviewId));
  assert.equal(x.review().files.length, 2); assert.equal(x.apply.mock.callCount(), 0);
});

test('overlapping Apply commands write once and overlapping Undo commands restore once', async t => {
  const { original, folder, apply, review } = await openProofReview(t);
  folder.mock.resetCalls();
  await Promise.all([command('applyReviewedChanges'), command('applyReviewedChanges')]);
  assert.equal(folder.mock.callCount(), 2, "Only one Apply may inspect the workspace");
  assert.equal(apply.mock.callCount(), 1);
  assert.equal(await fs.readFile(original, 'utf8'), candidate);
  assert.equal(review().files[0].acceptedHere, true);
  await Promise.all([command('undoReviewedChanges'), command('undoReviewedChanges')]);
  assert.equal(folder.mock.callCount(), 4, "Only one Undo may inspect the workspace");
  assert.equal(apply.mock.callCount(), 2);
  assert.equal(await fs.readFile(original, 'utf8'), before);
  assert.equal(review().files[0].status, 'pending');
  assert.equal(review().busy, false);
});

for (const operation of ['applyReviewedChanges', 'undoReviewedChanges']) {
  test(operation + ' preserves an edit made during the final workspace check', async t => {
    const { folder, root, document, original, apply, review } = await openProofReview(t);
    const undo = operation === 'undoReviewedChanges';
    if (undo) await command('applyReviewedChanges');
    const base = undo ? candidate : before;
    let checks = 0;
    folder.mock.mockImplementation(() => {
      if (++checks === 2) {
        document.text = base + '-- unsaved change\n';
        document.isDirty = true;
      }
      return { uri: host.Uri.file(root) };
    });
    await command(operation);
    assert.equal(document.text, base + '-- unsaved change\n');
    assert.equal(await fs.readFile(original, 'utf8'), base);
    assert.equal(apply.mock.callCount(), undo ? 1 : 0);
    assert.match(review().error ?? '', /changed while|newer edits/);
    assert.equal(review().busy, false);
  });
}

for (const operation of ['applyReviewedChanges', 'undoReviewedChanges']) {
  test(operation + ' can retry after its first dashboard refresh fails', async t => {
    const { original, publish, apply, review } = await openProofReview(t);
    const undo = operation === 'undoReviewedChanges';
    if (undo) await command('applyReviewedChanges');
    publish.mock.mockImplementationOnce(async () => { throw new Error('View temporarily unavailable'); });
    await command(operation);
    assert.equal(await fs.readFile(original, 'utf8'), undo ? candidate : before);
    await command(operation);
    assert.equal(await fs.readFile(original, 'utf8'), undo ? before : candidate);
    assert.equal(review().busy, false);
    assert.equal(apply.mock.callCount(), undo ? 2 : 1);
  });
}

test('starting another task while Apply is checking the workspace preserves the previous file', async t => {
  const { folder, root, original, apply } = await openProofReview(t);
  let checks = 0;
  let switching: unknown;
  folder.mock.mockImplementation(() => {
    if (++checks === 2) switching = command('newTask');
    return { uri: host.Uri.file(root) };
  });
  await command('applyReviewedChanges');
  await switching;
  assert.equal(await fs.readFile(original, 'utf8'), before);
  assert.equal(apply.mock.callCount(), 0);
});

test('a failed save during batch Apply leaves only that file to retry', async t => {
  const { original, document, helper, apply, review } = await openProofReview(t, 'with helper');
  const save = t.mock.method(document, 'save');
  save.mock.mockImplementationOnce(async () => { throw new Error('Disk busy'); });
  await command('applyReviewedChanges');
  assert.deepEqual(review().files.map(f => f.status), ['unsaved', 'accepted']);
  assert.match(review().error ?? '', /Proof.lean/);
  assert.equal(await fs.readFile(original, 'utf8'), before);
  assert.equal(await fs.readFile(helper.uri.fsPath, 'utf8'), 'def n := 2\n');
  await command('applyReviewedChanges');
  assert.equal(apply.mock.callCount(), 1, 'Retry saves the existing editor contents');
  assert.equal(await fs.readFile(original, 'utf8'), candidate);
  assert.deepEqual(review().files.map(f => f.acceptedHere), [true, true]);
});

test('a new proof file can retry its first save and undo only the accepted file', async t => {
  const { original, document, apply, review } = await openProofReview(t, 'new proof');
  t.mock.method(document, 'save').mock.mockImplementationOnce(async () => false);
  await assert.rejects(fs.access(original), { code: 'ENOENT' });
  await command('applyReviewedChanges');
  assert.equal(review().files[0].status, 'unsaved');
  assert.equal(document.getText(), candidate);
  assert.equal(await fs.readFile(original, 'utf8'), '');
  await command('applyReviewedChanges');
  assert.equal(apply.mock.callCount(), 1);
  assert.equal(review().files[0].acceptedHere, true);
  assert.equal(await fs.readFile(original, 'utf8'), candidate);
  await command('undoReviewedChanges');
  assert.equal(review().files[0].status, 'pending');
  await assert.rejects(fs.access(original), { code: 'ENOENT' });
});

test('a formatter that changes a proof during save disables automatic Undo', async t => {
  const { original, document, apply, review } = await openProofReview(t);
  const formatted = candidate + '-- added by the save participant\n';
  t.mock.method(document, 'save', async () => {
    document.text = formatted;
    await fs.writeFile(original, formatted);
    document.isDirty = false;
    return true;
  });
  await command('applyReviewedChanges');
  assert.equal(review().files[0].status, 'accepted');
  assert.equal(review().files[0].acceptedHere, false);
  assert.match(review().error ?? '', /changed during saving/);
  await command('undoReviewedChanges');
  assert.equal(apply.mock.callCount(), 1);
  assert.equal(document.getText(), formatted);
  assert.equal(await fs.readFile(original, 'utf8'), formatted);
});

test('retrying an unsaved Apply preserves a manual revert in the editor', async t => {
  const { original, document, apply, review } = await openProofReview(t);
  t.mock.method(document, 'save').mock.mockImplementationOnce(async () => false);
  await command('applyReviewedChanges');
  assert.equal(review().files[0].status, 'unsaved');
  document.text = before;
  document.isDirty = true;
  await command('applyReviewedChanges');
  assert.match(review().error ?? '', /changed while/);
  assert.equal(document.getText(), before);
  assert.ok(document.isDirty);
  assert.equal(apply.mock.callCount(), 1);
  assert.equal(await fs.readFile(original, 'utf8'), before);
});

test('a candidate modified on disk after opening review requires reverification', async t => {
  const { original, artifact, apply, review } = await openProofReview(t);
  await fs.writeFile(artifact, candidate + '-- revised candidate\n');
  await command('applyReviewedChanges');
  assert.match(review().error ?? '', /candidate changed after capture/i);
  assert.equal(apply.mock.callCount(), 0);
  assert.equal(await fs.readFile(original, 'utf8'), before);
});

test('Apply can retry after the original workspace reopens', async t => {
  const { original, folder, apply, review } = await openProofReview(t);
  folder.mock.mockImplementationOnce(() => undefined);
  await command('applyReviewedChanges');
  assert.match(review().error ?? '', /Open the original project/);
  assert.equal(apply.mock.callCount(), 0);
  await command('applyReviewedChanges');
  assert.equal(await fs.readFile(original, 'utf8'), candidate);
  assert.equal(review().files[0].acceptedHere, true);
});

test('batch Undo restores the second file when the first needs a manual save', async t => {
  const { original, document, helper, review } = await openProofReview(t, 'with helper');
  await command('applyReviewedChanges');
  const save = t.mock.method(document, 'save');
  save.mock.mockImplementationOnce(async () => false);
  await command('undoReviewedChanges');
  assert.match(review().error ?? '', /Proof.lean/);
  assert.deepEqual(review().files.map(f => f.acceptedHere), [false, false]);
  assert.equal(document.getText(), before);
  assert.ok(document.isDirty);
  assert.equal(await fs.readFile(original, 'utf8'), candidate);
  assert.equal(await fs.readFile(helper.uri.fsPath, 'utf8'), 'def n := 1\n');
  assert.equal(await document.save(), true);
  assert.equal(await fs.readFile(original, 'utf8'), before);
});
