import { test, TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import sync = require('node:fs');
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { once } from 'node:events';
import { dockerAvailable, ensureDockerRunStopped, prepareDockerRuntime, verifyDockerRuntime } from '../src/docker';

const image = 'sha256:' + 'd'.repeat(64);
const volume = 'eureka-packages-' + image.slice(7);
type Call = { args: string[]; request?: { executable?: string; args?: string[]; toolchain?: string; packages?: unknown[] } };

async function daemon(t: TestContext) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'eureka-docker-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'bin'));
  const executable = path.join(root, 'bin', 'docker');
  await fs.copyFile(path.resolve('test/fixtures/docker-cli.cjs'), executable);
  await fs.chmod(executable, 0o700);
  const socket = path.join(root, 'docker.sock');
  const listener = net.createServer();
  listener.listen(socket); await once(listener, 'listening');
  t.after(() => new Promise<void>(resolve => listener.close(() => resolve())));
  const exists = sync.existsSync;
  t.mock.method(sync, 'existsSync', (p: sync.PathLike) => String(p).endsWith('/docker') ? false : exists(p));
  for (const name of ['ELAN_HOME', 'DOCKER_HOST', 'DOCKER_CONTEXT']) {
    const prior = process.env[name];
    t.after(() => { if (prior === undefined) delete process.env[name]; else process.env[name] = prior; });
    delete process.env[name];
  }
  // The controller's documented toolchain bin directory is first on its search path.
  process.env.ELAN_HOME = root;
  const defaults = { id: image, label: '1', os: 'linux', address: 'unix://' + socket, volumeId: image };
  const configure = (values: Record<string, unknown> = {}) => fs.writeFile(path.join(root, 'daemon.json'), JSON.stringify({ ...defaults, ...values }));
  const calls = async (): Promise<Call[]> => (await fs.readFile(path.join(root, 'calls.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  await configure();
  return { root, socket, configure, calls, runtime: { image, volume, socket, socketGid: (await fs.stat(socket)).gid } };
}

test('setup qualifies the project against an immutable image using the selected daemon socket', async t => {
  const d = await daemon(t);
  const packages = [{ name: 'mathlib', rev: 'sample-revision' }];
  await fs.writeFile(path.join(d.root, 'lake-manifest.json'), JSON.stringify({ packages }));
  await fs.writeFile(path.join(d.root, 'lean-toolchain'), 'leanprover/lean4:v4.35.0\n');
  process.env.DOCKER_HOST = 'unix://' + d.socket;
  await d.configure({ address: 'tcp://unused' });
  assert.deepEqual(await prepareDockerRuntime('custom:preview', d.root), { ...d.runtime, hostNetwork: process.platform === 'linux' });
  const calls = await d.calls();
  assert.ok(calls.some(c => c.args.join(' ') === 'image inspect -- custom:preview'));
  assert.ok(calls.some(c => c.args.join(' ') === 'volume create --label io.eureka.runtime=' + image + ' ' + volume));
  const probe = calls.find(c => c.args.includes('/opt/eureka/preflight.py'))!;
  assert.deepEqual(probe.request, { toolchain: 'leanprover/lean4:v4.35.0', packages });
  assert.ok(probe.args.includes(image));
  assert.ok(probe.args.includes('type=volume,source=' + volume + ',target=/opt/eureka/packages,readonly'));
  process.env.DOCKER_CONTEXT = 'desktop-linux'; process.env.DOCKER_HOST = 'tcp://unused';
  await d.configure({ desktop: true });
  assert.deepEqual(await prepareDockerRuntime('custom:preview'), { image, volume, socket: '/var/run/docker.sock', socketGid: 0, hostNetwork: false });
  assert.deepEqual((await d.calls()).filter(c => c.args.includes('/opt/eureka/preflight.py')).at(-1)!.request, { packages: [] });
});

test('Docker setup reports the failing prerequisite before the sample proof starts', async t => {
  const d = await daemon(t);
  for (const [options, error] of [
    [{ offline: true }, /daemon unavailable/], [{ os: 'windows' }, /Linux containers/],
    [{ label: '0' }, /Eureka Docker runtime image/], [{ id: 'tag-only' }, /Eureka Docker runtime image/],
    [{ address: 'tcp://host' }, /local Docker engine/], [{ address: 'unix://' + path.join(d.root, 'daemon.json') }, /not a Unix socket/],
    [{ volumeId: 'another-image' }, /belongs to another image/], [{ preflightError: 'toolchain mismatch' }, /toolchain mismatch/],
    [{ preflightExitCode: 17 }, /Docker runtime check failed \(exit 17\)/],
  ] as const) {
    await d.configure(options);
    await assert.rejects(prepareDockerRuntime('image'), error);
  }
  await d.configure();
  const manifest = path.join(d.root, 'lake-manifest.json');
  const probes = (calls: Call[]) => calls.filter(c => c.args.includes('/opt/eureka/preflight.py')).length;
  const before = probes(await d.calls());
  for (const [data, message] of [[{}, /packages array/], [null, /packages array/],
    [{ packages: [null] }, /Invalid package name/]] as const) {
    await fs.writeFile(manifest, JSON.stringify(data));
    await assert.rejects(prepareDockerRuntime('image', d.root), message);
  }
  assert.equal(probes(await d.calls()), before);
  await fs.writeFile(manifest, '{"packages":[]}');
  await fs.writeFile(path.join(d.root, 'lean-toolchain'), 'leanprover/lean4:v4.35.0');
  await prepareDockerRuntime('image', d.root);
  assert.equal(probes(await d.calls()), before + 1);
  assert.ok(!(await d.calls()).some(c => c.args.includes('--init')));
  await dockerAvailable();
});

test('successful setup requires the verified sample receipt and matching source', async t => {
  const d = await daemon(t);
  for (const mode of ['verified', 'silent', 'rejected', 'wrong-path', 'different-source', 'failed']) {
    await d.configure({ verifier: mode });
    const check = verifyDockerRuntime(d.runtime, d.root);
    if (mode === 'verified') await check;
    else await assert.rejects(check, mode === 'failed' ? /independent verifier unavailable/ : /sample proof/i, mode);
    assert.deepEqual(await fs.readdir(path.join(d.root, 'runs')), [], mode);
  }
  const launches = (await d.calls()).filter(c => c.args.includes('--init'));
  assert.equal(launches.length, 6);
  for (const { args, request } of launches) {
    assert.ok(args.includes(image));
    assert.equal(request?.executable, '/opt/eureka/harness/target/debug/harness');
    assert.ok(request.args?.includes('--verify-only') && request.args.includes('--docker-verifier'));
  }
});

test('a busy controller or worker keeps its files until Docker confirms cleanup', async t => {
  const d = await daemon(t);
  for (const prefix of ['name=', 'label=']) {
    await d.configure({ busy: prefix });
    await assert.rejects(verifyDockerRuntime(d.runtime, d.root), /still has a controller or worker container/);
  }
  const runs = path.join(d.root, 'runs');
  const ids = await fs.readdir(runs);
  assert.equal(ids.length, 2);
  await d.configure();
  for (const id of ids) {
    await ensureDockerRunStopped(path.join(runs, id));
    assert.match(await fs.readFile(path.join(runs, id, 'setup-candidate.lean'), 'utf8'), /Nat.add_comm/);
    const filters = (await d.calls()).filter(c => c.args[0] === 'ps').map(c => c.args.at(-1));
    assert.ok(filters.includes('name=^/eureka-controller-' + id + '$'));
    assert.ok(filters.includes('label=eureka.controller=' + id));
  }
});
