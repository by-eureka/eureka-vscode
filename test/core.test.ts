import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { once } from 'node:events';
import { buildInvocation, controllerEnv, endpoint, keyId, RunSettings } from '../src/invocation';
import { launchController } from '../src/controller';
import { containedFile, relativeLeanPath } from '../src/paths';
import { leanFiles, ProjectSpec, snapshotProject, projectSpec } from '../src/project';
import { groupTurns, reasoningText, streamPreview, toolSummary, TRACE_LIMITS, TraceReader } from '../src/trace';

async function temp(t: { after: (f: () => Promise<void>) => void }) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'eureka-vscode-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true })); return root;
}
const event = (event: string, fields = {}) => ({ ts_ms: 100, attempt: 'a', event, ...fields });

test('tailing retries split UTF-8 records exactly once and survives truncation/replacement', async t => {
  const root = await temp(t), file = path.join(root, 'trace.jsonl'), reader = new TraceReader(file);
  const line = Buffer.from(JSON.stringify(event('model', { text: '∀ ε > 0', turn: 1, usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 5, reasoning_tokens: 2 } })) + '\n');
  const split = line.indexOf(Buffer.from('∀')) + 1;
  await fs.writeFile(file, line.subarray(0, split)); await reader.read(); assert.equal(reader.events.length, 0);
  await fs.appendFile(file, line.subarray(split)); await reader.read(); await reader.read();
  assert.equal(reader.events.length, 1); assert.equal(reader.events[0].data.text, '∀ ε > 0'); assert.equal(reader.usage.input_tokens, 10);
  await fs.appendFile(file, JSON.stringify(event('run_end', { attempt: 'harness', usage: { input_tokens: 10 } })) + '\nnull\n[]\ninvalid\n'); await reader.read();
  assert.equal(reader.usage.input_tokens, 10); assert.equal(reader.malformed, 3);
  await fs.writeFile(file, JSON.stringify(event('attempt_start', { label: 'fresh' })) + '\n'); await reader.read();
  assert.equal(reader.events.length, 1); assert.equal(reader.agents.get('a')?.label, 'fresh'); assert.equal(reader.usage.input_tokens, 0);
  await fs.rename(file, file + '.old'); await fs.writeFile(file, JSON.stringify(event('attempt_end', { status: 'reported' })) + '\n'); await reader.read();
  assert.equal(reader.agents.get('a')?.status, 'reported'); assert.equal((await reader.rawEvent(1)).status, 'reported');
});

test('turns pair calls by agent and call id, fold wait polls, and do not label helper finishes as verified', () => {
  const reader = new TraceReader('unused');
  for (const e of [event('attempt_start', { role: 'Lead' }), event('model_start', { turn: 1 }), event('tool_start', { call_id: 'same', name: 'shell', arguments: '{}' }),
    event('attempt_start', { attempt: 'b', role: 'Subagent' }), event('child_spawn', { child: 'b', label: 'lemma' }),
    event('tool_start', { attempt: 'b', call_id: 'same', name: 'lean_check', arguments: '{}' }), event('tool', { attempt: 'b', call_id: 'same', name: 'lean_check', output: '[{"success":true}]', arguments: '{}' }),
    event('tool', { call_id: 'same', name: 'shell', output: '--- exit status: 0 ---', arguments: '{}' }),
    event('tool_start', { call_id: 'wait', name: 'wait_subagents' }), event('tool', { call_id: 'wait', name: 'wait_subagents', ms: 12 }), event('attempt_end', { attempt: 'b', status: 'finished' }),
    event('compaction_model', { usage: { input_tokens: 3, output_tokens: 2 } })]) reader.consume(e);
  const turns = groupTurns(reader.events), lead = turns.find(t => t.attempt === 'a' && t.n === 1)!;
  assert.equal(lead.calls[0].end?.data.name, 'shell'); assert.equal(lead.waits, 1); assert.equal(lead.waitMs, 12);
  assert.equal(reader.agents.get('b')?.parent, 'a'); assert.equal(reader.agents.get('b')?.status, 'finished'); assert.equal(reader.usage.input_tokens, 3);
  assert.equal(turns.find(t => t.attempt === 'b')?.calls[0].end?.data.summary.succeeded, 1);
});

test('a bounded trace keeps tool calls in their recorded turns after the model row drops out', async t => {
  const root = await temp(t), file = path.join(root, 'trace.jsonl');
  const originalLimit = TRACE_LIMITS.maxEvents;
  TRACE_LIMITS.maxEvents = 3;
  t.after(() => { TRACE_LIMITS.maxEvents = originalLimit; });
  const rows = [event('model', { turn: 7 }),
    event('tool_start', { turn: 7, name: 'read_file', call_id: 'read' }),
    event('tool', { turn: 7, name: 'read_file', call_id: 'read' }),
    event('tool', { turn: 8, name: 'submit', call_id: 'finish' })];
  await fs.writeFile(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  const reader = new TraceReader(file);
  await reader.read();
  assert.equal(reader.droppedEvents, 1);
  const turns = groupTurns(reader.visibleEvents);
  assert.deepEqual(turns.map(turn => ({ turn: turn.n, calls: turn.calls.map(call => [call.name, call.start?.seq, call.end?.seq]) })), [
    { turn: 7, calls: [['read_file', 2, 3]] },
    { turn: 8, calls: [['submit', undefined, 4]] },
  ]);
});

test('reasoning extraction handles raw text and provider summaries without exposing encrypted state', () => {
  assert.equal(reasoningText({ items: [{ type: 'reasoning', content: [{ type: 'reasoning_text', text: 'visible' }], summary: [{ text: 'summary' }], encrypted_content: 'opaque' }, { type: 'message', content: [{ text: 'answer' }] }] }), 'visible\nsummary');
  assert.equal(reasoningText({ items: [{ type: 'reasoning', encrypted_content: 'secret' }] }), '');
});

const settings: RunSettings = { harnessPath: '/harness path', packagesPath: '/packages', image: 'eureka-lean:stable', baseUrl: 'https://api.example/v1', model: 'model', noBearerAuth: false, logprobs: true, maxTurns: 20, maxOutputTokens: 100, agents: 1, memoryMiB: 512, cpus: 1, effort: 'high' };
test('unlimited turns use an explicit harness capability and retain the per-response reasoning allowance', () => {
  const args = buildInvocation({ ...settings, maxTurns: 0, maxOutputTokens: 300000, effort: 'max' }, '/run', 'autoprove', 'Prove').args;
  assert.ok(args.includes('--unlimited-turns')); assert.ok(!args.includes('--max-turns'));
  assert.equal(args[args.indexOf('--max-output-tokens') + 1], '300000');
  assert.equal(args[args.indexOf('--effort') + 1], 'max'); assert.ok(args.includes('--dont-give-up'));
  const bounded = buildInvocation(settings, '/run', 'autoprove', 'Prove').args;
  assert.equal(bounded[bounded.indexOf('--max-turns') + 1], '20'); assert.ok(!bounded.includes('--unlimited-turns'));
  for (const maxTurns of [-1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) assert.throws(() => buildInvocation({ ...settings, maxTurns }, '/run', 'autoprove', 'Prove'), /maxTurns/);
});
test('credentials are endpoint-scoped and controller-only; invocation preserves literal shell characters', () => {
  const prompt = 'prove `x`; $(touch /tmp/must-not-exist)', invocation = buildInvocation(settings, '/run path', 'prove', prompt);
  assert.ok(invocation.args.includes(prompt)); assert.ok(invocation.args.includes('--logprobs=true'));
  assert.equal(invocation.args[invocation.args.indexOf('--network') + 1], 'none');
  const env = controllerEnv('selected', { OPENAI_API_KEY: 'other', ANTHROPIC_API_KEY: 'another', DEEPSEEK_API_KEY: 'old', PATH: '/bin', HOME: '/home/test' });
  assert.equal(env.DEEPSEEK_API_KEY, 'selected'); assert.equal(env.OPENAI_API_KEY, undefined); assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.ok(!invocation.args.includes('selected'));
  assert.equal(keyId('https://api.example/v1/'), keyId('https://api.example/v1'));
  assert.notEqual(keyId('https://api.example/v1'), keyId('https://elsewhere.example/v1'));
  for (const url of ['https://key@api.example', 'https://api.example?key=secret', 'file:///tmp', 'https://api.example/v1/responses']) assert.throws(() => endpoint(url));
});

test('controller arguments preserve resource limits, proof targets and package choices', () => {
  const args = buildInvocation({ ...settings, packagesPath: '', noBearerAuth: true, cpus: 0.5,
    agents: 8, maxOutputTokens: 4294967295 }, '/run', 'disprove', 'Disprove the selected theorem', 'Demo.claim').args;
  for (const [flag, expected] of [
    ['--packages', path.join(settings.harnessPath, 'lean-packages-stable')], ['--cpus', '0.5'],
    ['--agents', '8'], ['--max-output-tokens', '4294967295'], ['--refute', 'Demo.claim'],
  ]) {
    assert.notEqual(args.indexOf(flag), -1, flag);
    assert.equal(args[args.indexOf(flag) + 1], expected, flag);
  }
  assert.ok(args.includes('--no-bearer-auth'));
  assert.throws(() => buildInvocation(settings, '/run', 'prove', '', 'Demo.claim'), /disprove/);
});

test('invalid controller inputs identify the setting before a run starts', () => {
  for (const unset of [{ harnessPath: '' }, { model: '  ' }, { image: '  ' }]) {
    assert.throws(() => buildInvocation({ ...settings, ...unset }, '/run', 'prove', ''), /harness path, model and runtime image/);
  }
  for (const [key, value] of [
    ['maxOutputTokens', 4294967296], ['maxOutputTokens', 0], ['agents', 1.5],
    ['memoryMiB', Infinity], ['cpus', NaN], ['cpus', -1], ['effort', 'unknown'],
  ] as const) {
    assert.throws(() => buildInvocation({ ...settings, [key]: value }, '/run', 'prove', ''), new RegExp(key));
  }
});

test('controller locates Lean and routes loopback requests with an explicit or absent home', () => {
  const env = controllerEnv(undefined, { ELAN_HOME: '/toolchains', PATH: '/bin', NO_PROXY: 'upper', no_proxy: 'lower' });
  assert.equal(env.PATH, ['/toolchains/bin', '/bin'].join(path.delimiter));
  assert.equal(env.NO_PROXY, 'upper,lower,localhost,127.0.0.1,::1,[::1]');
  assert.equal(env.no_proxy, env.NO_PROXY);
  assert.equal(env.DEEPSEEK_API_KEY, undefined);
  const minimal = controllerEnv(undefined, {});
  assert.equal(minimal.PATH, '');
  assert.equal(minimal.NO_PROXY, 'localhost,127.0.0.1,::1,[::1]');
});

const spec: ProjectSpec = { prepared: false, files: ['Demo/Basic.lean', 'Demo/Main.lean'], verification: {
  challenge_module: 'EurekaVSCode.Challenge', solution_module: 'EurekaVSCode.Solution', theorem_names: ['Demo.main'], permitted_axioms: ['propext', 'Quot.sound', 'Classical.choice'],
} };
async function project(root: string, toolchain = 'leanprover/lean4:v4.35.0') {
  await fs.mkdir(path.join(root, 'Demo'), { recursive: true });
  for (const [name, content] of Object.entries({ 'lean-toolchain': toolchain, 'lake-manifest.json': '{"packages":[]}', 'lakefile.toml': 'name = "demo"\n[[lean_lib]]\nname = "Demo"\n', 'Demo/Basic.lean': 'def base := 1', 'Demo/Main.lean': 'import Demo.Basic\ntheorem Demo.main : base = 1 := by sorry\n' })) await fs.writeFile(path.join(root, name), content);
}
test('project snapshot preserves toolchain and build pins, freezes challenge, and narrows only edit scope', async t => {
  const root = await temp(t), source = path.join(root, 'source'), dest = path.join(root, 'snapshot'); await project(source);
  await fs.mkdir(path.join(source, '.secrets')); await fs.writeFile(path.join(source, '.secrets', 'key'), 'private');
  await fs.writeFile(path.join(source, 'credentials.json'), 'private'); await fs.writeFile(path.join(source, '.env'), 'private');
  await fs.writeFile(path.join(source, 'config.json'), '{"unrelated_project_setting":true}');
  assert.equal(await projectSpec(source), undefined);
  await snapshotProject(source, dest, spec, ['Demo/Main.lean']);
  assert.equal(await fs.readFile(path.join(dest, 'lean-toolchain'), 'utf8'), 'leanprover/lean4:v4.35.0');
  assert.equal(await fs.readFile(path.join(dest, 'lake-manifest.json'), 'utf8'), '{"packages":[]}');
  assert.equal(await fs.readFile(path.join(dest, 'proof-files.json'), 'utf8'), '[\n  "Demo/Main.lean"\n]\n');
  assert.match(await fs.readFile(path.join(dest, 'EurekaVSCode/Challenge.lean'), 'utf8'), /import «Demo».«Basic»/);
  assert.ok(!(await fs.readdir(dest)).includes('credentials.json')); assert.ok(!(await fs.readdir(dest)).includes('.secrets'));
  assert.equal((await projectSpec(dest))?.verification.theorem_names[0], 'Demo.main');
  assert.ok(!(await fs.readdir(source)).includes('EurekaVSCode'));
  await assert.rejects(snapshotProject(source, path.join(root, 'bad-scope'), spec, ['Elsewhere.lean']), /scope/);
});
test('a Lake DSL snapshot imports all proof files and leaves the original build settings intact', async t => {
  const root = await temp(t), source = path.join(root, 'project'), dest = path.join(root, 'snapshot');
  await project(source);
  await fs.unlink(path.join(source, 'lakefile.toml'));
  const lake = path.join(source, 'lakefile.lean');
  const original = 'import Lake\nopen Lake DSL\npackage demo\nlean_lib Demo\n';
  await fs.writeFile(lake, original);
  await snapshotProject(source, dest, spec, ['Demo/Main.lean']);
  assert.equal(await fs.readFile(path.join(dest, 'lakefile.lean'), 'utf8'), original + '\nlean_lib EurekaVSCode\n');
  assert.equal(await fs.readFile(lake, 'utf8'), original);
  const prepared = await projectSpec(dest);
  assert.ok(prepared?.prepared);
  assert.deepEqual(prepared.files, ['Demo/Main.lean']);
  assert.deepEqual(prepared.verification, spec.verification);

  await fs.writeFile(lake, original + '  srcDir := "src"\n');
  await assert.rejects(snapshotProject(source, path.join(root, 'custom'), spec, spec.files), /custom srcDir/);
  await fs.unlink(lake);
  await assert.rejects(snapshotProject(source, path.join(root, 'no-lake'), spec, spec.files), /Missing lakefile/);
});

test('a definitions-only scope loads from the selected project and requires distinct verifier modules', async t => {
  const root = await temp(t), source = path.join(root, 'source');
  await project(source);
  const config = path.join(source, 'config.json');
  const definitions = { ...spec.verification, theorem_names: [], definition_names: ['base'] };
  await fs.writeFile(config, JSON.stringify(definitions));
  assert.deepEqual(await projectSpec(source, root), {
    files: ['Proofs/Solution.lean'], prepared: true, verification: definitions,
  });
  await assert.rejects(projectSpec(source, path.join(root, 'other-project')), /outside the workspace/);
  for (const invalid of [
    { ...definitions, definition_names: [] },
    { ...definitions, solution_module: definitions.challenge_module },
  ]) {
    await fs.writeFile(config, JSON.stringify(invalid));
    await assert.rejects(projectSpec(source), /Invalid verification configuration/);
  }
});

test('source discovery skips generated files and detects a conflict with the automatic verifier library', async t => {
  const root = await temp(t), source = path.join(root, 'source');
  await project(source);
  for (const dir of ['.lake', 'runs', 'lean-packages-dev', 'lean-packages-stable']) {
    await fs.mkdir(path.join(source, dir));
    await fs.writeFile(path.join(source, dir, 'Stale.lean'), 'example : True := trivial\n');
  }
  assert.deepEqual(await leanFiles(source), ['Demo/Basic.lean', 'Demo/Main.lean']);
  const reserved = path.join(source, 'EurekaVSCode');
  await fs.mkdir(reserved);
  await fs.writeFile(path.join(reserved, 'Challenge.lean'), 'def original := 1\n');
  await assert.rejects(snapshotProject(source, path.join(root, 'automatic'), spec, spec.files), /reserved/);
  assert.equal(await fs.readFile(path.join(reserved, 'Challenge.lean'), 'utf8'), 'def original := 1\n');
});

test('prepared snapshots require both verifier modules and keep generated edits in the selected scope', async t => {
  const root = await temp(t), source = path.join(root, 'source');
  await project(source);
  const prepared = { ...spec, prepared: true, verification: {
    ...spec.verification, challenge_module: 'Demo.Basic', solution_module: 'Demo.Main',
  } };
  const snapshot = (name: string, files: string[], generated?: Record<string, string>) =>
    snapshotProject(source, path.join(root, name), prepared, files, generated);
  await assert.rejects(snapshot('challenge', ['Demo/Basic.lean']), /trusted challenge/);
  await assert.rejects(snapshot('generated', ['Demo/Main.lean'], { 'Draft.lean': 'def draft := 1' }),
    /outside the editable scope/);
  await snapshot('complete', ['Demo/Main.lean']);
  assert.deepEqual((await projectSpec(path.join(root, 'complete')))?.verification, prepared.verification);
  await fs.unlink(path.join(source, 'Demo/Basic.lean'));
  await assert.rejects(snapshot('missing-module', ['Demo/Main.lean']), /Missing module Demo\.Basic/);
});

test('the snapshot source allowance includes all copied files and accepts exactly 64 MiB', async t => {
  const root = await temp(t), source = path.join(root, 'source'), dest = path.join(root, 'snapshot');
  await project(source);
  const inputs = ['lean-toolchain', 'lake-manifest.json', 'lakefile.toml', ...spec.files];
  let inputBytes = 0;
  for (const file of inputs) inputBytes += (await fs.stat(path.join(source, file))).size;
  const chunk = 4 * 1024 * 1024;
  const first = path.join(source, 'Part0.lean');
  await fs.writeFile(first, Buffer.alloc(chunk, ' '));
  for (let i = 1; i < 15; i++) await fs.link(first, path.join(source, `Part${i}.lean`));
  const last = path.join(source, 'Last.lean');
  await fs.writeFile(last, Buffer.alloc(chunk - inputBytes, ' '));
  await snapshotProject(source, dest, spec, spec.files);
  assert.deepEqual((await projectSpec(dest))?.files, spec.files);
  await fs.rm(dest, { recursive: true });
  await fs.appendFile(last, ' ');
  await assert.rejects(snapshotProject(source, dest, spec, spec.files), /snapshot exceeds source limits/);
  await assert.rejects(fs.access(path.join(dest, 'config.json')), { code: 'ENOENT' });
});

test('old toolchains and symlink sources/artifacts fail closed', async t => {
  const root = await temp(t), source = path.join(root, 'source'); await project(source, 'leanprover/lean4:v4.34.0');
  await assert.rejects(snapshotProject(source, path.join(root, 'old'), spec, spec.files), /4.35/);
  await fs.writeFile(path.join(source, 'lean-toolchain'), 'leanprover/lean4:v4.35.0');
  const external = path.join(root, 'external.lean'); await fs.writeFile(external, 'outside'); await fs.symlink(external, path.join(source, 'Link.lean'));
  await assert.rejects(snapshotProject(source, path.join(root, 'symlink'), spec, spec.files), /Symlink/);
  await assert.rejects(containedFile(source, path.join(source, 'Link.lean')), /outside/);
  for (const file of ['../Secret.lean', '/Secret.lean', 'a/../B.lean', 'a\\B.lean', 'lakefile.lean']) assert.throws(() => relativeLeanPath(file));
});

test('controller runs argv literally and SIGTERM lets it save its candidate and cleanup marker', { timeout: 10000 }, async t => {
  const root = await temp(t), fake = path.join(root, 'fake-harness');
  await fs.writeFile(fake, `#!${process.execPath}\nconst fs = require('node:fs'); const path = require('node:path');\nfs.writeFileSync(path.join(process.cwd(), 'argv.json'), JSON.stringify(process.argv.slice(2)));\nconsole.log('ready');\nprocess.on('SIGTERM', () => { fs.writeFileSync(path.join(process.cwd(), 'candidate.lean'), 'saved'); fs.writeFileSync(path.join(process.cwd(), 'cleaned'), 'yes'); process.exit(0); });\nfs.writeFileSync(path.join(process.cwd(), 'ready'), 'yes');\nsetInterval(() => {}, 100);\n`, { mode: 0o700 });
  const prompt = 'literal $(echo dangerous) `command` ; value';
  const invocation = buildInvocation(settings, root, 'draft', prompt); invocation.executable = fake; invocation.cwd = root;
  const child = launchController(invocation, root, 'never-in-argv');
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  await once(child, 'spawn');
  for (let n = 0; n < 100; n++) { if (await fs.access(path.join(root, 'ready')).then(() => true, () => false)) break; await new Promise(r => setTimeout(r, 10)); }
  const args = JSON.parse(await fs.readFile(path.join(root, 'argv.json'), 'utf8'));
  assert.ok(args.includes(prompt)); assert.ok(!args.includes('never-in-argv'));
  const closed = once(child, 'close'); child.kill('SIGTERM'); const [code] = await closed; assert.equal(code, 0);
  assert.equal(await fs.readFile(path.join(root, 'candidate.lean'), 'utf8'), 'saved'); assert.equal(await fs.readFile(path.join(root, 'cleaned'), 'utf8'), 'yes');
  assert.match(await fs.readFile(path.join(root, 'run.log'), 'utf8'), /ready/);
});

 test('live streaming uses provider SSE captures and tolerates a partial final line', async t => {
  const root = await temp(t), file = path.join(root, 'stream.jsonl');
  await fs.writeFile(file, JSON.stringify({data: JSON.stringify({type: 'response.reasoning_text.delta', delta: 'visible thought'})}) + '\n' + '{"data":');
  const preview = await streamPreview(file);
  assert.equal(preview.text, 'visible thought'); assert.equal(preview.kind, 'provider-visible reasoning');
 });

test('retrying a provider request resumes the same turn and separates its live text', async t => {
  const root = await temp(t), capture = path.join(root, 'stream-0001.jsonl');
  const reader = new TraceReader('unused');
  const agent = () => reader.agents.get('a')!;
  const delta = (n: number, text: string) => JSON.stringify({ try: n, data: { type: 'response.output_text.delta', delta: text } }) + '\n';
  reader.consume(event('model_start', { turn: 1, request: 'request-0001.json' }));
  await fs.writeFile(capture, delta(1, 'Old answer'));
  assert.equal((await streamPreview(capture)).text, 'Old answer');
  reader.consume(event('request_retry', { try: 1 }));
  assert.equal(agent().phase, 'retrying model request');
  reader.consume(event('request_start', { try: 2 }));
  assert.equal(agent().phase, 'waiting for model');
  assert.equal(agent().turns, 1);
  assert.equal((await streamPreview(capture, agent().requestTry)).text, '');
  await fs.appendFile(capture, JSON.stringify({ try: 2, event: 'request' }) + '\n');
  assert.equal((await streamPreview(capture)).text, '');
  await fs.appendFile(capture, delta(2, 'New answer'));
  assert.equal((await streamPreview(capture, agent().requestTry)).text, 'New answer');
  reader.consume(event('compaction_start'));
  reader.consume(event('request_retry', { try: 1 }));
  reader.consume(event('request_start', { try: 2 }));
  assert.equal(agent().phase, 'compacting context');
  reader.consume(event('model_start', { turn: 1, request: 'request-0002.json' }));
  assert.equal(agent().requestTry, 1);
});

test('a long Lean batch retains verdict counts, shortened diagnostics and the full disk record', async t => {
  const root = await temp(t), file = path.join(root, 'trace.jsonl');
  const rows = [
    { command: '#check Nat', messages: [], success: true },
    { command: '#check missing', preview: 'unknown declaration', success: false, truncated: true },
    { command: '#check old', raw: 'older provider output' },
    ...Array.from({ length: 29 }, () => ({ command: '#check Nat -- ' + 'λ'.repeat(500), messages: [], success: true })),
  ];
  const raw = event('tool', { name: 'lean_check', call_id: 'probe', arguments: JSON.stringify({ commands: rows.map(x => x.command) }), output: JSON.stringify(rows) });
  await fs.writeFile(file, JSON.stringify(raw) + '\n');
  const reader = new TraceReader(file); await reader.read();
  const summary = reader.events[0].data.summary;
  assert.deepEqual([summary.total, summary.succeeded, summary.failed, summary.unreported], [32, 30, 1, 1]);
  assert.equal(summary.commands[1].preview, 'unknown declaration'); assert.equal(summary.commands[1].truncated, true);
  assert.equal(summary.commands[2].success, null); assert.equal(summary.commands[2].preview, 'older provider output');
  assert.deepEqual(JSON.parse((await reader.rawEvent(1)).output), rows);
});

test('Lean sync, file edit and shell summaries preserve source diagnostics and byte counts', () => {
  assert.deepEqual(toolSummary('lean_sync', '{"path":"Main.lean"}', JSON.stringify({
    diagnostics: { counts: { error: 1, warning: 2, total: 3 } },
    readiness: { blocking_diagnostics: [{ severity: 'error', message: 'unknown name', range: { start: { line: 4 } } }] },
  })), { errors: 1, warnings: 2, total: 3, path: 'Main.lean', diagnostics: [{ severity: 'error', message: 'unknown name', line: 4 }] });
  assert.deepEqual(toolSummary('write_file', JSON.stringify({ path: 'A.lean', content: 'λ\nsorry' }), ''), { path: 'A.lean', bytes: 8, sorries: 1, lines: 2 });
  assert.deepEqual(toolSummary('apply_patch', JSON.stringify({ patch: '*** Update File: A.lean\n@@\n-sorry\n+rfl\n*** Update File: B.lean\n@@\n+exact h' }), ''),
    { paths: ['A.lean', 'B.lean'], added: 2, removed: 1 });
  const paths = Array.from({ length: 23 }, (_, i) => `Proofs/Shared lemma ${i}.lean`);
  const sections = paths.map(path => `*** Update File: ${path}\r\n@@\r\n-old\r\n+new`);
  const patch = ['*** Update File: ', '@@', ' *** Update File: context', ...sections].join('\r\n');
  assert.deepEqual(toolSummary('apply_patch', JSON.stringify({ patch }), ''),
    { paths: paths.slice(0, 20), added: 23, removed: 23 });
  assert.deepEqual(toolSummary('shell', '{"command":"lake build"}', '--- exit status: 2 ---'), { exit: '2', command: 'lake build' });
});

test('a complete event after an oversized record still has its own offset, turn and output', async t => {
  const root = await temp(t), file = path.join(root, 'trace.jsonl');
  const raw = event('tool', { name: 'lean_check', call_id: 'after-limit', turn: 1, output: '[{"command":"#check Nat","success":true,"messages":[]}]' });
  await fs.writeFile(file, Buffer.alloc(TRACE_LIMITS.maxLineBytes, 97));
  await fs.appendFile(file, 'end\n' + JSON.stringify(raw) + '\n');
  const reader = new TraceReader(file); await reader.read(); await reader.read();
  assert.equal(reader.malformed, 1); assert.equal(reader.events.length, 1);
  assert.equal(reader.events[0].offset, TRACE_LIMITS.maxLineBytes + 4);
  assert.deepEqual(await reader.rawEvent(1), raw);
  const [turn] = groupTurns(reader.events);
  assert.equal(turn.calls[0].end?.data.call_id, 'after-limit');
  assert.equal(turn.calls[0].start, undefined);
});

test('stream previews retain the first complete delta at the 64 KiB boundary', async t => {
  const root = await temp(t), file = path.join(root, 'stream-0001.jsonl');
  const delta = (text: string) => JSON.stringify({ try: 1, data: JSON.stringify({ type: 'response.output_text.delta', delta: text }) }) + '\n';
  const first = delta('∀'), second = delta('β');
  const padding = (n: number) => JSON.stringify({ data: { type: 'response.completed', padding: 'x'.repeat(n) } }) + '\n';
  const tail = first + second + padding(65536 - Buffer.byteLength(first + second + padding(0)));
  const prefix = delta('outside the window');
  await fs.writeFile(file, prefix + tail);
  assert.deepEqual(await streamPreview(file), { kind: 'output text', text: '∀β', bytes: Buffer.byteLength(prefix + tail) });

  // Move the left edge one byte into the first retained record.
  await fs.appendFile(file, ' ');
  assert.equal((await streamPreview(file)).text, 'β');

  const unfinished = JSON.stringify({ data: { type: 'response.output_text.delta', delta: 'x'.repeat(70000) } }).slice(0, -2);
  await fs.writeFile(file, unfinished);
  assert.deepEqual(await streamPreview(file), { kind: 'output text', text: '', bytes: Buffer.byteLength(unfinished) });
  await fs.appendFile(file, '}}\n' + second);
  assert.equal((await streamPreview(file)).text, 'β');
});

test('history can reopen each record when a page fits exactly one event', async t => {
  const root = await temp(t), file = path.join(root, 'trace.jsonl');
  const rows = ['α', 'β', 'γ', 'δ'].map(text => JSON.stringify(event('model', { turn: 1, text })) + '\n');
  const lineBytes = Buffer.byteLength(rows[0]);
  const original = { ...TRACE_LIMITS };
  t.after(() => { Object.assign(TRACE_LIMITS, original); });
  TRACE_LIMITS.maxLineBytes = lineBytes;
  TRACE_LIMITS.maxEvents = 1;
  await fs.writeFile(file, rows.join(''));
  const reader = new TraceReader(file);
  while (reader.offset < Buffer.byteLength(rows.join(''))) {
    const before = reader.offset;
    await reader.read();
    assert.ok(reader.offset > before, 'each complete row advances the live cursor');
  }
  assert.equal(reader.events[0].data.text, 'δ');
  for (let index = rows.length - 2; index >= 0; index--) {
    assert.ok(reader.hasEarlier);
    await reader.previousPage();
    assert.equal(reader.visibleEvents.length, 1);
    const [entry] = reader.visibleEvents;
    assert.equal(entry.offset, index * lineBytes);
    assert.equal(entry.length, lineBytes);
    assert.deepEqual(await reader.rawEvent(entry.seq), JSON.parse(rows[index]));
  }
  assert.equal(reader.hasEarlier, false);
  reader.clearHistory();
  assert.equal(reader.visibleEvents[0].data.text, 'δ');
});
