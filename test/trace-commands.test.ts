import * as assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { test, type TestContext } from 'node:test';
import * as host from './fixtures/activationHost';
import { activate, deactivate, profile } from './fixtures/testExtension';
import type { Data } from '../src/trace';

const command = (name: string) => host.handlers.get('eureka.' + name)!();
const uri = host.Uri.file;
const lines = (events: Data[]) => events.map(e => JSON.stringify({ attempt: 'lead', ts_ms: 1, ...e })).join('\n') + '\n';

function observeView(t: TestContext, panel: ReturnType<typeof host.window.createWebviewPanel>) {
  let receive!: (message: Data) => void;
  const states: Data[] = [];
  t.mock.method(panel.webview, 'onDidReceiveMessage', (listener: typeof receive) => { receive = listener; return host.resource(); });
  t.mock.method(panel.webview, 'postMessage', async (message: Data) => { states.push(message); return true; });
  const next = async (predicate: (message: Data) => boolean, since: number) => {
    await t.waitFor(() => assert.ok(states.slice(since).some(predicate), JSON.stringify(states.slice(since))), { timeout: 3000, interval: 5 });
    return states.slice(since).find(predicate)!;
  };
  return { receive: (message: Data) => receive(message), states, next };
}

function dashboard(t: TestContext) {
  const panel = host.window.createWebviewPanel();
  t.mock.method(host.window, 'createWebviewPanel', () => panel);
  t.mock.method(host.workspace, 'getConfiguration', () => ({
    get: (key: string, fallback?: unknown) => key === 'baseUrl' ? 'https://model.example.test' : key === 'noBearerAuth' ? true : fallback,
    update: async () => {},
  }));
  return observeView(t, panel);
}

test('dashboard shortcuts open Eureka settings and route supported commands', async t => {
  const { context } = await profile(t);
  const view = dashboard(t);
  const dispatch = t.mock.method(host.commands, 'executeCommand', async (_name: string, ..._args: unknown[]) => {});
  activate(context);
  await command('openDashboard');
  dispatch.mock.resetCalls();
  view.receive({ type: 'command', command: 'arbitraryCommand' });
  view.receive({ type: 'command', command: 'settings' });
  view.receive({ type: 'command', command: 'checkSetup' });
  await t.waitFor(() => assert.deepEqual(dispatch.mock.calls.map(call => call.arguments), [
    ['workbench.action.openSettings', 'eureka'], ['eureka.checkSetup'],
  ]));
});

test('dashboard deletion confirms the selected runs and rejects invalid or stale selections', async t => {
  const { context, storage, state } = await profile(t);
  const view = dashboard(t);
  const ids = [randomUUID(), randomUUID()];
  const runs = ids.map((id, index) => ({
    id, root: storage, directory: path.join(storage, 'runs', id), files: [], started: index + 1,
    workflow: 'autoprove', title: ['Keep', 'Delete me'][index], status: 'completed',
  }));
  for (const run of runs) await fs.mkdir(run.directory, { recursive: true });
  state.set('runs', runs);
  host.workspace.isTrusted = true;
  t.after(() => { host.workspace.isTrusted = false; });
  const confirm = t.mock.method(host.window, 'showWarningMessage', async (...[text, options, action]: Parameters<typeof host.window.showWarningMessage>) => {
    assert.match(text, /Delete 1 run/);
    assert.ok(options.modal && options.detail.includes('Delete me') && !options.detail.includes('Keep'));
    return action;
  });
  activate(context);
  await command('openDashboard');
  for (const [selection, message] of [[[false], /Invalid run selection/], [[randomUUID()], /no longer in history/]] as const) {
    const since = view.states.length;
    view.receive({ type: 'deleteRuns', ids: selection });
    await view.next(m => m.type === 'error' && message.test(m.message), since);
  }
  assert.equal(confirm.mock.callCount(), 0);
  view.receive({ type: 'deleteRuns', ids: [ids[1], ids[1]] });
  await view.next(m => m.type === 'state' && m.history.total === 1, 0);
  assert.deepEqual((state.get('runs') as { id: string }[]).map(run => run.id), [ids[0]]);
  assert.equal(confirm.mock.callCount(), 1);
  await fs.access(runs[0].directory);
  await assert.rejects(fs.access(runs[1].directory), { code: 'ENOENT' });
});

test('the sidebar and editor keep separate history searches and compose the same chosen workflow', async t => {
  const { context, storage, state } = await profile(t);
  const sidebarPanel = host.window.createWebviewPanel(), sidebar = observeView(t, sidebarPanel), editor = dashboard(t);
  let visibility!: () => void, dispose!: () => void;
  const view = { ...sidebarPanel, onDidChangeVisibility(listener: () => void) { visibility = listener; },
    onDidDispose(listener: () => void) { dispose = listener; } };
  let provider!: { resolveWebviewView(resolvedView: typeof view): void };
  t.mock.method(host.window, 'registerWebviewViewProvider', (_id: string, registered: typeof provider) => {
    provider = registered; return host.resource();
  });
  const names = ['Algebra', 'Geometry'];
  state.set('runs', names.map(title => ({ id: randomUUID(), title, directory: storage, files: [],
    started: 1, workflow: 'saved trajectory', status: 'read only' })));
  activate(context);
  provider.resolveWebviewView(view); visibility();
  await sidebar.next(m => m.type === 'state' && m.history.total === 2, 0);
  await command('openDashboard');
  const editorSince = editor.states.length, sideSince = sidebar.states.length;
  sidebar.receive({ type: 'historyQuery', query: 'algebra', project: '', status: 'all', sort: 'oldest', page: 0, requestId: 1 });
  const filtered = await sidebar.next(m => m.history?.matched === 1, sideSince);
  assert.equal(filtered.history.items[0].title, 'Algebra');
  assert.equal(filtered.history.requestId, 1);
  const unfiltered = await editor.next(m => m.history?.total === 2, editorSince);
  assert.equal(unfiltered.history.matched, 2);
  assert.equal(unfiltered.history.requestId, 0);
  sidebar.receive({ type: 'composeWorkflow', workflow: 'learn' });
  for (const reader of [editor, sidebar]) {
    await reader.next(m => m.type === 'composeWorkflow' && m.workflow === 'learn', 0);
    assert.ok(reader.states.some(m => m.type === 'navigate' && m.tab === 'task'));
  }
  dispose();
  const before = sidebar.states.length;
  await command('browseRuns');
  assert.equal(sidebar.states.length, before);
});

test('a workspace run exposes a review only after a lead attempt saves a candidate', async t => {
  const { context, storage, state } = await profile(t);
  const id = randomUUID(), directory = path.join(storage, 'runs', id), root = path.join(storage, 'project');
  await fs.mkdir(directory, { recursive: true }); await fs.mkdir(root);
  const trace = path.join(directory, 'trace.jsonl'), artifact = path.join(directory, 'candidate.lean');
  await fs.writeFile(artifact, 'theorem saved : True := trivial\n');
  await fs.writeFile(trace, lines([
    { event: 'attempt_start', role: 'Lead' },
    { event: 'child_spawn', child: 'child' },
    { event: 'attempt_end', attempt: 'child', status: 'finished', candidate: artifact },
    { event: 'attempt_start', attempt: 'unlinked', role: 'Subagent' },
    { event: 'attempt_end', attempt: 'unlinked', status: 'finished', candidate: artifact },
  ]));
  state.set('runs', [{ id, directory, root, files: ['Main.lean'], workflow: 'autoprove', started: 1, status: 'unfinished' }]);
  const view = dashboard(t);
  activate(context); await command('openDashboard');
  view.receive({ type: 'select', id });
  const first = await view.next(m => m.selected === id && m.events === 5, 0);
  assert.equal(first.run.reviewable, false);
  await fs.appendFile(trace, lines([{ event: 'attempt_end', status: 'reported', candidate: artifact }]));
  const since = view.states.length;
  view.receive({ type: 'ready' });
  const reported = await view.next(m => m.events === 6, since);
  assert.equal(reported.run.reviewable, true);
});

test('the open dashboard follows the active provider try while the capture file catches up', async t => {
  const { context, storage, state } = await profile(t);
  const id = randomUUID(), directory = path.join(storage, 'runs', id);
  await fs.mkdir(directory, { recursive: true });
  const trace = path.join(directory, 'trace.jsonl'), capture = path.join(directory, 'stream-0001.jsonl');
  const delta = (n: number, text: string) => lines([{ event: 'sse', try: n, data: { type: 'response.output_text.delta', delta: text } }]);
  await fs.writeFile(trace, lines([{ event: 'model_start', turn: 1, request: path.join(directory, 'request-0001.json') }]));
  await fs.writeFile(capture, delta(1, 'First attempt'));
  state.set('runs', [{ id, directory, files: [], workflow: 'autoprove', started: 1, status: 'unfinished' }]);
  const view = dashboard(t);
  activate(context); await command('openDashboard');
  view.receive({ type: 'select', id });
  await view.next(m => m.selected === id && m.agents?.[0]?.stream?.text === 'First attempt', 0);

  await fs.appendFile(trace, lines([{ event: 'request_retry', try: 1 }, { event: 'request_start', try: 2 }]));
  let since = view.states.length;
  view.receive({ type: 'ready' });
  await view.next(m => m.selected === id && m.agents?.[0]?.stream?.text === '', since);

  await fs.appendFile(capture, delta(2, 'Retried answer'));
  since = view.states.length;
  view.receive({ type: 'ready' });
  const resumed = await view.next(m => m.selected === id && m.agents?.[0]?.stream?.text === 'Retried answer', since);
  assert.equal(resumed.agents[0].turns, 1);
});

test('imports identify each trace by its selected file, retain metadata and reset the agent filter', async t => {
  const { context, storage, state } = await profile(t);
  const reader = dashboard(t);
  const files = ['external.jsonl', 'trace.jsonl'].map(name => path.join(storage, name));
  for (const [i, file] of files.entries()) await fs.writeFile(file, lines([{ event: 'model', turn: 1, text: 'proof ' + i }]));
  let picked: string | undefined;
  t.mock.method(host.window, 'showOpenDialog', async () => picked ? [uri(picked)] : undefined);
  const history = () => state.get('runs') as { id: string; title?: string }[];
  async function open(file: string, text: string) {
    const since = reader.states.length;
    picked = file;
    await command('openTrace');
    return reader.next(m => m.type === 'state' && m.turns?.some((turn: Data) => turn.model?.data.text === text), since);
  }
  activate(context);
  await command('openTrace');
  assert.equal(state.has('runs'), false);
  const first = await open(files[0], 'proof 0');
  t.mock.method(host.window, 'showInputBox', async () => 'Saved theorem');
  reader.receive({ type: 'renameRun', id: first.selected });
  await t.waitFor(() => assert.ok(history().some(r => r.title === 'Saved theorem')));
  const since = reader.states.length;
  reader.receive({ type: 'filter', agent: 'another proof' });
  await reader.next(m => m.filter === 'another proof', since);
  const second = await open(files[1], 'proof 1');
  assert.notEqual(second.selected, first.selected);
  assert.equal(second.filter, 'all');
  assert.equal(second.run.imported, true);
  assert.equal(second.run.reviewable, false);
  await deactivate();
  activate(context);
  const reopened = await open(files[0], 'proof 0');
  assert.equal(reopened.selected, first.selected);
  assert.equal(reopened.run.title, 'Saved theorem');
  assert.equal(history().length, 2);
});

test('findings read a saved trace on cold activation and replace older diagnostics for each proof file', async t => {
  const { context, storage, state } = await profile(t);
  const directory = path.join(storage, 'runs', randomUUID()), root = path.join(storage, 'project');
  await fs.mkdir(directory, { recursive: true });
  const result = (file: string, messages: [number, number | string, string][]) => ({
    event: 'tool', name: 'lean_sync', arguments: JSON.stringify({ path: file }),
    output: JSON.stringify({ path: '/work/' + file, readiness: { blocking_diagnostics: messages.map(([line, severity, message]) =>
      ({ range: { start: { line } }, severity, message })) } }),
  });
  await fs.writeFile(path.join(directory, 'trace.jsonl'), lines([
    result('Proof.lean', [[0, 1, 'old verdict']]), result('Other.lean', [[1, 'error', 'different project']]),
    result('Proof.lean', [[3, 'error', 'proof incomplete'], [6, 'warning', 'declaration warning']]),
  ]));
  const run = { id: path.basename(directory), directory, root, files: ['Proof.lean'], workflow: 'autoprove', status: 'unfinished', started: 1 };
  state.set('runs', [run]);
  const collection = host.languages.createDiagnosticCollection();
  const set = t.mock.method(collection, 'set'), clear = t.mock.method(collection, 'clear');
  t.mock.method(host.languages, 'createDiagnosticCollection', () => collection);
  const focus = t.mock.method(host.commands, 'executeCommand');
  activate(context);
  await command('showFindings');
  assert.equal(set.mock.callCount(), 1);
  const [document, diagnostics] = set.mock.calls[0].arguments;
  assert.equal(document.fsPath, path.join(root, 'Proof.lean'));
  assert.deepEqual(diagnostics.map(d => [d.range.start, d.severity, d.source, d.message]), [
    [3, host.DiagnosticSeverity.Error, 'Eureka candidate', 'Candidate: proof incomplete'],
    [6, host.DiagnosticSeverity.Warning, 'Eureka candidate', 'Candidate: declaration warning'],
  ]);
  assert.deepEqual(focus.mock.calls.at(-1)!.arguments, ['workbench.actions.view.problems']);
  await fs.appendFile(path.join(directory, 'trace.jsonl'), lines([result('Proof.lean', [])]));
  await command('showFindings');
  assert.deepEqual(set.mock.calls.at(-1)!.arguments[1], []);
  assert.equal(clear.mock.callCount(), 2);
});

test('saved model artifacts open as read-only virtual documents and keep the original trace available', async t => {
  const { context, storage } = await profile(t);
  const reader = dashboard(t);
  const trace = path.join(storage, 'session.jsonl'), request = path.join(storage, 'request.json'), response = path.join(storage, 'response.json');
  const model = { event: 'model', turn: 1, attempt: 'lead', text: 'answer', request, response };
  await fs.writeFile(trace, lines([model, { event: 'model', turn: 2, text: 'no artifacts' }]));
  await fs.writeFile(request, JSON.stringify({ model: 'fixture' }));
  await fs.writeFile(response, JSON.stringify({ items: [{ type: 'reasoning', summary: [{ text: 'Use the lemma.' }] }] }));
  await fs.writeFile(path.join(storage, 'run.log'), 'proof log');
  t.mock.method(host.window, 'showOpenDialog', async () => [uri(trace)]);
  let content!: (file: ReturnType<typeof uri>) => string;
  let closed!: (doc: { uri: ReturnType<typeof uri> }) => void;
  t.mock.method(host.workspace, 'registerTextDocumentContentProvider', (...[scheme, provider]: Parameters<typeof host.workspace.registerTextDocumentContentProvider>) => {
    assert.equal(scheme, 'eureka-record'); content = provider.provideTextDocumentContent; return host.resource();
  });
  t.mock.method(host.workspace, 'onDidCloseTextDocument', (listener: typeof closed) => { closed = listener; return host.resource(); });
  t.mock.method(host.workspace, 'openTextDocument', async (file: ReturnType<typeof uri>) => ({ uri: file }));
  const language = t.mock.method(host.languages, 'setTextDocumentLanguage');
  const show = t.mock.method(host.window, 'showTextDocument');
  activate(context);
  await command('openTrace');
  await reader.next(m => m.type === 'state' && m.events === 2, 0);
  async function open(message: Data) {
    const count = show.mock.callCount();
    reader.receive(message);
    await t.waitFor(() => assert.equal(show.mock.callCount(), count + 1));
    return show.mock.calls.at(-1)!.arguments[0];
  }
  const record = await open({ type: 'record', seq: 1 });
  assert.equal(record.scheme, 'eureka-record');
  assert.deepEqual(JSON.parse(content(record)), { ts_ms: 1, ...model });
  assert.equal(language.mock.calls.at(-1)!.arguments[1], 'json');
  closed({ uri: record });
  assert.equal(content(record), '');
  const prompt = await open({ type: 'reasoning', request: true, seq: 1 });
  assert.equal(content(prompt), await fs.readFile(request, 'utf8'));
  const thought = await open({ type: 'reasoning', seq: 1 });
  assert.equal(content(thought), 'Use the lemma.');
  assert.equal(language.mock.calls.at(-1)!.arguments[1], 'plaintext');
  await fs.writeFile(response, '{"items":[]}');
  assert.match(content(await open({ type: 'reasoning', seq: 1 })), /no provider-visible reasoning/);
  const since = reader.states.length;
  reader.receive({ type: 'reasoning', seq: 2 });
  assert.match((await reader.next(m => m.type === 'error', since)).message, /no saved model artifact/);
  assert.equal((await open({ type: 'raw' })).fsPath, trace);
  assert.equal(await fs.realpath((await open({ type: 'log' })).fsPath), await fs.realpath(path.join(storage, 'run.log')));
});

test('simultaneous readers observe the same completed read of the native trace', async t => {
  const { TraceReader } = await import('../src/trace');
  const { storage } = await profile(t);
  const pathname = path.join(storage, 'proof.jsonl');
  await fs.writeFile(pathname, lines([{ event: 'attempt_end', status: 'verified' }]));
  const reader = new TraceReader(pathname);
  const observe = async () => { await reader.read(); return reader.agents.get('lead')?.status; };
  assert.deepEqual(await Promise.all([observe(), observe(), observe()]), ['verified', 'verified', 'verified']);
  assert.equal(reader.seq, 1);
});

test('switching runs drops a delayed source or record click even if the path and sequence exist in both runs', async t => {
  const { context, storage, state } = await profile(t);
  const editor = dashboard(t);
  const file = 'Proof.lean';
  const runs = await Promise.all(['Algebra', 'Geometry'].map(async title => {
    const directory = path.join(storage, title);
    await fs.mkdir(directory);
    await fs.writeFile(path.join(directory, file), '-- ' + title + '\nexample : True := trivial\n');
    await fs.writeFile(path.join(directory, 'trace.jsonl'), lines([{ event: 'model', turn: 1, text: title }]));
    return { id: randomUUID(), title, directory, root: directory, files: [file], workflow: 'autoprove', status: 'completed', started: 1 };
  }));
  state.set('runs', runs);
  const opened = t.mock.method(host.workspace, 'openTextDocument', async (uri: ReturnType<typeof host.Uri.file>) => ({ uri, lineCount: 3 }));
  const shown = t.mock.method(host.window, 'showTextDocument');
  activate(context);
  await command('openDashboard');
  for (const run of runs) {
    const since = editor.states.length;
    editor.receive({ type: 'select', id: run.id });
    await editor.next(m => m.selected === run.id && m.events === 1, since);
  }
  const since = editor.states.length;
  for (const run of runs) {
    editor.receive({ type: 'source', file, line: 1, runId: run.id });
    editor.receive({ type: 'detail', kind: 'answer', seq: 1, runId: run.id, requestId: run.title });
  }
  await editor.next(m => m.requestId === 'Geometry' && m.text === 'Geometry', since);
  await t.waitFor(() => assert.ok(shown.mock.callCount()));
  assert.deepEqual(opened.mock.calls.map(c => c.arguments[0].fsPath), [await fs.realpath(path.join(runs[1].root, file))]);
  assert.ok(!editor.states.slice(since).some(m => m.requestId === 'Algebra'));
});

test('opening a new task while a trace is being read never repaints the old task', async t => {
  const { TraceReader } = await import('../src/trace');
  const { context, storage, state } = await profile(t);
  const editor = dashboard(t);
  const id = randomUUID();
  await fs.writeFile(path.join(storage, 'trace.jsonl'), lines([{ event: 'model', turn: 1, text: 'previous task' }]));
  state.set('runs', [{ id, directory: storage, files: [], workflow: 'autoprove', status: 'completed', started: 1 }]);
  activate(context);
  await command('openDashboard');
  editor.receive({ type: 'ready' });
  await editor.next(m => m.selected === id && m.events === 1, 0);
  let resume!: () => void;
  const held = new Promise<void>(resolve => { resume = resolve; });
  const read = t.mock.method(TraceReader.prototype, 'read', () => held);
  try {
    editor.receive({ type: 'ready' });
    await t.waitFor(() => assert.ok(read.mock.callCount()));
    await command('newTask');
    const since = editor.states.length;
    resume();
    const next = await editor.next(m => m.type === 'state', since);
    assert.equal(next.selected, null);
    assert.equal(next.run, undefined);
  } finally { resume(); }
});
