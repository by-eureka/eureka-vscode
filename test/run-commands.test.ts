import * as assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import * as controller from '../src/controller';
import * as docker from '../src/docker';
import type { RunSettings } from '../src/invocation';
import * as host from './fixtures/activationHost';
import { activate, deactivate, profile } from './fixtures/testExtension';

const command = (name: string, ...args: unknown[]) => host.handlers.get('eureka.' + name)!(...args);
type SavedRun = { id: string; status: string; directory: string; files: string[]; exitCode?: number };
const errorMessage = () => host.window.showErrorMessage.mock.calls.at(-1)?.arguments[0] ?? '';

async function setup(t: TestContext) {
  const { storage, state, context } = await profile(t);
  const root = path.join(storage, 'project');
  await fs.cp(path.resolve('test/fixtures/core'), root, { recursive: true });
  const folder = { uri: host.Uri.file(root) };
  host.workspace.isTrusted = true; host.workspace.workspaceFolders.push(folder);
  t.after(() => { host.workspace.isTrusted = false; host.workspace.workspaceFolders.length = 0; host.workspace.textDocuments.length = 0; });
  t.mock.method(host.workspace, 'getWorkspaceFolder', () => folder);
  const settings: RunSettings & { executionBackend: string } = { executionBackend: 'docker',
    harnessPath: '', packagesPath: '', image: 'local-demo', baseUrl: 'http://127.0.0.1:1', model: 'offline',
    noBearerAuth: true, logprobs: true, maxTurns: 4, maxOutputTokens: 300, agents: 1, memoryMiB: 2048, cpus: 1, effort: 'high' };
  t.mock.method(host.workspace, 'getConfiguration', () => ({ get: (k: keyof typeof settings, fallback?: unknown) => settings[k] ?? fallback }));
  const preflight = t.mock.method(docker, 'prepareDockerRuntime', async () => ({ image: 'image', volume: 'pkg', socket: '/socket', socketGid: 0 }));
  const workflow = t.mock.method(host.window, 'showQuickPick', async () => ({ label: 'autoprove' }));
  const input = t.mock.method(host.window, 'showInputBox', async () => '');
  const child = new ChildProcess(), pipe = new PassThrough();
  Object.assign(child, { stdin: pipe, pid: 12345 });
  const launch = t.mock.method(controller, 'launchController', () => child);
  const records = () => (state.get('runs') ?? []) as SavedRun[];
  const saved = async (dir: string): Promise<SavedRun> => JSON.parse(await fs.readFile(path.join(dir, 'run.json'), 'utf8'));
  const waitForStatus = async (dir: string, expected: string) => {
    const deadline = Date.now() + 2500;
    while ((await saved(dir)).status !== expected && Date.now() < deadline) await delay(10);
    assert.equal((await saved(dir)).status, expected);
  };
  const file = host.Uri.file(path.join(root, 'Proofs/Solution.lean'));
  activate(context);
  return { root, file, storage, state, context, launch, pipe, child, workflow, input, settings, records, waitForStatus, preflight };
}

for (const [exit, status] of [[0, 'completed'], [2, 'unfinished'], [1, 'failed']] as const) {
  test('a controller exiting with ' + exit + ' reopens as ' + status, async t => {
    const x = await setup(t);
    await command('runFiles', x.file);
    assert.equal(x.launch.mock.callCount(), 1, errorMessage());
    const [invocation, directory] = x.launch.mock.calls[0].arguments;
    assert.ok(invocation && directory);
    const arg = (name: string) => invocation.args[invocation.args.indexOf(name) + 1];
    assert.equal(arg('--workflow'), 'autoprove');
    assert.ok(arg('--prompt').includes('Proofs/Solution.lean'));
    assert.deepEqual(await fs.readFile(x.file.fsPath), await fs.readFile(path.join(arg('--template'), 'Proofs/Solution.lean')));
    x.child.emit('spawn');
    await x.waitForStatus(directory, 'running');
    x.child.emit('close', exit);
    await x.waitForStatus(directory, status);
    await deactivate(); x.state.clear(); activate(x.context);
    x.workflow.mock.mockImplementation(async () => undefined);
    await command('switchRun');
    assert.deepEqual(x.records().map(r => [r.status, r.exitCode, r.files]), [[status, exit, ['Proofs/Solution.lean']]]);
  });
}

test('Stop before the spawn notification stays stopped after the controller closes', async t => {
  const x = await setup(t);
  await command('runProject');
  assert.equal(x.launch.mock.callCount(), 1, errorMessage());
  const dir = x.records()[0].directory;
  await command('stop');
  assert.equal(x.pipe.writableEnded, true);
  x.child.emit('spawn'); x.child.emit('close', null);
  await x.waitForStatus(dir, 'stopped');
});

test('errors reading a completed candidate cannot hide the controller exit from saved history', async t => {
  const x = await setup(t);
  await command('runProject');
  assert.equal(x.launch.mock.callCount(), 1, errorMessage());
  const dir = x.records()[0].directory;
  x.child.emit('spawn'); await x.waitForStatus(dir, 'running');
  await fs.writeFile(path.join(dir, 'trace.jsonl'), [
    { event: 'attempt_start', attempt: 'a', role: 'Lead' },
    { event: 'attempt_end', attempt: 'a', status: 'verified', candidate: path.join(dir, 'missing.lean') },
  ].map(event => JSON.stringify({ ...event, ts_ms: 1 })).join('\n') + '\n');
  x.child.emit('close', 0);
  await x.waitForStatus(dir, 'completed');
  assert.equal(x.records()[0].exitCode, 0);
  assert.ok(!('receipts' in x.records()[0]));
});

test('dismissed, rejected and invalid launches leave no run or partial snapshot', async t => {
  const x = await setup(t);
  x.workflow.mock.mockImplementationOnce(async () => undefined);
  await command('runProject');
  const unconfigured = host.Uri.file(path.join(x.root, 'Proofs/Challenge.lean'));
  const warning = t.mock.method(host.window, 'showWarningMessage', async () => undefined);
  await command('runFiles', unconfigured);
  assert.match(warning.mock.calls[0].arguments[0] ?? '', /outside the proof scope/);
  assert.equal(x.preflight.mock.callCount(), 0);
  x.input.mock.mockImplementationOnce(async () => undefined);
  await command('runProject');
  host.workspace.textDocuments.push({ uri: x.file, isDirty: true, getText: () => 'unsaved' });
  await command('runFiles', x.file);
  assert.match(errorMessage(), /Save modified project documents/);
  host.workspace.textDocuments.length = 0;
  x.settings.maxTurns = -1; await command('runProject');
  assert.match(errorMessage(), /Invalid maxTurns/);
  assert.equal(x.launch.mock.callCount(), 0); assert.deepEqual(x.records(), []);
  const dirs = await fs.readdir(path.join(x.storage, 'runs')).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return []; throw e; });
  assert.deepEqual(dirs, []);
});

test('a pending launch blocks a second run and a closed extension never starts the first', async t => {
  const x = await setup(t);
  let enter!: () => void, finish!: (s: string) => void;
  const waiting = new Promise<void>(resolve => { enter = resolve; });
  x.input.mock.mockImplementationOnce(() => new Promise<string>(resolve => { finish = resolve; enter(); }));
  const first = command('runProject'); await waiting;
  await command('runProject'); assert.match(errorMessage(), /Another run is being configured/);
  await deactivate(); finish('keep proving'); await first;
  assert.equal(x.launch.mock.callCount(), 0);
  assert.deepEqual(x.records(), []);
});

test('a failed snapshot or controller launch leaves a clean retry', async t => {
  const x = await setup(t);
  const manifest = path.join(x.root, 'lake-manifest.json'), contents = await fs.readFile(manifest);
  const runs = path.join(x.storage, 'runs');
  await fs.unlink(manifest);
  await command('runProject');
  assert.match(errorMessage(), /Missing lake-manifest/);
  assert.deepEqual(await fs.readdir(runs), []);
  await fs.writeFile(manifest, contents);
  x.launch.mock.mockImplementationOnce(() => { throw new Error('controller unavailable'); });
  await command('runProject');
  assert.match(errorMessage(), /controller unavailable/);
  assert.deepEqual(await fs.readdir(runs), []);
  assert.deepEqual(x.records(), []);
  await command('runProject');
  assert.equal(x.records().length, 1);
  x.child.emit('error', new Error('process failed to start')); x.child.emit('close', -1);
  await x.waitForStatus(x.records()[0].directory, 'failed');
  assert.ok(host.channels.some(channel => channel.lines.some(line => line.includes('process failed to start'))));
});

test('disprove runs target the selected theorem and a cancelled choice never starts the controller', async t => {
  const x = await setup(t);
  x.workflow.mock.mockImplementation(async (_items: unknown, options: { title: string }) => {
    if (options.title === 'Eureka: choose a workflow') return { label: 'disprove' };
    return undefined;
  });
  await command('runProject');
  assert.equal(x.launch.mock.callCount(), 0);
  x.workflow.mock.mockImplementation(async (items: unknown, options: { title: string }) => {
    if (options.title === 'Eureka: choose a workflow') return { label: 'disprove' };
    assert.deepEqual(items, ['add_comm_nat', 'two_mul_eq']); return 'two_mul_eq';
  });
  await command('runProject');
  assert.equal(x.launch.mock.callCount(), 1, errorMessage());
  const [invocation] = x.launch.mock.calls[0].arguments; assert.ok(invocation);
  assert.equal(invocation.args[invocation.args.indexOf('--refute') + 1], 'two_mul_eq');
  x.child.emit('close', 2); await x.waitForStatus(x.records()[0].directory, 'unfinished');
});
