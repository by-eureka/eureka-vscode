import * as assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { candidateReceipt } from '../src/candidate';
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

async function setup(t: TestContext, seedHistory?: (root: string, storage: string, state: Map<string, unknown>) => Promise<void>) {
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
  await seedHistory?.(root, storage, state);
  activate(context);
  return { root, file, storage, state, context, launch, pipe, child, workflow, input, settings, records, waitForStatus, preflight };
}

test('running a Lean file in a workspace without a toolchain leaves the workspace untouched', async t => {
  const x = await setup(t);
  await fs.unlink(path.join(x.root, 'lean-toolchain'));
  const before = await fs.readFile(x.file.fsPath);
  await command('runFiles', x.file);
  assert.match(errorMessage(), /No lean-toolchain found/);
  assert.equal(x.launch.mock.callCount(), 0);
  assert.deepEqual(x.records(), []);
  assert.deepEqual(await fs.readFile(x.file.fsPath), before);
});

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

test('the dashboard opens the configured proof target and reports invalid selections in the panel', async t => {
  const x = await setup(t);
  const panel = host.window.createWebviewPanel();
  t.mock.method(host.window, 'createWebviewPanel', () => panel);
  let receive!: (message: unknown) => void;
  t.mock.method(panel.webview, 'onDidReceiveMessage', (listener: typeof receive) => { receive = listener; return host.resource(); });
  const posted = t.mock.method(panel.webview, 'postMessage');
  const opened = t.mock.method(host.window, 'showTextDocument');
  await command('openDashboard');

  for (const [file, expected] of [[undefined, 'Choose a configured proof file.'], ['lakefile.lean', 'This file is no longer a configured proof target. Refresh the project picker.']] as const) {
    receive({ type: 'openProofFile', root: x.root, file });
    await t.waitFor(() => assert.ok(posted.mock.calls.some(call => {
      const message = call.arguments[0] as { type?: string; message?: string };
      return message.type === 'error' && message.message === expected;
    })));
  }
  assert.equal(opened.mock.callCount(), 0);
  receive({ type: 'openProofFile', root: x.root, file: 'Proofs/Solution.lean' });
  await t.waitFor(async () => {
    assert.equal(opened.mock.callCount(), 1);
    assert.equal(await fs.realpath(opened.mock.calls[0].arguments[0].fsPath), await fs.realpath(x.file.fsPath));
  });
  assert.equal(x.launch.mock.callCount(), 0);
});

test('dashboard Stop only interrupts the controller displayed by the sending view', async t => {
  const x = await setup(t);
  const panel = host.window.createWebviewPanel();
  t.mock.method(host.window, 'createWebviewPanel', () => panel);
  let receive!: (message: unknown) => void;
  t.mock.method(panel.webview, 'onDidReceiveMessage', (listener: typeof receive) => { receive = listener; return host.resource(); });
  const posted = t.mock.method(panel.webview, 'postMessage');
  await command('runProject');
  const [run] = x.records();
  const since = posted.mock.callCount();
  receive({ type: 'stop', runId: 'previous-run' });
  receive({ type: 'stop' });
  receive({ type: 'ready' });
  await t.waitFor(() => assert.ok(posted.mock.calls.slice(since).some(c => (c.arguments[0] as { selected?: string }).selected === run.id)));
  assert.equal(x.pipe.writableEnded, false);
  receive({ type: 'stop', runId: run.id });
  await t.waitFor(() => assert.equal(x.pipe.writableEnded, true));
  x.child.emit('close', null);
  await x.waitForStatus(run.directory, 'stopped');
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

test('an owned run streams its active model turn and reopens with a receipt for the completed proof', async t => {
  const x = await setup(t);
  const panel = host.window.createWebviewPanel();
  t.mock.method(host.window, 'createWebviewPanel', () => panel);
  let receive!: (message: unknown) => void;
  t.mock.method(panel.webview, 'onDidReceiveMessage', (listener: typeof receive) => { receive = listener; return host.resource(); });
  type PanelState = { type: string; agents?: { id: string; stream?: { text: string; kind: string; bytes: number } }[] };
  let state: PanelState | undefined;
  t.mock.method(panel.webview, 'postMessage', async (message: PanelState) => {
    if (message.type === 'state') state = message;
    return true;
  });
  await command('runProject');
  const [run] = x.records();
  x.child.emit('spawn');
  await x.waitForStatus(run.directory, 'running');
  const trace = path.join(run.directory, 'trace.jsonl');
  const event = (fields: object) => JSON.stringify({ attempt: 'lead', ts_ms: 1, ...fields }) + '\n';
  await fs.writeFile(trace, event({ event: 'attempt_start', role: 'Lead' }) +
    event({ event: 'model_start', turn: 1, request: path.join(run.directory, 'request-1.json') }));
  const streamed = 'Checking the equality β';
  const stream = JSON.stringify({ data: { type: 'response.output_text.delta', delta: streamed } }) + '\n';
  await fs.writeFile(path.join(run.directory, 'stream-1.jsonl'), stream);
  receive({ type: 'ready' });
  await t.waitFor(() => assert.deepEqual(state?.agents?.find(a => a.id === 'lead')?.stream,
    { kind: 'output text', text: streamed, bytes: Buffer.byteLength(stream) }));

  const candidate = path.join(run.directory, 'candidate.lean');
  const source = 'theorem solution : True := trivial\n';
  await fs.writeFile(candidate, source);
  await fs.appendFile(trace, event({ event: 'attempt_end', status: 'verified', candidate }));
  x.child.emit('close', 0);
  const hashes = { [run.files[0]]: createHash('sha256').update(source).digest('hex') };
  await t.waitFor(async () => {
    const saved = JSON.parse(await fs.readFile(path.join(run.directory, 'run.json'), 'utf8'));
    assert.equal(saved.status, 'completed');
    assert.equal(saved.receipts?.lead?.status, 'verified');
    assert.deepEqual(saved.receipts.lead.hashes, hashes);
  });
  await deactivate();
  x.state.clear();
  activate(x.context);
  x.workflow.mock.mockImplementation(async () => undefined);
  await command('switchRun');
  const restored = x.state.get('runs') as { id: string; receipts: { lead: { hashes: Record<string, string> } } }[];
  assert.deepEqual(restored.find(entry => entry.id === run.id)?.receipts.lead.hashes, hashes);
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

test('a file-scoped launch reports a missing configured import and retries with the original edit scope', async t => {
  const x = await setup(t);
  const selected = 'Proofs/Solution.lean', dependency = 'Proofs/Supporting.lean';
  const verification = { challenge_module: 'EurekaVSCode.Challenge', solution_module: 'EurekaVSCode.Solution',
    theorem_names: ['add_comm_nat'], permitted_axioms: ['propext'] };
  await fs.mkdir(path.join(x.root, '.eureka'));
  await fs.writeFile(path.join(x.root, '.eureka/project.json'), JSON.stringify({ proof_files: [selected, dependency], verification }));

  await command('runFiles', x.file);
  assert.match(errorMessage(), /Missing source: Proofs\/Supporting\.lean/);
  assert.equal(x.launch.mock.callCount(), 0);
  assert.deepEqual(x.records(), []);
  assert.deepEqual(await fs.readdir(path.join(x.storage, 'runs')), []);

  await fs.writeFile(path.join(x.root, dependency), 'theorem support : True := trivial\n');
  await command('runFiles', x.file);
  assert.equal(x.launch.mock.callCount(), 1);
  const [run] = x.records();
  assert.deepEqual(run.files, [selected]);
  const template = path.join(run.directory, 'template');
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(template, 'proof-files.json'), 'utf8')), [selected]);
  for (const module of ['Challenge', 'Solution']) {
    const source = await fs.readFile(path.join(template, 'EurekaVSCode', module + '.lean'), 'utf8');
    assert.equal(source, 'import «Proofs».«Solution»\nimport «Proofs».«Supporting»\n');
  }
  x.child.emit('close', 0);
  await x.waitForStatus(run.directory, 'completed');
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

const span = (first: number, last: number, endColumn = 0) => ({
  start: { line: first, character: 0 }, end: { line: last, character: endColumn }, isEmpty: first === last && endColumn === 0,
});

async function proofEditor(file: ReturnType<typeof host.Uri.file>) {
  const source = await fs.readFile(file.fsPath, 'utf8');
  const lines = source.split('\n');
  const document = { uri: file, fileName: file.fsPath, version: 1, isClosed: false,
    getText(range?: ReturnType<typeof span>) {
      if (!range) return source;
      const from = lines.slice(0, range.start.line).reduce((n, line) => n + line.length + 1, range.start.character);
      const to = lines.slice(0, range.end.line).reduce((n, line) => n + line.length + 1, range.end.character);
      return source.slice(from, to);
    } };
  return { document, selection: span(0, 2) };
}

test('selection scope keeps the original passage when the user moves the caret during a prompt', async t => {
  const x = await setup(t), editor = await proofEditor(x.file);
  t.mock.method(host.window, 'showTextDocument', async () => editor);
  await command('openProofFile', x.root, 'Proofs/Solution.lean');
  const focus = editor.document.getText(editor.selection);
  x.input.mock.mockImplementationOnce(async () => { editor.selection = span(3, 4, 4); return 'Study this proof'; });
  await command('runSelection');
  assert.equal(x.launch.mock.callCount(), 1, errorMessage());
  const [args, directory] = x.launch.mock.calls[0].arguments;
  assert.ok(args && directory);
  const prompt = args.args[args.args.indexOf('--prompt') + 1];
  assert.match(prompt, /Proofs\/Solution\.lean \(lines 1–2\)/);
  assert.ok(prompt.endsWith(focus));
  const record = JSON.parse(await fs.readFile(path.join(directory, 'run.json'), 'utf8'));
  assert.equal(record.prompt, prompt);
  assert.deepEqual(record.files, ['Proofs/Solution.lean']);
  x.child.emit('close', 0); await x.waitForStatus(directory, 'completed');
});

test('an empty selection or a selection whose document changed never starts a controller', async t => {
  const x = await setup(t), editor = await proofEditor(x.file);
  t.mock.method(host.window, 'showTextDocument', async () => editor);
  await command('openProofFile', x.root, 'Proofs/Solution.lean');
  editor.selection = span(3, 3);
  await command('runSelection');
  assert.match(errorMessage(), /Select the passage/);
  assert.equal(x.preflight.mock.callCount(), 0, 'Reject an empty selection before checking the runtime');
  editor.selection = span(0, 1, 3);
  x.input.mock.mockImplementationOnce(async () => { editor.document.version++; return ''; });
  await command('runSelection');
  assert.match(errorMessage(), /changed.*select/i);
  assert.equal(x.launch.mock.callCount(), 0);
  assert.deepEqual(x.records(), []);
});

test('a changed on-disk source cannot be paired with an older editor selection', async t => {
  const x = await setup(t), editor = await proofEditor(x.file);
  t.mock.method(host.window, 'showTextDocument', async () => editor);
  await command('openProofFile', x.root, 'Proofs/Solution.lean');
  x.input.mock.mockImplementationOnce(async () => {
    await fs.writeFile(x.file.fsPath, '-- edit from another process\n' + editor.document.getText());
    return '';
  });
  await command('runSelection');
  assert.match(errorMessage(), /changed.*select/i);
  assert.equal(x.launch.mock.callCount(), 0);
  assert.deepEqual(await fs.readdir(path.join(x.storage, 'runs')), []);
});

test('the picker opens the selected nested project and a folder run stages only targets beneath it', async t => {
  const x = await setup(t), nested = path.join(x.root, 'exercises', 'nested');
  await fs.mkdir(nested, { recursive: true });
  await fs.cp('test/fixtures/core', nested, { recursive: true });
  await fs.writeFile(path.join(nested, 'Other.lean'), 'example : True := trivial\n');
  await fs.writeFile(path.join(nested, 'proof-files.json'), JSON.stringify(['Other.lean', 'Proofs/Solution.lean']));
  const ignored = path.join(x.root, 'scratch');
  await fs.mkdir(ignored); await fs.writeFile(path.join(ignored, 'config.json'), '{}');
  const configs = [nested, ignored, x.root, nested].map(root => host.Uri.file(path.join(root, 'config.json')));
  t.mock.method(host.workspace, 'findFiles', async () => configs);
  const opened = t.mock.method(host.window, 'showTextDocument');
  x.workflow.mock.mockImplementationOnce(async (choices: unknown) => {
    const items = choices as {root: string; file: string; description: string}[];
    assert.deepEqual(items.map(i => [i.root, i.file]), [[x.root, 'Proofs/Solution.lean'], [nested, 'Other.lean'], [nested, 'Proofs/Solution.lean']]);
    assert.match(items[2].description, /^v4\./);
    return items[2];
  });
  await command('openProofFile');
  assert.equal(opened.mock.calls[0].arguments[0].fsPath, await fs.realpath(path.join(nested, 'Proofs/Solution.lean')));
  x.workflow.mock.mockImplementationOnce(async () => undefined);
  await command('openProofFile');
  assert.equal(opened.mock.callCount(), 1);
  await command('openProofFile', nested, 'missing.lean');
  assert.match(errorMessage(), /no longer a configured proof target/);
  await command('runFolder', host.Uri.file(ignored));
  assert.match(errorMessage(), /No configured proof files/);
  assert.equal(x.launch.mock.callCount(), 0);
  await command('runFolder', host.Uri.file(path.join(nested, 'Proofs')));
  assert.equal(x.launch.mock.callCount(), 1, errorMessage());
  const [, dir] = x.launch.mock.calls[0].arguments;
  assert.ok(dir);
  const run = JSON.parse(await fs.readFile(path.join(dir, 'run.json'), 'utf8'));
  assert.equal(run.root, nested);
  assert.deepEqual(run.files, ['Proofs/Solution.lean']);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, 'template/proof-files.json'), 'utf8')), run.files);
  assert.equal(await fs.readFile(path.join(dir, 'template/Other.lean'), 'utf8'), 'example : True := trivial\n');
  x.child.emit('close', 0); await x.waitForStatus(dir, 'completed');
});

test('a declaration action keeps its own editor and rejects an outdated range', async t => {
  const x = await setup(t), editor = await proofEditor(x.file);
  t.mock.method(host.window, 'showTextDocument', async () => editor);
  const selected = span(3, 4, 5);
  await command('runAtSelection', x.file, selected, 'learn', 0);
  assert.match(errorMessage(), /declaration changed/i);
  assert.equal(x.launch.mock.callCount(), 0);
  await command('runAtSelection', x.file, selected, 'learn', editor.document.version);
  assert.equal(x.launch.mock.callCount(), 1, errorMessage());
  const [invocation, dir] = x.launch.mock.calls[0].arguments; assert.ok(invocation && dir);
  assert.ok(invocation.args[invocation.args.indexOf('--prompt') + 1].endsWith(editor.document.getText(selected)));
  assert.equal(x.workflow.mock.callCount(), 0);
  x.child.emit('close', 0); await x.waitForStatus(dir, 'completed');
});

test('a UTF-8 BOM and CRLF source preserve the passage as shown in the editor', async t => {
  const x = await setup(t);
  const original = await fs.readFile(x.file.fsPath, 'utf8');
  const editor = await proofEditor(x.file);
  await fs.writeFile(x.file.fsPath, '\uFEFF' + original.replaceAll('\n', '\r\n'));
  editor.selection = span(0, 0, 7);
  t.mock.method(host.window, 'showTextDocument', async () => editor);
  await command('openProofFile', x.root, 'Proofs/Solution.lean');
  await command('runSelection');
  assert.equal(x.launch.mock.callCount(), 1, errorMessage());
  const [invocation, directory] = x.launch.mock.calls[0].arguments; assert.ok(invocation && directory);
  const prompt = invocation.args[invocation.args.indexOf('--prompt') + 1];
  assert.match(prompt, /\(lines 1–1\)/);
  assert.ok(prompt.endsWith('\n\ntheorem'));
  assert.deepEqual(await fs.readFile(path.join(directory, 'template/Proofs/Solution.lean')), await fs.readFile(x.file.fsPath));
  x.child.emit('close', 0); await x.waitForStatus(directory, 'completed');
});

async function composer(t: TestContext) {
  const panel = host.window.createWebviewPanel();
  t.mock.method(host.window, 'createWebviewPanel', () => panel);
  let receive!: (message: unknown) => void;
  t.mock.method(panel.webview, 'onDidReceiveMessage', (listener: typeof receive) => { receive = listener; return host.resource(); });
  const replies = new Map<string, string | undefined>();
  const errors: string[] = [];
  t.mock.method(panel.webview, 'postMessage', async (message: { type: string; message: string; requestId: string; runId?: string }) => {
    if (message.type === 'taskReady') replies.set(message.requestId, message.runId);
    if (message.type === 'error') errors.push(message.message);
    return true;
  });
  await command('openDashboard');
  return async (continueFrom: string, scope = 'project') => {
    const requestId = randomUUID();
    errors.length = 0;
    receive({ type: 'startTask', requestId, workflow: 'autoprove', scope, prompt: 'Try induction on the saved proof.', continueFrom });
    await t.waitFor(() => assert.ok(replies.has(requestId)), { timeout: 3000, interval: 5 });
    return { errors, runId: replies.get(requestId) };
  };
}

async function savedCandidate(t: TestContext, multiple: boolean, withCandidate = true) {
  const id = randomUUID(), files = ['Proofs/Solution.lean', ...(multiple ? ['Proofs/Helper.lean'] : [])];
  const text = (file: string) => '-- captured proof from ' + file + '\nexample : True := trivial\n';
  let directory!: string, artifact!: string;
  const x = await setup(t, async (root, storage, state) => {
    directory = path.join(storage, 'runs', id);
    artifact = path.join(directory, multiple ? 'candidate' : 'candidate.lean');
    await fs.mkdir(directory, { recursive: true });
    if (multiple) {
      await fs.writeFile(path.join(root, files[1]), 'example : True := by sorry\n');
      await fs.writeFile(path.join(root, 'proof-files.json'), JSON.stringify(files));
    }
    if (withCandidate) {
      for (const file of files) {
        const target = multiple ? path.join(artifact, file) : artifact;
        await fs.mkdir(path.dirname(target), { recursive: true }); await fs.writeFile(target, text(file));
      }
      await fs.writeFile(path.join(directory, 'trace.jsonl'), [
        { event: 'attempt_start', attempt: 'lead', role: 'Lead' },
        { event: 'attempt_end', attempt: 'lead', status: 'verified', candidate: artifact },
      ].map(e => JSON.stringify({ ...e, ts_ms: 1 })).join('\n') + '\n');
    }
    const run = { id, root, directory, files, workflow: 'autoprove', status: 'completed', started: 1,
      receipts: { lead: candidateReceipt('verified', files.map(file => ({ file, text: text(file) }))) } };
    await fs.writeFile(path.join(directory, 'run.json'), JSON.stringify(run));
    state.set('runs', [run]);
  });
  return { ...x, id, files, text, directory, artifact };
}

for (const multiple of [false, true]) {
  test('a follow-up keeps its own ' + (multiple ? 'multi-file' : 'single-file') + ' seed after the parent run is removed', async t => {
    const x = await savedCandidate(t, multiple);
    const send = await composer(t);
    const reply = await send(x.id, multiple ? 'selection' : 'project');
    assert.equal(x.launch.mock.callCount(), 1, errorMessage());
    try {
      const [invocation, dir] = x.launch.mock.calls[0].arguments;
      assert.ok(invocation && dir);
      assert.equal(reply.runId, path.basename(dir));
      const index = invocation.args.indexOf('--seed');
      assert.ok(index >= 0);
      const seed = invocation.args[index + 1];
      assert.equal(JSON.parse(await fs.readFile(path.join(dir, 'run.json'), 'utf8')).parentRun, x.id);
      await fs.rm(x.directory, { recursive: true });
      for (const file of x.files) {
        assert.equal(await fs.readFile(multiple ? path.join(seed, file) : seed, 'utf8'), x.text(file));
        assert.equal(await fs.readFile(path.join(dir, 'template', file), 'utf8'), await fs.readFile(path.join(x.root, file), 'utf8'));
      }
    } finally { x.child.emit('close', 0); await x.waitForStatus(x.records()[0].directory, 'completed'); }
    const childId = x.records()[0].id;
    await deactivate(); x.state.clear(); activate(x.context);
    x.workflow.mock.mockImplementationOnce(async () => undefined);
    await command('switchRun');
    const reopened = x.state.get('runs') as (SavedRun & { parentRun?: string })[];
    assert.deepEqual(reopened.map(run => [run.id, run.parentRun]), [[childId, x.id]]);
  });
}

test('missing history or a run without a saved result never starts a fresh paid attempt', async t => {
  const x = await savedCandidate(t, false, false), send = await composer(t);
  try {
    for (const id of [randomUUID(), x.id]) {
      assert.equal((await send(id)).runId, undefined);
      assert.equal(x.launch.mock.callCount(), 0, 'A follow-up needs its selected saved result');
      assert.deepEqual(x.records().map(run => run.id), [x.id]);
    }
  } finally { if (x.launch.mock.callCount()) x.child.emit('close', 1); }
});

test('a modified saved candidate is refused before staging or launching the next controller', async t => {
  const x = await savedCandidate(t, false), send = await composer(t);
  await fs.appendFile(x.artifact, '-- edited after verification\n');
  const { errors, runId } = await send(x.id);
  assert.equal(runId, undefined);
  assert.equal(x.launch.mock.callCount(), 0);
  await t.waitFor(() => assert.match(errors.join(' '), /changed after capture/i));
  assert.deepEqual(await fs.readdir(path.dirname(x.directory)), [x.id]);
});

test('Notes to Lean stages the selected UTF-8 notes and proposed modules for review', async t => {
  const x = await setup(t), notes = path.join(x.storage, 'notes');
  await fs.mkdir(notes);
  const text = 'For every n ∈ ℕ, n + 0 = n.\n';
  await fs.writeFile(path.join(notes, 'sums.md'), text);
  const dialog = t.mock.method(host.window, 'showOpenDialog', async () => [host.Uri.file(notes)]);
  x.workflow.mock.mockImplementationOnce(async () => 'Select a notes folder');
  x.input.mock.mockImplementation(async options => {
    if (options.title === 'Formalization instructions') return 'Use Nat.add_zero.';
    assert.equal(options.value, 'Proofs/FormalizedNotes');
    assert.ok(options.validateInput!('Other/Notes')); assert.equal(options.validateInput!('Proofs/Notes'), undefined);
    return 'Proofs/Notes';
  });
  await command('autoformalizeNotes');
  assert.equal(dialog.mock.callCount(), 1);
  assert.equal(x.launch.mock.callCount(), 1, errorMessage());
  const [invocation, directory] = x.launch.mock.calls[0].arguments; assert.ok(invocation && directory);
  try {
    const template = path.join(directory, 'template'), output = 'Proofs/Notes/Note1_sums.lean';
    const run = JSON.parse(await fs.readFile(path.join(directory, 'run.json'), 'utf8'));
    const metadata = { name: 'sums.md', hash: createHash('sha256').update(text).digest('hex'), output };
    assert.deepEqual(run.noteSources, [metadata]); assert.deepEqual(run.newFiles, [output]);
    assert.equal(run.prompt, 'Use Nat.add_zero.');
    assert.equal(invocation.args[invocation.args.indexOf('--workflow') + 1], 'autoformalize');
    const [source] = JSON.parse(await fs.readFile(path.join(template, 'EurekaNotesInput/manifest.json'), 'utf8'));
    assert.deepEqual(source, { ...metadata, input: 'EurekaNotesInput/Source1.md' });
    assert.equal(await fs.readFile(path.join(template, source.input), 'utf8'), text);
    assert.match(await fs.readFile(path.join(template, output), 'utf8'), /Source1.md/);
    assert.match(await fs.readFile(path.join(template, 'EurekaVSCode/Anchor.lean'), 'utf8'), /theorem notesAnchor/);
    await assert.rejects(fs.stat(path.join(x.root, output)), { code: 'ENOENT' });
  } finally { x.child.emit('close', 0); await x.waitForStatus(directory, 'completed'); }
});

test('declining note translation or selecting an existing module preserves the project', async t => {
  const x = await setup(t);
  const note = host.Uri.file(path.join(x.storage, 'sums.txt'));
  await fs.writeFile(note.fsPath, 'Add zero.');
  x.workflow.mock.mockImplementation(async () => undefined);
  x.input.mock.mockImplementation(async options => options.title === 'Formalization instructions' ? '' : 'Proofs');
  await command('autoformalizeNotes', note);
  assert.equal(x.workflow.mock.callCount(), 1);
  const existing = path.join(x.root, 'Proofs/Note1_sums.lean');
  await fs.writeFile(existing, 'example : True := trivial\n');
  await command('autoformalizeNotes', undefined, [note]);
  assert.match(errorMessage(), /already exists/);
  assert.equal(await fs.readFile(existing, 'utf8'), 'example : True := trivial\n');
  assert.equal(x.launch.mock.callCount(), 0); assert.deepEqual(x.records(), []);
});

test('closing the extension stops its controller and reopens the saved run as stopped', async t => {
  const x = await setup(t);
  x.workflow.mock.mockImplementation(async (_items, options) =>
    options.title === 'Eureka: select proof files' ? ['Proofs/Solution.lean'] : { label: 'autoprove' });
  await command('runFiles');
  assert.equal(x.launch.mock.callCount(), 1, errorMessage());
  const [, directory] = x.launch.mock.calls[0].arguments; assert.ok(directory);
  x.child.emit('spawn'); await x.waitForStatus(directory, 'running');
  x.pipe.once('finish', () => x.child.emit('close', 0));
  await deactivate();
  assert.ok(x.pipe.writableFinished);
  await x.waitForStatus(directory, 'stopped');
  x.state.clear(); activate(x.context);
  x.workflow.mock.mockImplementationOnce(async () => undefined);
  await command('switchRun');
  assert.deepEqual(x.records().map(r => [r.directory, r.status]), [[directory, 'stopped']]);
});
