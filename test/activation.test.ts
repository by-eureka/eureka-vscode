import * as assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { registerHooks } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { beforeEach, test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { Disposable, ExtensionContext } from 'vscode';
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
  const context = {
    subscriptions,
    globalStorageUri: { fsPath: storage },
    globalState: {
      get: (key: string, fallback: unknown) => state.get(key) ?? fallback,
      update: async (key: string, value: unknown) => { state.set(key, value); },
    },
    secrets: { onDidChange: host.resource },
  } as unknown as ExtensionContext;
  t.after(async () => {
    try { await deactivate(); } finally { await fs.rm(storage, { recursive: true, force: true }); }
  });
  return { context, storage, state, subscriptions };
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
