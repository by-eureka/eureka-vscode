import { test, TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { promises as nativeFs } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { HistoryRun, defaultHistoryFilter, historyPage, checkRunDeletion, deleteRunFiles, recoverRuns, writeRunMetadata, deletedRunIds, rememberRunDeletion, validHistoryRun } from '../src/runHistory';
async function temp(t: TestContext) { const root = await fs.mkdtemp(path.join(os.tmpdir(), 'eureka-history-')); t.after(() => fs.rm(root, { recursive: true, force: true })); return root; }
function run(storage: string, extra: Partial<HistoryRun> = {}): HistoryRun { const id = randomUUID(); return { id, directory: path.join(storage, 'runs', id), root: '/project', files: ['Proof.lean'], workflow: 'autoprove', started: Date.now(), status: 'completed', ...extra }; }
async function save(r: HistoryRun) { await fs.mkdir(r.directory, { recursive: true }); await fs.writeFile(path.join(r.directory, 'run.json'), JSON.stringify(r)); }
test('history searches all 1500 runs and bounds each page, with project/status filters and pinned ordering', () => {
  const runs = Array.from({ length: 1500 }, (_, i) => run('/storage', { started: i, prompt: `Prove theorem_${i}`, root: i % 2 ? '/aeneas' : '/mathlib', status: i % 3 ? 'completed' : 'failed' }));
  runs[0].pinned = true;
  let page = historyPage(runs, defaultHistoryFilter(), new Set());
  assert.equal(page.total, 1500); assert.equal(page.pages, 30); assert.equal(page.items.length, 50); assert.equal(page.items[0].id, runs[0].id); assert.equal(page.items[1].id, runs[1499].id);
  page = historyPage(runs, { ...defaultHistoryFilter(), query: 'theorem_12 aeneas', status: 'completed' }, new Set());
  assert.ok(page.matched > 0); assert.ok(page.items.every(r => r.root === '/aeneas' && r.status === 'completed' && r.title.includes('theorem_12')));
  assert.equal(historyPage(runs, { ...defaultHistoryFilter(), query: 'theorem_0', project: '/mathlib' }, new Set()).items[0].id, runs[0].id);
  assert.equal(historyPage(runs, { ...defaultHistoryFilter(), status: 'active' }, new Set([runs[88].id])).items[0].id, runs[88].id);
  assert.equal(historyPage(runs, { ...defaultHistoryFilter(), page: 10000 }, new Set()).filter.page, 29);
});
test('recovery retains older runs, validates metadata, and atomic saves do not follow run.json symlinks', async t => {
  const storage = await temp(t), records = Array.from({ length: 125 }, (_, i) => run(storage, { started: i }));
  await Promise.all(records.map(save));
  const malformed = run(storage); await save(malformed); await fs.writeFile(path.join(malformed.directory, 'run.json'), JSON.stringify({ ...malformed, prompt: { bad: true } }));
  assert.equal(validHistoryRun({ ...malformed, noteSources: {} }), false);
  const recovered = await recoverRuns(storage, records.slice(0, 100)); assert.equal(recovered.length, 25);
  const outside = path.join(storage, 'source.lean'); await fs.writeFile(outside, 'keep');
  const r = records[0]; await fs.unlink(path.join(r.directory, 'run.json')); await fs.symlink(outside, path.join(r.directory, 'run.json'));
  r.title = 'A useful proof'; await writeRunMetadata(storage, r, JSON.stringify(r));
  assert.equal(await fs.readFile(outside, 'utf8'), 'keep'); assert.equal((await recoverRuns<HistoryRun>(storage, [])).find(v => v.id === r.id)?.title, r.title);
});
test('deletion affects only owned UUID artifacts; imports, workspace files and symlink targets survive', async t => {
  const storage = await temp(t), r = run(storage); await save(r);
  const source = path.join(storage, 'workspace'); await fs.mkdir(source); await fs.writeFile(path.join(source, 'Proof.lean'), 'keep');
  await fs.symlink(source, path.join(r.directory, 'redirect'));
  await deleteRunFiles(storage, r, false);
  assert.equal(await fs.readFile(path.join(source, 'Proof.lean'), 'utf8'), 'keep'); await assert.rejects(fs.stat(r.directory), { code: 'ENOENT' });
  const imported = run(storage, { directory: source, root: undefined }); await deleteRunFiles(storage, imported, false);
  const forged = run(storage, { directory: source }); await deleteRunFiles(storage, forged, false);
  assert.equal(await fs.readFile(path.join(source, 'Proof.lean'), 'utf8'), 'keep');
  const redirected = run(storage); await fs.symlink(source, redirected.directory); await assert.rejects(deleteRunFiles(storage, redirected, false), /symlink/);
});
test('live and ambiguous detached controllers cannot be deleted; confirmed exited controllers can', async t => {
  const storage = await temp(t), r = run(storage); await save(r);
  await assert.rejects(checkRunDeletion(storage, r, true), /Stop/);
  r.status = 'starting'; await assert.rejects(checkRunDeletion(storage, r, false), /Stop/);
  r.status = 'controller unavailable'; await save(r);
  await assert.rejects(checkRunDeletion(storage, r, false), /Cannot confirm/);
  r.controllerPid = process.pid; await assert.rejects(checkRunDeletion(storage, r, false), /still be active/);
  const child = spawn(process.execPath, ['-e', 'process.exit(0)']); const closed = once(child, 'close'); await once(child, 'spawn'); r.controllerPid = child.pid; await closed;
  assert.equal(await checkRunDeletion(storage, r, false), await fs.realpath(r.directory));
  r.controllerPid = undefined; await save({ ...r, status: 'stopped' }); assert.ok(await checkRunDeletion(storage, r, false));
});
test('durable deletion markers survive stale history saves and exclude recovery', async t => {
  const storage = await temp(t), r = run(storage); await save(r);
  await rememberRunDeletion(storage, r.id); await rememberRunDeletion(storage, r.id);
  // Simulate a second window holding/writing metadata from before deletion.
  await writeRunMetadata(storage, r, JSON.stringify(r));
  assert.equal((await deletedRunIds(storage)).has(r.id), true);
  assert.deepEqual(await recoverRuns<HistoryRun>(storage, []), []);
  await assert.rejects(rememberRunDeletion(storage, '../workspace'), /Invalid/);
  await fs.rename(path.join(storage, 'runs'), path.join(storage, 'other-runs')); await fs.symlink(path.join(storage, 'other-runs'), path.join(storage, 'runs'));
  await assert.rejects(deleteRunFiles(storage, r, false), /symlink/);
});

test('recovery accepts complete review metadata and skips interrupted or mismatched records', async t => {
  const storage = await temp(t);
  const complete = {
    ...run(storage, { status: 'running' }),
    pinned: true, dismissed: false, controllerPid: 42, newFiles: ['Lemma.lean'],
    noteSources: [{ name: 'notes', hash: 'abc', output: 'Lemma.lean' }],
    accepted: { 'Lemma.lean': 'abc' },
    receipts: { 'Lemma.lean': { status: 'accepted', capturedAt: 10, hashes: { candidate: 'abc' } } },
  };
  await save(complete);
  for (const patch of [
    { pinned: 1 }, { dismissed: 'false' }, { controllerPid: 0 }, { controllerPid: 1.5 },
    { newFiles: ['Lemma.lean', 2] }, { noteSources: [null] }, { noteSources: [{ name: 'notes', hash: 'abc' }] },
    { accepted: [] }, { accepted: { 'Lemma.lean': false } }, { receipts: null },
    { receipts: { proof: { status: 'accepted', capturedAt: 10, hashes: { candidate: 5 } } } },
  ]) {
    assert.equal(validHistoryRun({ ...complete, ...patch }), false, JSON.stringify(patch));
  }
  const malformed = run(storage);
  await save(malformed);
  await fs.writeFile(path.join(malformed.directory, 'run.json'), '{"id":');
  const mismatched = run(storage);
  await save(mismatched);
  await fs.writeFile(path.join(mismatched.directory, 'run.json'), JSON.stringify(complete));
  await save(run(storage, { root: 'relative-project' }));
  assert.deepEqual(await recoverRuns(storage, []), [{ ...complete, status: 'controller unavailable' }]);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(complete.directory, 'run.json'), 'utf8')), complete);
});

test('pinned and imported filters retain project labels and order equal timestamps by id', () => {
  const saved = run('/storage', { id: 'a', started: 20, pinned: true });
  const imported = run('/storage', { id: 'b', started: 20, pinned: true, root: undefined, files: [] });
  const older = run('/storage', { id: 'c', started: 10, pinned: true });
  const recent = run('/storage', { id: 'd', started: 30 });
  const records = [recent, imported, saved, older];
  const pinned = historyPage(records, { ...defaultHistoryFilter(), status: 'pinned', sort: 'oldest' }, new Set());
  assert.deepEqual(pinned.items.map(r => r.id), ['c', 'a', 'b']);
  const external = historyPage(records, { ...defaultHistoryFilter(), status: 'imported' }, new Set());
  assert.deepEqual(external.items.map(r => [r.id, r.project, r.title]), [
    ['b', 'Imported trace', 'autoprove · Saved trajectory'],
  ]);
});

test('detached deletion consults the saved PID and requires matching terminal metadata', async t => {
  const storage = await temp(t);
  const detached = run(storage, { status: 'controller unavailable' });
  await save(detached);
  const pidFile = path.join(detached.directory, 'pid');
  await fs.writeFile(pidFile, String(process.pid));
  await assert.rejects(checkRunDeletion(storage, detached, false), /still be active/);
  await fs.writeFile(pidFile, 'invalid');
  await save({ ...detached, status: 'completed', id: randomUUID() });
  await assert.rejects(checkRunDeletion(storage, detached, false), /Cannot confirm/);
  await fs.writeFile(path.join(detached.directory, 'run.json'), '{');
  await assert.rejects(deleteRunFiles(storage, detached, false), /Cannot confirm/);
  assert.equal(await fs.readFile(path.join(detached.directory, 'run.json'), 'utf8'), '{');
  await save({ ...detached, status: 'completed' });
  assert.equal(await checkRunDeletion(storage, detached, false), await fs.realpath(detached.directory));
  await fs.rm(pidFile);
  await fs.mkdir(pidFile);
  await assert.rejects(checkRunDeletion(storage, detached, false), /bounded regular file/);
  await fs.rm(detached.directory, { recursive: true });
  assert.equal(await checkRunDeletion(storage, detached, false), undefined);
});

test('history recovery distinguishes absent storage from an unreadable history directory', async t => {
  const storage = await temp(t);
  const runs = path.join(storage, 'runs');
  assert.deepEqual(await recoverRuns(storage, []), []);
  await fs.writeFile(runs, 'interrupted migration');
  await assert.rejects(recoverRuns(storage, []), { code: 'ENOTDIR' });
  await fs.rm(runs);
  const moved = path.join(storage, 'moved');
  await fs.mkdir(moved);
  await fs.symlink(moved, runs);
  assert.deepEqual(await recoverRuns(storage, []), []);
  await fs.writeFile(path.join(storage, 'deleted-runs'), 'interrupted migration');
  await assert.rejects(deletedRunIds(storage), /regular directory/);
});

test('a disk-full error saving a deletion marker leaves the run recoverable', async t => {
  const storage = await temp(t);
  const saved = run(storage);
  await save(saved);
  t.mock.method(nativeFs, 'writeFile', async () => {
    throw Object.assign(new Error('No space left on device'), { code: 'ENOSPC' });
  }, { times: 1 });
  await assert.rejects(rememberRunDeletion(storage, saved.id), { code: 'ENOSPC' });
  assert.deepEqual(await recoverRuns(storage, []), [saved]);
});
