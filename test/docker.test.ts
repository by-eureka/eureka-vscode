import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { bindMount, controllerArguments, useDocker } from '../src/docker';

test('Docker mounts reject option injection and preserve spaces as literal arguments', () => {
  assert.equal(bindMount('/Users/a/Library/Application Support/runs'), 'type=bind,source=/Users/a/Library/Application Support/runs,target=/Users/a/Library/Application Support/runs');
  assert.equal(bindMount('/workspace/proofs', '/proofs', true), 'type=bind,source=/workspace/proofs,target=/proofs,readonly');
  assert.throws(() => bindMount('/safe,target=/'));
  assert.throws(() => bindMount('/safe\npath'));
  const id = '12345678-1234-1234-1234-123456789abc';
  const args = controllerArguments({ image: 'sha256:fixture', volume: 'eureka-packages-fixture', socket: '/private/docker.sock', socketGid: 20 }, '/Users/a/storage', '/Users/a/storage/runs/' + id);
  assert.ok(args.includes('--read-only'));
  assert.ok(!args.includes('--privileged'));
  assert.ok(!args.some(a => a.includes('apiKey')));
  assert.ok(args.includes('type=bind,source=/Users/a/storage/runs,target=/Users/a/storage/runs'));
  assert.ok(args.includes('EUREKA_DOCKER_HOST_LOOPBACK=1'));
  const native = controllerArguments({ image: 'x', volume: 'x', socket: '/socket', socketGid: 0, hostNetwork: true }, '/storage', '/storage/runs/' + id);
  assert.ok(native.includes('host'));
  assert.ok(!native.includes('EUREKA_DOCKER_HOST_LOOPBACK=1'));
  assert.throws(() => controllerArguments({ image: 'x', volume: 'x', socket: '/socket', socketGid: 0 }, '/storage', '/storage/runs/other'));
});
test('automatic backend uses prebuilt images while retaining configured Linux checkouts', () => {
  assert.equal(useDocker('auto', 'darwin'), true);
  assert.equal(useDocker('auto', 'linux'), true);
  assert.equal(useDocker('auto', 'linux', true), false);
  assert.equal(useDocker('docker', 'linux'), true);
});

test('a root process cannot start the Docker controller', t => {
  if (process.getuid) t.mock.method(process as { getuid(): number }, 'getuid', () => 0);
  const runtime = { image: 'image', volume: 'packages', socket: '/var/run/docker.sock', socketGid: 0 };
  const run = '/storage/runs/12345678-1234-1234-1234-123456789abc';
  assert.throws(() => controllerArguments(runtime, '/storage', run), /as your normal user/);
});
