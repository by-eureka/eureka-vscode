import * as assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { registerHooks } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { beforeEach, test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { Disposable, ExtensionContext, InputBoxOptions } from 'vscode';
import type { HistoryRun } from '../src/runHistory';
import { rememberRunDeletion } from '../src/runHistory';
import * as host from './fixtures/activationHost';

// Load the packaged entry point with the editor API replaced for this test process.
const hostUrl = pathToFileURL(require.resolve('./fixtures/activationHost')).href;
const hooks = registerHooks({ resolve(specifier, context, next) {
  return specifier === 'vscode' ? { url: hostUrl, shortCircuit: true } : next(specifier, context);
} });
const { activate, deactivate } = require('../src/extension') as typeof import('../src/extension');
hooks.deregister();

beforeEach(() => {
  host.channels.length = 0;
  host.resources.length = 0;
  host.window.showErrorMessage.mock.resetCalls();
});

async function profile(t: TestContext) {
  const storage = await fs.mkdtemp(path.join(os.tmpdir(), 'eureka-activation-'));
  const state = new Map<string, unknown>();
  const subscriptions: Disposable[] = [];
  const keys = new Map<string, string>();
  const secrets = {
    onDidChange: host.resource,
    store: async (name: string, value: string) => { keys.set(name, value); },
    delete: async (name: string) => { keys.delete(name); },
  };
  const context = {
    subscriptions,
    globalStorageUri: { fsPath: storage },
    globalState: {
      get: (key: string, fallback: unknown) => state.get(key) ?? fallback,
      update: async (key: string, value: unknown) => { state.set(key, value); },
    },
    secrets,
  } as unknown as ExtensionContext;
  t.after(async () => {
    try { await deactivate(); } finally { await fs.rm(storage, { recursive: true, force: true }); }
  });
  return { context, storage, state, subscriptions, secrets, keys };
}

test('repeated startup registers every advertised command, respects workspace trust, and releases each editor resource once', async t => {
  const { context, state, subscriptions } = await profile(t);
  const manifest = require('../../package.json') as { contributes: { commands: { command: string }[] } };
  for (let cycle = 0; cycle < 2; cycle++) {
    activate(context);
    for (const { command } of manifest.contributes.commands) assert.ok(host.handlers.has(command), command);
    await host.handlers.get('eureka.runAtSelection')!();
    assert.match(host.window.showErrorMessage.mock.calls.at(-1)!.arguments[0], /Trust the workspace/);
    await deactivate();
    for (const item of subscriptions.splice(0)) item.dispose();
    assert.deepEqual(state.get('runs'), []);
    assert.equal(host.handlers.size, 0);
    assert.equal(host.channels.length, 0, 'a quiet activation must not open a diagnostic channel');
    assert.ok(host.resources.every(r => r.dispose.mock.callCount() === 1), 'VS Code also disposes context subscriptions');
  }
});

test('an unreadable run history writes its first diagnostic and releases that channel when the host unloads', async t => {
  const { context, storage, subscriptions } = await profile(t);
  await fs.writeFile(path.join(storage, 'runs'), 'invalid local history directory');
  activate(context);
  await deactivate();
  assert.equal(host.channels.length, 1);
  assert.equal(host.channels[0].name, 'Eureka');
  assert.match(host.channels[0].lines[0], /Could not recover older runs:.*ENOTDIR/);
  for (const item of subscriptions) item.dispose();
  assert.ok(host.resources.every(r => r.dispose.mock.callCount() === 1));
});

test('reopening a profile reconciles interrupted runs, deleted entries and recoverable on-disk history', async t => {
  const { context, storage, state } = await profile(t);
  function record(started: number, status: string): HistoryRun {
    const id = randomUUID();
    return { id, directory: path.join(storage, 'runs', id), root: storage,
      workflow: 'autoprove', files: ['Proof.lean'], started, status };
  }
  const active = record(1, 'running'), recovered = record(3, 'completed'), deleted = record(2, 'failed');
  state.set('runs', [active, deleted, { id: 'partial write' }]);
  await fs.mkdir(recovered.directory, { recursive: true });
  await fs.writeFile(path.join(recovered.directory, 'run.json'), JSON.stringify(recovered));
  await rememberRunDeletion(storage, deleted.id);

  for (let cycle = 0; cycle < 2; cycle++) {
    activate(context);
    await deactivate();
    assert.deepEqual(state.get('runs'), [recovered, { ...active, status: 'controller unavailable' }]);
    assert.equal(host.channels.length, 0);
  }
});

type PickItems = Parameters<typeof host.window.showQuickPick>[0];

async function savedRuns(t: TestContext) {
  const p = await profile(t);
  const workspace = path.join(p.storage, 'workspace');
  await fs.mkdir(workspace);
  await fs.writeFile(path.join(workspace, 'Proof.lean'), 'theorem original : True := trivial');
  const entry = (title: string, started: number): HistoryRun => {
    const id = randomUUID();
    return { id, title, started, directory: path.join(p.storage, 'runs', id), root: workspace,
      status: 'completed', workflow: 'autoprove', files: ['Proof.lean'] };
  };
  const local = entry('First proof', 2);
  const imported = { ...entry('External proof', 1), root: undefined, directory: path.join(p.storage, 'import') };
  for (const run of [local, imported]) {
    await fs.mkdir(run.directory, { recursive: true });
    await fs.writeFile(path.join(run.directory, 'trace.jsonl'), run.title!);
  }
  p.state.set('runs', [local, imported]);
  host.workspace.isTrusted = true;
  t.after(() => { host.workspace.isTrusted = false; });
  activate(p.context);
  return { ...p, workspace, local, imported };
}

test('switching runs offers recovered titles, files and projects and focuses the assistant only after a selection', async t => {
  const { local, imported } = await savedRuns(t);
  const focus = t.mock.method(host.commands, 'executeCommand');
  const picker = t.mock.method(host.window, 'showQuickPick', async (items: PickItems) => {
    assert.deepEqual(items.map(i => [i.id, i.label]), [[local.id, local.title], [imported.id, imported.title]]);
    assert.match(items[1].description, /Imported trace/);
    return undefined;
  });
  await host.handlers.get('eureka.switchRun')!();
  assert.equal(focus.mock.callCount(), 0);
  picker.mock.mockImplementation(async (items: PickItems) => items[1]);
  await host.handlers.get('eureka.switchRun')!();
  assert.deepEqual(focus.mock.calls.map(c => c.arguments), [['eureka.assistant.focus']]);
  assert.equal(host.window.showErrorMessage.mock.callCount(), 0);
});

test('cancelled or overlapping deletion prompts leave all runs on disk', async t => {
  const { storage, local, imported } = await savedRuns(t);
  let signalOpen!: () => void, closePicker!: () => void;
  const started = new Promise<void>(resolve => { signalOpen = resolve; });
  const release = new Promise<void>(resolve => { closePicker = resolve; });
  const picker = t.mock.method(host.window, 'showQuickPick', async (items: PickItems) => {
    signalOpen();
    await release;
    return items;
  });
  const warning = t.mock.method(host.window, 'showWarningMessage');
  const first = host.handlers.get('eureka.deleteRuns')!();
  await started;
  const second = host.handlers.get('eureka.deleteRuns')!();
  closePicker();
  await Promise.all([first, second]);
  assert.equal(picker.mock.callCount(), 1, 'there should be only one deletion picker open');
  assert.equal(warning.mock.callCount(), 1);
  for (const run of [local, imported]) assert.equal(await fs.readFile(path.join(run.directory, 'trace.jsonl'), 'utf8'), run.title);
  await assert.rejects(fs.access(path.join(storage, 'deleted-runs')), { code: 'ENOENT' });
  picker.mock.mockImplementation(async () => undefined);
  await host.handlers.get('eureka.deleteRuns')!();
  assert.equal(warning.mock.callCount(), 1);
});

test('deleting a managed run and forgetting an imported trace survive a stale profile on reopening', async t => {
  const { context, storage, workspace, state, local, imported } = await savedRuns(t);
  t.mock.method(host.window, 'showQuickPick', async (items: PickItems) => items);
  t.mock.method(host.window, 'showWarningMessage', async (...[text, options, action]: Parameters<typeof host.window.showWarningMessage>) => {
    assert.match(text, /Delete 2 runs/);
    assert.ok(options.modal && options.detail.includes('First proof') && options.detail.includes('External proof'));
    assert.equal(action, 'Delete');
    return action;
  });
  const info = t.mock.method(host.window, 'showInformationMessage');
  await host.handlers.get('eureka.deleteRuns')!();
  assert.equal(host.window.showErrorMessage.mock.callCount(), 0);
  assert.match(info.mock.calls[0].arguments[0], /Deleted 2 runs/);
  await assert.rejects(fs.access(local.directory), { code: 'ENOENT' });
  assert.equal(await fs.readFile(path.join(imported.directory, 'trace.jsonl'), 'utf8'), imported.title);
  assert.equal(await fs.readFile(path.join(workspace, 'Proof.lean'), 'utf8'), 'theorem original : True := trivial');
  assert.deepEqual((await fs.readdir(path.join(storage, 'deleted-runs'))).sort(), [local.id, imported.id].sort());
  assert.deepEqual(state.get('runs'), []);
  await deactivate();
  state.set('runs', [local, imported]);
  activate(context);
  await deactivate();
  assert.deepEqual(state.get('runs'), []);
});

test('an untrusted window cannot open the saved run deletion picker', async t => {
  const { local } = await savedRuns(t);
  host.workspace.isTrusted = false;
  const picker = t.mock.method(host.window, 'showQuickPick');
  await host.handlers.get('eureka.deleteRuns')!();
  assert.equal(picker.mock.callCount(), 0);
  assert.match(host.window.showErrorMessage.mock.calls[0].arguments[0], /Trust the workspace/);
  assert.equal(await fs.readFile(path.join(local.directory, 'trace.jsonl'), 'utf8'), local.title);
});

test('a detached controller prevents deletion before the confirmation prompt', async t => {
  const { storage, context, state, local } = await savedRuns(t);
  await deactivate();
  state.set('runs', [{ ...local, status: 'running', controllerPid: process.pid }]);
  activate(context);
  t.mock.method(host.window, 'showQuickPick', async (items: PickItems) => items);
  const warning = t.mock.method(host.window, 'showWarningMessage');
  await host.handlers.get('eureka.deleteRuns')!();
  assert.equal(warning.mock.callCount(), 0);
  assert.match(host.window.showErrorMessage.mock.calls[0].arguments[0], /active in another VS Code window/);
  assert.equal(await fs.readFile(path.join(local.directory, 'trace.jsonl'), 'utf8'), local.title);
  await assert.rejects(fs.access(path.join(storage, 'deleted-runs')), { code: 'ENOENT' });
});

test('a storage error partway through a deletion leaves the remaining run available for retry', async t => {
  const { context, state, storage, local } = await savedRuns(t);
  await deactivate();
  const id = randomUUID(), other = { ...local, id, title: 'Later proof', directory: path.join(storage, 'runs', id) };
  await fs.mkdir(other.directory);
  state.set('runs', [local, other]);
  activate(context);
  t.mock.method(host.window, 'showQuickPick', async (items: PickItems) => items);
  const parked = other.directory + '.moved';
  const warning = t.mock.method(host.window, 'showWarningMessage', async () => {
    // The storage changes after preflight but before the user confirms.
    await fs.rename(other.directory, parked);
    await fs.writeFile(other.directory, 'occupied');
    return 'Delete';
  });
  await host.handlers.get('eureka.deleteRuns')!();
  assert.match(host.window.showErrorMessage.mock.calls[0].arguments[0], /special file/);
  assert.deepEqual(state.get('runs'), [other]);
  assert.deepEqual(await fs.readdir(path.join(storage, 'deleted-runs')), [local.id]);
  assert.equal(await fs.readFile(other.directory, 'utf8'), 'occupied');
  await fs.unlink(other.directory);
  await fs.rename(parked, other.directory);
  warning.mock.mockImplementation(async () => 'Delete');
  await host.handlers.get('eureka.deleteRuns')!();
  assert.deepEqual(state.get('runs'), []);
  assert.deepEqual((await fs.readdir(path.join(storage, 'deleted-runs'))).sort(), [local.id, other.id].sort());
});

const remoteEndpoint = 'https://provider.example/v1';
const localEndpoint = 'http://localhost:8000/v1';
const modelSteps = ['model endpoint', 'model identifier', 'endpoint authentication', 'API key', 'token score policy'] as const;
type ModelStep = typeof modelSteps[number];

async function modelProfile(t: TestContext, local = false, cancelAt?: ModelStep) {
  const { context, keys, secrets } = await profile(t);
  const settings = new Map<string, unknown>([['baseUrl', remoteEndpoint], ['model', 'previous-model']]);
  const update = t.mock.fn(async (name: string, value: unknown, target: number) => {
    assert.equal(target, host.ConfigurationTarget.Global);
    settings.set(name, value);
  });
  t.mock.method(host.workspace, 'getConfiguration', (section: string) => {
    assert.equal(section, 'eureka');
    return { get: (key: string, fallback?: unknown) => settings.get(key) ?? fallback, update };
  });
  const prompts: string[] = [];
  const step = (title: string | undefined) => {
    const name = title?.replace(/^Eureka: /, '');
    assert.ok(name && modelSteps.some(s => s === name), title);
    prompts.push(name);
    return name;
  };
  t.mock.method(host.window, 'showInputBox', async (options: InputBoxOptions) => {
    const name = step(options.title);
    if (name === cancelAt) return undefined;
    const validate = options.validateInput!;
    if (name === 'model endpoint') {
      assert.equal(options.value, remoteEndpoint);
      assert.match(String(await validate('http://provider.example/v1')), /HTTPS/);
      const url = (local ? localEndpoint : remoteEndpoint) + '/';
      assert.equal(await validate(url), undefined);
      return url;
    }
    if (name === 'model identifier') {
      assert.equal(options.value, 'previous-model');
      assert.match(String(await validate('  ')), /model identifier/);
      assert.equal(await validate(' test-model '), undefined);
      return ' test-model ';
    }
    assert.equal(name, 'API key');
    assert.equal(options.password, true);
    assert.match(String(await validate('  ')), /API key/);
    assert.equal(await validate(' fixture-token '), undefined);
    return ' fixture-token ';
  });
  t.mock.method(host.window, 'showQuickPick', async (choices: readonly unknown[], options: { title: string }) => {
    const name = step(options.title);
    if (name === cancelAt) return undefined;
    if (name === 'endpoint authentication') {
      const answer = choices.find(item => typeof item === 'string' && item.startsWith(local ? 'No bearer' : 'API key'));
      assert.ok(answer);
      return answer;
    }
    assert.equal(name, 'token score policy');
    const choicesWithPolicy = choices as { value: boolean }[];
    const policy = choicesWithPolicy.find(option => option.value === !local);
    assert.ok(policy);
    return policy;
  });
  const notice = t.mock.method(host.window, 'showInformationMessage');
  activate(context);
  return { prompts, settings, keys, secrets, notice, update };
}

for (const cancelAt of modelSteps) {
  test('cancelling model configuration at ' + cancelAt + ' leaves settings and credentials intact', async t => {
    const { prompts, keys, settings, update, notice } = await modelProfile(t, false, cancelAt);
    keys.set('eureka.apiKey:' + remoteEndpoint, 'previous-fixture-token');
    await host.handlers.get('eureka.configureModel')!();
    assert.deepEqual(prompts, modelSteps.slice(0, modelSteps.indexOf(cancelAt) + 1));
    assert.equal(update.mock.callCount(), 0);
    assert.equal(settings.get('model'), 'previous-model');
    assert.deepEqual([...keys.values()], ['previous-fixture-token']);
    assert.equal(notice.mock.callCount(), 0);
    assert.equal(host.window.showErrorMessage.mock.callCount(), 0);
  });
}

test('a remote model stores its key per endpoint and clearing it preserves another endpoint', async t => {
  const { prompts, keys, settings, notice } = await modelProfile(t);
  keys.set('eureka.apiKey:https://elsewhere.example/v1', 'other-fixture-token');
  await host.handlers.get('eureka.configureModel')!();
  assert.deepEqual(prompts, modelSteps);
  assert.deepEqual(Object.fromEntries(settings), { baseUrl: remoteEndpoint, model: 'test-model', noBearerAuth: false, logprobs: true });
  assert.equal(keys.get('eureka.apiKey:' + remoteEndpoint), 'fixture-token');
  await host.handlers.get('eureka.clearKey')!();
  assert.deepEqual([...keys], [['eureka.apiKey:https://elsewhere.example/v1', 'other-fixture-token']]);
  assert.equal(notice.mock.callCount(), 2);
  assert.equal(host.window.showErrorMessage.mock.callCount(), 0);
});

test('local model setup can omit both bearer authentication and output token scores', async t => {
  const { prompts, keys, settings, notice } = await modelProfile(t, true);
  await host.handlers.get('eureka.configureModel')!();
  assert.deepEqual(prompts, modelSteps.filter(name => name !== 'API key'));
  assert.deepEqual(Object.fromEntries(settings), { baseUrl: localEndpoint, model: 'test-model', noBearerAuth: true, logprobs: false });
  assert.equal(keys.size, 0);
  assert.equal(notice.mock.callCount(), 1);
  assert.equal(host.window.showErrorMessage.mock.callCount(), 0);
});

test('a locked credential store leaves the previous model active and reports the error', async t => {
  const { secrets, settings, update, notice } = await modelProfile(t);
  t.mock.method(secrets, 'store', async () => { throw new Error('Credential store is locked'); });
  await host.handlers.get('eureka.configureModel')!();
  assert.equal(settings.get('model'), 'previous-model');
  assert.equal(update.mock.callCount(), 0);
  assert.equal(notice.mock.callCount(), 0);
  assert.match(host.window.showErrorMessage.mock.calls[0].arguments[0], /Credential store is locked/);
});
