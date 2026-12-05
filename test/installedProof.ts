import * as vscode from 'vscode';
import * as assert from 'node:assert/strict';
import * as http from 'node:http';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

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
    for (const [name, value] of Object.entries({ executionBackend: 'docker', image, baseUrl: `http://127.0.0.1:${address.port}`, model: 'fixture', noBearerAuth: true, logprobs: false, maxTurns: 3, agents: 1 })) {
      await config.update(name, value, vscode.ConfigurationTarget.Global);
    }
    const uri = vscode.Uri.file(original);
    await vscode.commands.executeCommand('eureka.runAtSelection', uri, new vscode.Range(0, 0, 1, 5), 'autoprove');
    const runs = path.join(process.env.EUREKA_SMOKE_PROFILE!, 'User/globalStorage/by-eureka.eureka-lean/runs');
    const [id] = await fs.readdir(runs);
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
