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

const launchNative = controller.launchController;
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
    if (exit === 2) await fs.mkdir(path.join(directory, 'store', 'pool-fixture'));
    x.child.emit('close', exit);
    await x.waitForStatus(directory, status);
    await deactivate(); x.state.clear(); activate(x.context);
    x.workflow.mock.mockImplementation(async () => undefined);
    await command('switchRun');
    assert.deepEqual(x.records().map(r => [r.status, r.exitCode, r.files]), [[status, exit, ['Proofs/Solution.lean']]]);
  });
}

test('a legacy usage error reopens as a failed launch and keeps its diagnostic', async t => {
  const x = await setup(t);
  await command('runProject');
  const dir = x.records()[0].directory;
  const diagnostic = "error: unexpected argument '--obsolete' found\n\nUsage: harness [OPTIONS]\n";
  await fs.writeFile(path.join(dir, 'run.log'), diagnostic);
  x.child.emit('close', 2);
  await x.waitForStatus(dir, 'failed');
  await deactivate(); x.state.clear(); activate(x.context);
  x.workflow.mock.mockImplementation(async () => undefined);
  await command('switchRun');
  assert.equal(x.records()[0].status, 'failed');
  assert.equal(x.records()[0].exitCode, 2);
  assert.equal(await fs.readFile(path.join(dir, 'run.log'), 'utf8'), diagnostic);
});

test('a run with a trace keeps its unfinished status when a tool prints usage to the log', async t => {
  const x = await setup(t);
  await command('runProject');
  const dir = x.records()[0].directory;
  await fs.writeFile(path.join(dir, 'trace.jsonl'), JSON.stringify({ event: 'attempt_start', attempt: 'lead', ts_ms: 1 }) + '\n');
  await fs.writeFile(path.join(dir, 'run.log'), 'error: missing file\nUsage: harness example\n');
  x.child.emit('close', 2);
  await x.waitForStatus(dir, 'unfinished');
  assert.equal(x.records()[0].exitCode, 2);
});

const contractBinary = process.env.EUREKA_TEST_CLI;
if (contractBinary) {
  test('real controller argument rejection is saved and reopened as failed', async t => {
    const x = await setup(t);
    x.launch.mock.mockImplementation((invocation, directory) =>
      launchNative({ ...invocation, executable: contractBinary, cwd: x.root,
        args: [...invocation.args, '--unknown-workflow-option'] }, directory));
    await command('runProject');
    assert.equal(x.launch.mock.callCount(), 1, errorMessage());
    const dir = x.records()[0].directory;
    await x.waitForStatus(dir, 'failed');
    await deactivate(); x.state.clear(); activate(x.context);
    x.workflow.mock.mockImplementation(async () => undefined);
    await command('switchRun');
    assert.equal(x.records()[0].status, 'failed');
    assert.ok([1, 2].includes(x.records()[0].exitCode!));
    assert.match(await fs.readFile(path.join(dir, 'run.log'), 'utf8'), /unexpected argument '--unknown-workflow-option'/);
    assert.deepEqual(await fs.readdir(path.join(dir, 'store')), []);
  });
}

test('the dashboard opens the selected run log and reads the original failed tool and model records', async t => {
  const x = await setup(t);
  const panel = host.window.createWebviewPanel();
  t.mock.method(host.window, 'createWebviewPanel', () => panel);
  let receive!: (message: unknown) => void;
  t.mock.method(panel.webview, 'onDidReceiveMessage', (listener: (message: unknown) => void) => { receive = listener; return host.resource(); });
  const posted = t.mock.method(panel.webview, 'postMessage', async () => true);
  const opened = t.mock.method(host.window, 'showTextDocument');
  type Message = { type: string; requestId?: number; events?: number; message?: string };
  const waitForMessage = (matches: (message: Message) => boolean) => t.waitFor(() => {
    const message = posted.mock.calls.map(call => call.arguments[0] as Message).find(matches);
    assert.ok(message, 'Expected a reply from the run dashboard');
    return message;
  });
  await command('runProject');
  const { id, directory } = x.records()[0];
  const log = path.join(directory, 'run.log'), trace = path.join(directory, 'trace.jsonl');
  const request = path.join(directory, 'request.json'), response = path.join(directory, 'response.json');
  const requestText = JSON.stringify({ model: 'local', input: 'Check the claim.' });
  await fs.writeFile(request, requestText);
  await fs.writeFile(response, JSON.stringify({ output: [{ type: 'reasoning', summary: [{ text: 'Tried induction.' }] }] }));
  await fs.writeFile(log, 'The proof did not finish.\n');
  const commandText = '#check no_such_lemma', output = JSON.stringify([{ command: commandText, success: false }]);
  const records = [
    { event: 'model', text: 'I could not close the goal.', request, response },
    { event: 'tool', name: 'lean_check', arguments: commandText, output },
    { event: 'model', text: 'x'.repeat(65000) },
  ].map(event => ({ ...event, attempt: 'lead', turn: 1, ts_ms: 1 }));
  await fs.writeFile(trace, records.map(event => JSON.stringify(event)).join('\n') + '\n');
  x.child.emit('close', 2);
  await x.waitForStatus(directory, 'unfinished');
  receive({ type: 'ready' });
  await waitForMessage(message => message.type === 'state' && message.events === 3);
  for (const [kind, seq, title, text] of [
    ['answer', 1, 'Model answer', 'I could not close the goal.'], ['request', 1, 'Model request', requestText],
    ['reasoning', 1, 'Provider-visible reasoning', 'Tried induction.'],
    ['tool', 2, 'lean_check', 'Arguments\n' + commandText + '\n\nOutput\n' + output],
    ['raw', 2, 'Raw trace record', JSON.stringify(records[1])],
    ['request', 3, 'Model request', 'No saved model artifact is available for this turn.'],
    ['answer', 3, 'Model answer', 'x'.repeat(64000)],
  ] as const) {
    const requestId = posted.mock.callCount() + 1;
    receive({ type: 'detail', kind, seq, requestId });
    const reply = await waitForMessage(message => message.type === 'detail' && message.requestId === requestId);
    assert.deepEqual(reply, { type: 'detail', runId: id, requestId, seq, title, text, truncated: seq === 3 && kind === 'answer' });
  }
  for (const [type, file] of [['log', log], ['raw', trace]]) {
    receive({ type });
    const expected = await fs.realpath(file);
    await t.waitFor(async () => assert.equal(await fs.realpath(opened.mock.calls.at(-1)!.arguments[0].fsPath), expected));
  }
  receive({ type: 'startTask', workflow: 'unknown', scope: 'project', prompt: '' });
  await waitForMessage(message => message.type === 'error' && !!message.message?.includes('Choose a workflow'));
  assert.equal(x.launch.mock.callCount(), 1);
});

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
  await fs.writeFile(path.join(x.records()[0].directory, 'trace.jsonl'), '');
  x.child.emit('close', 2); await x.waitForStatus(x.records()[0].directory, 'unfinished');
});
