const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { workflows, isWorkflow } = require('../dist/src/workflows');
const { buildInvocation } = require('../dist/src/invocation');

const root = process.argv[2];
if (!root) throw new Error('Pass the path to a harness checkout.');
const contract = JSON.parse(fs.readFileSync(path.join(root, 'harness/contracts/v1/workflows.json'), 'utf8'));
assert.equal(contract.version, 1);
assert.deepEqual(workflows.map(([id]) => id).sort(), Object.keys(contract.workflows).sort());

const run = path.join(root, 'contract-workspace');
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
}
assert.equal(isWorkflow('retired-workflow'), false);
