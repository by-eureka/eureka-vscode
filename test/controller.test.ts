import { test, type TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import childProcess, { ChildProcess, type SpawnOptions } from 'node:child_process';
import { fstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { launchController, rejectedBeforeRun, stopController } from '../src/controller';

function runDirectory(t: TestContext) {
  const storage = mkdtempSync(path.join(tmpdir(), 'eureka-controller-'));
  t.after(() => rmSync(storage, { recursive: true, force: true }));
  const directory = path.join(storage, 'runs', '12345678-1234-1234-1234-123456789abc');
  mkdirSync(directory, { recursive: true });
  return { storage, directory };
}

function captureSpawn(t: TestContext) {
  const child = new ChildProcess();
  const input = new PassThrough();
  Object.assign(child, { stdin: input });
  const launches: { program: string; args: string[]; options: SpawnOptions; log: number }[] = [];
  t.mock.method(childProcess, 'spawn', (program: string, args: string[], options: SpawnOptions) => {
    assert.ok(Array.isArray(options.stdio));
    const [stdin, log, errors] = options.stdio;
    assert.equal(stdin, 'pipe');
    assert.ok(typeof log === 'number');
    assert.equal(errors, log);
    writeSync(log, 'controller started\n');
    launches.push({ program, args, options, log });
    return child;
  });
  return { child, input, launches };
}

const runtime = { image: 'sha256:qualified', volume: 'lean-packages-fixture', socket: '/test/docker.sock', socketGid: 20 };

test('Docker receives one request on stdin and closes the cancellation pipe on stop', t => {
  const { directory, storage } = runDirectory(t);
  const { child, input, launches } = captureSpawn(t);
  const original = ['--image', 'local-image', '--prompt', 'Check both files.\nThen report.'];
  const invocation = { executable: '/opt/eureka/harness', cwd: '/opt/eureka', args: [...original] };
  const key = 'fixture-only';
  assert.equal(launchController(invocation, directory, key, { storage, runtime }), child);
  assert.equal(launches.length, 1);
  const [launch] = launches;
  assert.equal(path.basename(launch.program), 'docker');
  assert.equal(launch.args.at(-1), runtime.image);
  assert.ok(!launch.args.some(arg => arg.includes(key)));
  assert.ok(!Object.values(launch.options.env ?? {}).includes(key));
  const line = input.read().toString();
  assert.equal(line.trimEnd().split('\n').length, 1);
  assert.ok(line.endsWith('\n'));
  assert.deepEqual(JSON.parse(line), { ...invocation, key, args: ['--image', runtime.image, ...original.slice(2),
    '--docker-verifier', '--packages-volume', runtime.volume] });
  assert.deepEqual(invocation.args, original);
  assert.equal(input.writableEnded, false);
  input.emit('error', new Error('controller exited before reading'));
  stopController(child);
  assert.equal(input.writableEnded, true);
  assert.equal(statSync(path.join(directory, 'run.log')).mode & 0o777, 0o600);
  assert.equal(readFileSync(path.join(directory, 'run.log'), 'utf8'), 'controller started\n');
  assert.throws(() => fstatSync(launch.log), { code: 'EBADF' });
  assert.throws(() => launchController(invocation, directory, key, { storage, runtime }), { code: 'EEXIST' });
  assert.equal(launches.length, 1);
});

test('a verification-only Docker request preserves its arguments and has no model key', t => {
  const { directory, storage } = runDirectory(t);
  const { input } = captureSpawn(t);
  const invocation = { executable: '/opt/eureka/harness', cwd: '/opt/eureka', args: ['--verify-only', 'saved.lean'] };
  launchController(invocation, directory, undefined, { storage, runtime });
  const request = JSON.parse(input.read().toString());
  assert.deepEqual(request, { ...invocation, args: [...invocation.args, '--docker-verifier', '--packages-volume', runtime.volume] });
});

test('native startup uses the supervisor and passes the key only in the child environment', t => {
  const { directory } = runDirectory(t);
  const { child, input, launches } = captureSpawn(t);
  const invocation = { executable: '/example/harness', cwd: directory, args: ['--workflow', 'learn'] };
  assert.equal(launchController(invocation, directory, 'fixture-only'), child);
  const [launch] = launches;
  assert.equal(launch.program, 'python3');
  assert.equal(launch.args[0], '-I');
  assert.equal(path.basename(launch.args[1]), 'native-controller.py');
  assert.deepEqual(launch.args.slice(2), [invocation.executable, ...invocation.args]);
  assert.equal(launch.options.cwd, directory);
  assert.equal(launch.options.shell, false);
  assert.equal(launch.options.env?.DEEPSEEK_API_KEY, 'fixture-only');
  assert.equal(input.read(), null);
  input.emit('error', new Error('supervisor exited'));
  stopController(child);
  assert.equal(input.writableEnded, true);
});

test('a controller without an input pipe receives SIGTERM', t => {
  const child = new ChildProcess();
  const kill = t.mock.method(child, 'kill', () => true);
  stopController(child);
  assert.deepEqual(kill.mock.calls.map(call => call.arguments), [['SIGTERM']]);
});

test('a failed spawn releases the log descriptor and retains the startup log', t => {
  const { directory } = runDirectory(t);
  let descriptor: number | undefined;
  t.mock.method(childProcess, 'spawn', (_program: string, _args: string[], options: SpawnOptions) => {
    assert.ok(Array.isArray(options.stdio) && typeof options.stdio[1] === 'number');
    descriptor = options.stdio[1];
    writeSync(descriptor, 'starting supervisor\n');
    throw new Error('supervisor unavailable');
  });
  assert.throws(() => launchController({ executable: '/example/harness', cwd: directory, args: [] }, directory),
    /supervisor unavailable/);
  assert.ok(typeof descriptor === 'number');
  const closed = descriptor;
  assert.throws(() => fstatSync(closed), { code: 'EBADF' });
  assert.equal(readFileSync(path.join(directory, 'run.log'), 'utf8'), 'starting supervisor\n');
});


test('missing or unreadable run evidence keeps the controller exit inconclusive', async t => {
  const { directory } = runDirectory(t);
  assert.equal(await rejectedBeforeRun(directory), false);
  const file = path.join(directory, 'ordinary-file');
  writeFileSync(file, 'not a run directory');
  assert.equal(await rejectedBeforeRun(file), false);
});
