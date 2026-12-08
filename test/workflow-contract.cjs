const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { workflows, isWorkflow } = require('../dist/src/workflows');
const { groupTurns, normalizeEvent, streamPreview } = require('../dist/src/trace');
const { buildInvocation } = require('../dist/src/invocation');

const root = process.argv[2];
if (!root) throw new Error('Pass the path to a harness checkout.');
const contract = JSON.parse(fs.readFileSync(path.join(root, 'harness/contracts/v1/workflows.json'), 'utf8'));
assert.equal(contract.version, 1);
assert.deepEqual(workflows.map(([id]) => id).sort(), Object.keys(contract.workflows).sort());

const patchTrace = JSON.parse(fs.readFileSync(path.join(root, 'harness/contracts/v1/patch-trace.json'), 'utf8'));
assert.equal(patchTrace.version, 1);
for (const event of ['tool_start', 'tool']) {
  const row = normalizeEvent(1, { event, name: 'apply_patch', arguments: JSON.stringify(patchTrace.arguments) });
  assert.deepEqual({ ...row.data.summary }, patchTrace.summary);
}

const toolTurns = path.join(root, 'harness/contracts/v1/tool-turns.jsonl');
// The stable controller pin predates explicit turn numbers on tool rows.
if (fs.existsSync(toolTurns)) {
  const rows = fs.readFileSync(toolTurns, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
  const turns = groupTurns(rows.map((row, index) => normalizeEvent(index + 1, row)));
  assert.deepEqual(turns.map(turn => [turn.n, turn.calls.map(call => [call.name, call.start?.seq, call.end?.seq])]),
    [[1, [['read_file', 1, 2]]], [2, [['submit', 3, 4]]]]);
}

const binary = process.argv[3];
const exit = binary ? JSON.parse(fs.readFileSync(path.join(root, 'harness/contracts/v1/cli-exit.json'), 'utf8')) : undefined;
if (exit) {
  assert.equal(exit.version, 1);
  assert.deepEqual(exit.runExitCodes, { completed: 0, failed: 1, unfinished: 2 });
}
// This template intentionally does not exist. Reaching it proves the CLI accepted all arguments.
const run = path.join(os.tmpdir(), randomUUID(), 'contract workspace');
const settings = { harnessPath: root, packagesPath: '', image: 'contract', baseUrl: 'http://127.0.0.1',
  model: 'test', noBearerAuth: true, logprobs: false, maxTurns: 1, maxOutputTokens: 256,
  agents: 1, memoryMiB: 256, cpus: 1, effort: 'low' };
for (const name of Object.keys(contract.workflows)) {
  assert.equal(isWorkflow(name), true);
  const target = name === 'disprove' ? 'example_job' : undefined;
  const { args } = buildInvocation(settings, run, name, 'Check the example', target);
  const workflowIndex = args.indexOf('--workflow');
  assert.notEqual(workflowIndex, -1);
  assert.equal(args[workflowIndex + 1], name);
  if (target) assert.deepEqual(args.slice(-2), ['--refute', target]);
  else assert.ok(!args.includes('--refute'));
  if (binary) {
    const result = spawnSync(binary, args, { encoding: 'utf8', timeout: 10000 });
    if (result.error) throw result.error;
    assert.equal(result.status, exit.runExitCodes.failed, name);
    assert.equal(result.stdout, '', name);
    assert.ok(result.stderr.includes('open template ' + path.join(run, 'template')), name + ': ' + result.stderr);
  }
}
assert.equal(isWorkflow('retired-workflow'), false);


// This capture is produced by the Rust provider retry test.
const capture = path.join(root, 'harness/contracts/v1/retried-stream.jsonl');
streamPreview(capture).then(preview => {
  assert.deepEqual(preview, { kind: 'output text', text: 'Use λ.', bytes: fs.statSync(capture).size });
}).catch(error => { console.error(error); process.exitCode = 1; });
