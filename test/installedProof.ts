import * as vscode from 'vscode';
import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as http from 'node:http';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

async function managedSetup(expectedDigest: string) {
  const extension = vscode.extensions.getExtension('by-eureka.eureka-lean')!;
  const { dockerImages, dockerSourceCommit } = JSON.parse(await fs.readFile(path.join(extension.extensionPath, 'runtime-lock.json'), 'utf8'));
  if (process.env.EUREKA_UPGRADE_PHASE !== 'seed') assert.equal(dockerImages.core, expectedDigest);
  let started = false, finished = false;
  const events = vscode.tasks.onDidStartTaskProcess(e => {
    if (e.execution.task.definition.type === 'eureka-setup') started = true;
  });
  let exitCode: number | undefined;
  const completion = vscode.tasks.onDidEndTaskProcess(e => {
    if (e.execution.task.definition.type === 'eureka-setup') exitCode = e.exitCode;
  });
  try {
    const setup = vscode.commands.executeCommand('eureka.setup').then(() => { finished = true; });
    // Choose the first runtime in the actual setup picker in this isolated window.
    for (let i = 0; i < 150 && !started && !finished; i++) {
      await delay(200);
      if (!started && !finished) await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
    }
    assert.ok(started, 'Setup started the Docker download task');
    await setup;
    assert.equal(exitCode, 0, 'Docker must pull the packaged runtime without a registry login');
    const [inspected] = JSON.parse(execFileSync('docker', ['image', 'inspect', dockerImages.core], { encoding: 'utf8' }));
    assert.equal(inspected.Config.Labels['org.opencontainers.image.revision'], dockerSourceCommit, 'Downloaded runtime matches the recorded source');
    const expectedId = inspected.Id;
    assert.equal(vscode.workspace.getConfiguration('eureka').get('image'), expectedId, 'Setup verified the sample and selected the pinned download');
  } finally { events.dispose(); completion.dispose(); }
}

/** Exercise public commands, a scripted Responses provider and the real verifier. */
export async function installedProof(workspace: string, image: string) {
  assert.ok(process.env.EUREKA_INSTALLED_ROOT && process.env.EUREKA_SMOKE_PROFILE);
  const file = 'Proofs/Solution.lean', original = path.join(workspace, file);
  const before = await fs.readFile(original, 'utf8');
  const proof = before.replace('by\n  sorry', 'Nat.add_comm a b').replace('by\n  sorry', 'Nat.two_mul n');
  let requests = 0;
  const server = http.createServer((req, res) => {
    if (req.url !== '/responses' || req.method !== 'POST') { res.writeHead(404).end(); return; }
    req.resume();
    const call = (name: string, args: object) => ({ type: 'function_call', call_id: `call-${requests}-${name}`, name, arguments: JSON.stringify(args) });
    requests++;
    const events = [call('write_file', { path: file, content: proof }), call('submit', {})].map(item => ({ type: 'response.output_item.done', item }));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end([...events, { type: 'response.completed', response: { usage: { input_tokens: 10, output_tokens: 7 } } }].map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const config = vscode.workspace.getConfiguration('eureka');
  try {
    const address = server.address(); assert.ok(address && typeof address === 'object');
    for (const [name, value] of Object.entries({ ...(process.env.EUREKA_VERIFY_MANAGED_SETUP ? {} : { executionBackend: 'docker', image }), baseUrl: `http://127.0.0.1:${address.port}`, model: 'fixture', noBearerAuth: true, logprobs: false, maxTurns: 3, agents: 1 })) {
      await config.update(name, value, vscode.ConfigurationTarget.Global);
    }
    if (process.env.EUREKA_VERIFY_MANAGED_SETUP) await managedSetup(image);
    const uri = vscode.Uri.file(original);
    const runs = path.join(process.env.EUREKA_SMOKE_PROFILE!, 'User/globalStorage/by-eureka.eureka-lean/runs');
    const prior = new Set(await fs.readdir(runs).catch((err: NodeJS.ErrnoException) => { if (err.code === 'ENOENT') return []; throw err; }));
    await vscode.commands.executeCommand('eureka.runAtSelection', uri, new vscode.Range(0, 0, 1, 5), 'autoprove');
    const id = (await fs.readdir(runs)).find(value => !prior.has(value)); assert.ok(id, 'Controller created a new run');
    const run = path.join(runs, id);
    let verified = false;
    for (let i = 0; i < 480; i++) {
      const record = JSON.parse(await fs.readFile(path.join(run, 'run.json'), 'utf8'));
      verified = record.status === 'completed' && Object.values(record.receipts ?? {}).some(r => (r as { status: string }).status === 'verified');
      if (verified || ['failed','stopped','unfinished'].includes(record.status)) break;
      await delay(250);
    }
    assert.ok(verified && requests > 0, await fs.readFile(path.join(run, 'run.log'), 'utf8'));
    assert.equal(await fs.readFile(original, 'utf8'), before);
    await vscode.commands.executeCommand('eureka.reviewChanges');
    await vscode.commands.executeCommand('eureka.applyReviewedChanges');
    assert.equal(await fs.readFile(original, 'utf8'), proof);
    await vscode.commands.executeCommand('eureka.undoReviewedChanges');
    assert.equal(await fs.readFile(original, 'utf8'), before);
  } finally { server.close(); }
}
