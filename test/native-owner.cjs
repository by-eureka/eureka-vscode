// Run the real launch path with a disposable controller. No provider calls.
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { launchController } = require('../dist/src/controller');

if (process.argv[2] === 'owner') {
  const dir = process.argv[3];
  launchController({ executable: process.execPath, cwd: dir, args: [__filename, 'controller', dir] }, dir);
} else if (process.argv[2] === 'controller') {
  const dir = process.argv[3];
  process.on('SIGTERM', async () => { await fs.writeFile(path.join(dir, 'stopped'), 'ok'); process.exit(0); });
  fs.writeFile(path.join(dir, 'ready'), String(process.pid));
  setTimeout(() => process.exit(2), 30000);
} else {
  async function waitFor(file) {
    for (let i = 0; i < 200; i++) {
      try { return await fs.readFile(file, 'utf8'); }
      catch (e) { if (e.code !== 'ENOENT') throw e; }
      await delay(50);
    }
    throw new Error('Timed out waiting for ' + file);
  }
  (async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'eureka-owner-'));
    const owner = spawn(process.execPath, [__filename, 'owner', dir]);
    const closed = once(owner, 'close');
    try {
      await waitFor(path.join(dir, 'ready'));
      owner.kill('SIGKILL'); await closed;
      await waitFor(path.join(dir, 'stopped'));
      console.log('Native controller stopped after abrupt owner exit');
    } finally { owner.kill(); await fs.rm(dir, { recursive: true, force: true }); }
  })().catch(e => { console.error(e); process.exitCode = 1; });
}
