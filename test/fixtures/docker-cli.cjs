#!/usr/bin/env node
// Scripted Docker protocol peer. Each test gets a private copy beside its response settings.
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const root = path.dirname(__dirname);
const settings = JSON.parse(fs.readFileSync(path.join(root, 'daemon.json'), 'utf8'));
const args = process.argv.slice(2);
function record(request) {
  fs.appendFileSync(path.join(root, 'calls.jsonl'), JSON.stringify({ args, request }) + '\n');
}
function reply(data) { process.stdout.write(JSON.stringify(data)); }
async function main() {
  const [action, sub] = args;
  if (action !== 'run') record();
  if (action === 'info') {
    if (settings.offline) throw new Error('daemon unavailable');
    if (args.includes('{{.OperatingSystem}}')) return console.log(settings.desktop ? 'Docker Desktop' : 'Linux');
    return reply({ OSType: settings.os });
  }
  if (action === 'image' && sub === 'inspect')
    return reply([{ Id: settings.id, Config: { Labels: { 'io.eureka.runtime': settings.label } } }]);
  if (action === 'context' && sub === 'inspect') return reply([{ Endpoints: { docker: { Host: settings.address } } }]);
  if (action === 'volume' && sub === 'create') return console.log(args.at(-1));
  if (action === 'volume' && sub === 'inspect') return reply([{ Labels: { 'io.eureka.runtime': settings.volumeId } }]);
  if (action === 'ps') return console.log(args.at(-1).startsWith(settings.busy ?? '!') ? 'still-running' : '');
  if (action !== 'run') throw new Error('Unexpected Docker operation');
  if (args.includes('/opt/eureka/preflight.py')) {
    let text = ''; for await (const chunk of process.stdin) text += chunk;
    record(JSON.parse(text));
    if (settings.preflightExitCode !== undefined) process.exitCode = settings.preflightExitCode;
    if (settings.preflightError) throw new Error(settings.preflightError);
    return;
  }
  if (!args.includes('--init')) throw new Error('Unknown run request');
  for await (const line of readline.createInterface({ input: process.stdin })) {
    const request = JSON.parse(line);
    record(request);
    const arg = flag => request.args[request.args.indexOf(flag) + 1];
    if (settings.verifier === 'failed') throw new Error('independent verifier unavailable');
    if (settings.verifier === 'silent') break;
    const output = path.join(arg('--store'), 'pool-sample', 'attempts', 'reverification');
    fs.mkdirSync(output, { recursive: true });
    const candidate = path.join(output, 'candidate.lean');
    fs.copyFileSync(arg('--verify-only'), candidate);
    const receipt = { status: 'verified', detail: null, candidate };
    if (settings.verifier === 'rejected') receipt.status = 'rejected';
    if (settings.verifier === 'wrong-path') receipt.candidate = arg('--verify-only');
    if (settings.verifier === 'different-source') fs.writeFileSync(candidate, fs.readFileSync(candidate, 'utf8').replace('theorem', 'example'));
    fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify(receipt));
    break;
  }
  process.stdin.destroy();
}
main().catch(error => { console.error(error.message); process.exitCode = 1; process.stdin.destroy(); });
