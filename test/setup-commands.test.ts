import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { test, type TestContext } from 'node:test';
import * as docker from '../src/docker';
import * as invocation from '../src/invocation';
import { projectSpec } from '../src/project';
import * as setupOptions from '../src/setup';
import * as host from './fixtures/activationHost';
import { activate, deactivate, profile } from './fixtures/testExtension';

const command = (name: string) => host.handlers.get('eureka.' + name)!();
const error = () => host.window.showErrorMessage.mock.calls.at(-1)?.arguments[0] ?? '';
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

async function setup(t: TestContext, backend = 'docker') {
  const { storage, context } = await profile(t);
  const root = path.join(storage, 'project');
  await fs.cp('test/fixtures/core', root, { recursive: true });
  await fs.copyFile('runtime-lock.json', path.join(storage, 'runtime-lock.json'));
  const lock = JSON.parse(await fs.readFile('runtime-lock.json', 'utf8'));
  const folder = { uri: host.Uri.file(root) };
  host.workspace.workspaceFolders.push(folder); host.workspace.isTrusted = true;
  t.after(() => { host.workspace.workspaceFolders.length = 0; host.workspace.isTrusted = false; });
  t.mock.method(host.workspace, 'getWorkspaceFolder', () => folder);
  const values: Record<string, unknown> = { executionBackend: backend, harnessPath: path.join(storage, 'previous'),
    image: 'previous-image', maxTurns: 10 };
  const updates: string[] = [];
  const write = t.mock.fn(async (key: string, value: unknown) => { values[key] = value; });
  t.mock.method(host.workspace, 'getConfiguration', () => ({
    get: (key: string, fallback?: unknown) => values[key] ?? fallback,
    inspect: (key: string) => ({ globalValue: values[key] }),
    update: async (key: string, value: unknown, target: number) => {
      assert.equal(target, host.ConfigurationTarget.Global); updates.push(key); await write(key, value);
    },
  }));
  t.mock.method(docker, 'dockerAvailable', async () => {});
  const image = { image: 'sha256:' + 'a'.repeat(64), volume: 'packages', socket: '/socket', socketGid: 0 };
  const prepare = t.mock.method(docker, 'prepareDockerRuntime', async () => image);
  const verify = t.mock.method(docker, 'verifyDockerRuntime', async () => {});
  const pick = t.mock.method(host.window, 'showQuickPick', async () => undefined as unknown);
  const input = t.mock.method(host.window, 'showInputBox', async () => undefined as string | undefined);
  const show = t.mock.method(host.window, 'showTextDocument');
  const info = t.mock.method(host.window, 'showInformationMessage');
  let finishTask: ((event: host.TaskResult) => void) | undefined;
  const listener = t.mock.method(host.tasks, 'onDidEndTaskProcess', (callback: (event: host.TaskResult) => void) => {
    finishTask = callback; return host.resource();
  });
  const execute = t.mock.method(host.tasks, 'executeTask', async (task: host.Task) => {
    finishTask!({ execution: { task }, exitCode: 0 });
  });
  activate(context);
  return { root, storage, lock, values, updates, write, image, prepare, verify, pick, input, show, info, listener, execute,
    finish: (task: host.Task, exitCode?: number) => finishTask!({ execution: { task }, exitCode }) };
}

test('existing Docker setup selects the independently verified image, and failures keep the old image', async t => {
  const x = await setup(t);
  x.pick.mock.mockImplementation(async () => ({ image: '' }));
  x.input.mock.mockImplementation(async () => 'custom:local');
  x.verify.mock.mockImplementationOnce(async () => { throw new Error('sample proof failed'); });
  await command('setup');
  assert.match(error(), /sample proof failed/);
  assert.deepEqual(x.updates, []);
  await command('setup');
  assert.deepEqual(x.prepare.mock.calls[1].arguments, ['custom:local', x.root]);
  assert.deepEqual(x.verify.mock.calls[1].arguments, [x.image, x.storage]);
  assert.deepEqual(x.updates, ['image']);
  assert.equal(x.values.image, x.image.image);
  await command('checkSetup');
  assert.deepEqual(x.prepare.mock.calls.at(-1)?.arguments, [x.image.image, x.root]);
});

test('a second setup and proof launch wait for the active runtime picker', async t => {
  const x = await setup(t), shown = deferred<void>(), choice = deferred<unknown>();
  x.pick.mock.mockImplementationOnce(async () => { shown.resolve(); return choice.promise; });
  const pending = command('setup'); await shown.promise;
  await command('setup');
  assert.match(error(), /setup is already running/i);
  await command('runProject');
  assert.match(error(), /setup/i);
  assert.equal(x.pick.mock.callCount(), 1);
  choice.resolve(undefined); await pending;
  await command('setup');
  assert.equal(x.pick.mock.callCount(), 2);
  assert.deepEqual(x.updates, []);
});

test('a proof workflow picker keeps its runtime until submitted or dismissed', async t => {
  const x = await setup(t), shown = deferred<void>(), choice = deferred<unknown>();
  x.pick.mock.mockImplementationOnce(async () => { shown.resolve(); return choice.promise; });
  const pending = command('runProject'); await shown.promise;
  await command('setup');
  assert.match(error(), /run/i);
  assert.equal(x.pick.mock.callCount(), 1);
  choice.resolve(undefined); await pending;
  await command('setup');
  assert.equal(x.pick.mock.callCount(), 2);
});

test('closing the editor during a runtime check keeps the previous settings', async t => {
  const x = await setup(t), verifying = deferred<void>(), end = deferred<void>();
  x.pick.mock.mockImplementation(async () => ({ image: '' }));
  x.input.mock.mockImplementation(async () => 'custom:local');
  x.verify.mock.mockImplementation(async () => { verifying.resolve(); return end.promise; });
  const pending = command('setup'); await verifying.promise;
  await deactivate(); end.resolve(); await pending;
  assert.deepEqual(x.updates, []);
});

test('Docker download failure releases the task listener and retry accepts only its own task', async t => {
  const x = await setup(t);
  x.pick.mock.mockImplementation(async items => items[0]);
  x.execute.mock.mockImplementationOnce(async task => { x.finish(task, 1); });
  await command('setup'); assert.match(error(), /download did not finish/i);
  assert.equal(x.verify.mock.callCount(), 0);
  assert.equal(x.listener.mock.calls[0].result?.dispose.mock.callCount(), 1);
  x.execute.mock.mockImplementationOnce(async task => {
    x.finish(new host.Task({ id: 'other' }, task.scope, task.name, task.source, task.execution), 1);
    x.finish(task, 0);
  });
  await command('setup');
  assert.deepEqual(x.execute.mock.calls[1].arguments[0].execution.args, ['pull', x.lock.dockerImages.core]);
  assert.equal(x.values.image, x.image.image);
  assert.equal(x.listener.mock.calls[1].result?.dispose.mock.callCount(), 1);
});

test('native setup checks project pins, installer status and the ready receipt before selecting a checkout', async t => {
  const x = await setup(t, 'native');
  x.pick.mock.mockImplementation(async () => ({ mode: 'system' }));
  const warning = t.mock.method(host.window, 'showWarningMessage');
  await fs.writeFile(path.join(x.root, 'lean-toolchain'), 'leanprover/lean4:v0.0.1');
  await command('setup'); assert.match(error(), /project selects/i);
  assert.equal(x.execute.mock.callCount(), 0);
  await fs.writeFile(path.join(x.root, 'lean-toolchain'), x.lock.leanToolchain);
  for (const [code, reason] of [[21, /systemd/], [22, /Bubblewrap/], [23, /Docker access/], [1, /did not finish/]] as const) {
    x.execute.mock.mockImplementationOnce(async task => { x.finish(task, code); });
    await command('setup'); assert.match(warning.mock.calls.at(-1)!.arguments[0], reason);
  }
  const install = setupOptions.installProfile(x.storage, x.lock);
  await fs.mkdir(install.root, { recursive: true });
  const ready = path.join(install.root, 'ready.json');
  await fs.writeFile(ready, '{}'); await command('setup');
  assert.match(error(), /completion record does not match/);
  assert.ok(x.execute.mock.calls[0].arguments[0].execution.args.includes('--allow-system'));
  await fs.writeFile(ready, JSON.stringify({ ...install, revision: x.lock.harnessTree }));
  await command('setup');
  assert.deepEqual(x.updates, [], 'a receipt alone cannot replace the working runtime if its binary is missing');
});

test('an invalid existing checkout leaves the previously selected native runtime intact', async t => {
  const x = await setup(t, 'native');
  x.pick.mock.mockImplementation(async () => ({ mode: 'existing' }));
  t.mock.method(host.window, 'showOpenDialog', async () => [host.Uri.file(path.join(x.storage, 'missing'))]);
  await command('setup');
  assert.match(error(), /missing/);
  assert.deepEqual(x.updates, []);
});

test('project preparation reopens existing templates and persists only the selected proof scope', async t => {
  const x = await setup(t);
  await command('prepareProject');
  assert.equal(x.show.mock.calls[0].arguments[0].fsPath, path.join(x.root, 'config.json'));
  assert.equal(x.pick.mock.callCount(), 0);
  await fs.unlink(path.join(x.root, 'config.json'));
  await command('prepareProject');
  const file = path.join(x.root, '.eureka/project.json');
  await assert.rejects(fs.access(file), { code: 'ENOENT' });
  x.pick.mock.mockImplementation(async () => [{ label: 'Proofs/Solution.lean' }]);
  await command('prepareProject');
  await assert.rejects(fs.access(file), { code: 'ENOENT' });
  x.input.mock.mockImplementation(async () => ' add_comm_nat, two_mul_eq ');
  await command('prepareProject');
  const spec = await projectSpec(x.root);
  assert.deepEqual(spec?.files, ['Proofs/Solution.lean']);
  assert.deepEqual(spec?.verification.theorem_names, ['add_comm_nat', 'two_mul_eq']);
  assert.equal(x.show.mock.calls.at(-1)?.arguments[0].fsPath, file);
});

test('a project preparation prompt answered after shutdown leaves the workspace untouched', async t => {
  const x = await setup(t), shown = deferred<void>(), reply = deferred<string>();
  await fs.unlink(path.join(x.root, 'config.json'));
  x.pick.mock.mockImplementation(async () => [{ label: 'Proofs/Solution.lean' }]);
  x.input.mock.mockImplementation(async () => { shown.resolve(); return reply.promise; });
  const pending = command('prepareProject'); await shown.promise;
  await deactivate(); reply.resolve('add_comm_nat'); await pending;
  assert.equal(await projectSpec(x.root), undefined);
});

async function nativeCheckout(t: TestContext, storage: string, source: string, packages: string) {
  const bin = path.join(storage, 'bin'), harness = path.join(source, 'harness/target/debug/harness');
  const skill = path.join(source, 'lean-beam/skills/lean-beam/SKILL.md');
  for (const directory of [bin, path.dirname(harness), path.dirname(skill), packages])
    await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(skill, 'fixture');
  await fs.writeFile(harness, '#!/bin/sh\necho --unlimited-turns\n', { mode: 0o755 });
  const checked = path.join(storage, 'commands');
  for (const program of ['elan', 'bwrap', 'systemd-run', 'docker'])
    await fs.writeFile(path.join(bin, program), '#!/bin/sh\necho "' + program + ' $*" >> "$CHECKED"\n', { mode: 0o755 });
  t.mock.method(invocation, 'controllerEnv', () => ({ PATH: bin, CHECKED: checked }));
  return checked;
}

test('a native setup checks each tool and restores prior settings when a write fails partway', async t => {
  const x = await setup(t, 'native'), install = setupOptions.installProfile(x.storage, x.lock);
  x.pick.mock.mockImplementation(async () => ({ mode: 'user' }));
  const checked = await nativeCheckout(t, x.storage, install.source, install.packages);
  await fs.writeFile(path.join(install.root, 'ready.json'), JSON.stringify({ ...install, revision: x.lock.harnessTree }));
  x.values.maxTurns = 0;
  x.write.mock.mockImplementationOnce(async () => { throw new Error('settings unavailable'); }, 1);
  const previous = { ...x.values };
  await command('setup');
  assert.deepEqual(x.values, previous); assert.match(error(), /settings unavailable/);
  await command('setup');
  assert.equal(x.values.harnessPath, install.source); assert.equal(x.values.packagesPath, install.packages);
  assert.equal(x.values.image, install.image);
  const probes = (await fs.readFile(checked, 'utf8')).trim().split('\n');
  assert.deepEqual(probes.slice(-5), ['elan --version', 'bwrap --version', 'systemd-run --user --wait --pipe --quiet true',
    'docker info --format {{.ServerVersion}}', 'docker image inspect ' + install.image]);
  assert.equal(x.execute.mock.calls.at(-1)?.arguments[0].execution.args.includes('--allow-system'), false);
});

test('Check Setup saves the chosen native checkout only after its project packages and runtime pass', async t => {
  const x = await setup(t, 'native');
  x.values.harnessPath = '';
  const checkout = path.join(x.storage, 'my stable checkout'), packages = path.join(checkout, 'lean-packages-stable');
  const checked = await nativeCheckout(t, x.storage, checkout, packages);
  await fs.writeFile(path.join(x.root, 'lake-manifest.json'), JSON.stringify({ packages: [{ name: 'mathlib' }] }));
  x.pick.mock.mockImplementation(async () => ({ mode: 'existing' }));
  const dialog = t.mock.method(host.window, 'showOpenDialog', async () => undefined as ReturnType<typeof host.Uri.file>[] | undefined);
  await command('checkSetup');
  assert.deepEqual(x.updates, []);
  dialog.mock.mockImplementation(async () => [host.Uri.file(checkout)]);
  await command('checkSetup');
  assert.match(error(), /missing prepared packages: mathlib/);
  assert.equal(x.values.harnessPath, '');
  await assert.rejects(fs.access(checked), { code: 'ENOENT' });
  await fs.mkdir(path.join(packages, 'mathlib'));
  await command('checkSetup');
  assert.deepEqual(x.updates, ['harnessPath']);
  assert.equal(x.values.harnessPath, checkout);
  assert.match(x.info.mock.calls.at(-1)!.arguments[0], /selected Eureka checkout passed/);
  const before = await fs.readFile(checked, 'utf8');
  assert.match(before, /docker image inspect previous-image/);
  const picks = x.pick.mock.callCount();
  await command('checkSetup');
  assert.equal(x.pick.mock.callCount(), picks);
  assert.equal(await fs.readFile(checked, 'utf8'), before + before);
  assert.equal(x.execute.mock.callCount(), 0);
});

test('setup on an unsupported extension host shows the remote Linux instructions before selecting a runtime', async t => {
  const x = await setup(t);
  const windows = setupOptions.setupPlatform('win32');
  t.mock.method(setupOptions, 'setupPlatform', () => windows);
  await command('setup');
  assert.match(x.info.mock.calls.at(-1)!.arguments[0], /extension on your Linux machine/);
  assert.equal(x.pick.mock.callCount(), 0);
  assert.equal(x.execute.mock.callCount(), 0);
  assert.deepEqual(x.updates, []);
});

test('a proof can run its own first-time setup and dismiss the workflow afterwards', async t => {
  const x = await setup(t); x.values.image = 'eureka-lean:stable';
  x.pick.mock.mockImplementation(async (_items, options) => options.title.includes('Docker Runtime') ? { image: '' } : undefined);
  x.input.mock.mockImplementation(async () => 'working:local');
  await command('runProject');
  assert.equal(x.values.image, x.image.image);
  assert.equal(x.verify.mock.callCount(), 1);
  assert.equal(x.pick.mock.calls.at(-1)?.arguments[1]?.title, 'Eureka: choose a workflow');
  assert.equal(host.window.showErrorMessage.mock.callCount(), 0);
});

test('a task cancelled before spawn releases setup, while a started task keeps its process exit code', async t => {
  const x = await setup(t);
  x.pick.mock.mockImplementation(async items => items[0]);
  let started!: (event: host.TaskResult) => void, ended!: (event: host.TaskResult) => void;
  const onStart = t.mock.method(host.tasks, 'onDidStartTaskProcess', (fn: typeof started) => { started = fn; return host.resource(); });
  const onEnd = t.mock.method(host.tasks, 'onDidEndTask', (fn: typeof ended) => { ended = fn; return host.resource(); });
  x.execute.mock.mockImplementationOnce(async task => { ended({ execution: { task } }); });
  await command('setup');
  assert.match(error(), /download did not finish/);
  assert.deepEqual(x.updates, []);
  x.execute.mock.mockImplementationOnce(async task => {
    const event = { execution: { task } };
    started(event); ended(event); x.finish(task, 0);
  });
  await command('setup');
  assert.equal(x.values.image, x.image.image);
  for (const registration of [onStart, onEnd, x.listener]) {
    assert.equal(registration.mock.callCount(), 2);
    assert.ok(registration.mock.calls.every(c => c.result?.dispose.mock.callCount() === 1));
  }
});

test('deactivating during a download releases the listener without selecting the unfinished image', async t => {
  const x = await setup(t), started = deferred<void>();
  x.pick.mock.mockImplementation(async items => items[0]);
  x.execute.mock.mockImplementation(async () => { started.resolve(); });
  const pending = command('setup'); await started.promise;
  await deactivate(); await pending;
  assert.deepEqual(x.updates, []);
  assert.equal(x.verify.mock.callCount(), 0);
  assert.equal(x.listener.mock.calls[0].result?.dispose.mock.callCount(), 1);
});

test('managed setup identifies a malformed manifest and starts only after the project is repaired', async t => {
  const x = await setup(t, 'native');
  x.pick.mock.mockImplementation(async () => ({ mode: 'user' }));
  const file = path.join(x.root, 'lake-manifest.json');
  await fs.writeFile(path.join(x.root, 'lean-toolchain'), x.lock.leanToolchain);
  for (const [manifest, message] of [[null, /lake-manifest\.json needs a packages array/],
    [{ packages: [null] }, /Invalid package name in lake-manifest\.json/]] as const) {
    await fs.writeFile(file, JSON.stringify(manifest));
    await command('setup');
    assert.match(error(), message);
    assert.equal(x.execute.mock.callCount(), 0);
    assert.deepEqual(x.updates, []);
  }
  await fs.writeFile(file, JSON.stringify({ packages: x.lock.packages }));
  x.execute.mock.mockImplementationOnce(async task => { x.finish(task, 1); });
  await command('setup');
  assert.equal(x.execute.mock.callCount(), 1);
});
