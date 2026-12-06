// Exercise the extension's note manifest and generated Lean modules with a real controller.
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const http = require('node:http');
const { createRequire } = require('node:module');
const path = require('node:path');

const extension = createRequire(path.resolve(process.env.EUREKA_TEST_EXTENSION || path.join(__dirname, '..'), 'package.json'));
const { snapshotProject } = extension('./dist/src/project');
const { collectNotes, notesPrompt, writeNotesInput } = extension('./dist/src/notes');
const { buildInvocation } = extension('./dist/src/invocation');
const { launchController, stopController } = extension('./dist/src/controller');
const { prepareDockerRuntime, ensureDockerRunStopped } = extension('./dist/src/docker');
const { TraceReader } = extension('./dist/src/trace');

const manifestPath = 'EurekaNotesInput/manifest.json';
const report = 'Translated both source notes. Lean checked note_0 and note_1. Both translations require human review.';
const notes = [
  { name: 'first.md', text: '\ufeff# Chapter α\r\n' + 'αβγ '.repeat(12000) + '\r\nFor every natural n, n + 0 = n.', proof: 'theorem note_0 (n : Nat) : n + 0 = n := by omega\n' },
  { name: 'second.tex', text: '% Chapter β\nFor every natural n, 0 + n = n.', proof: 'theorem note_1 (n : Nat) : 0 + n = n := by omega\n' },
];

function call(id, name, args) {
  return { type: 'response.output_item.done', item: { type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) } };
}

function scriptedModel(sources) {
  let requests = 0, failure, firstPage;
  const server = http.createServer(async (req, res) => {
    try {
      req.setEncoding('utf8');
      let body = '';
      for await (const chunk of req) body += chunk;
      const outputs = new Map(JSON.parse(body).input.filter(i => i.type === 'function_call_output').map(i => [i.call_id, i.output]));
      const eof = '[end of file]\n';
      let calls;
      switch (++requests) {
        case 1:
          calls = [call('manifest', 'read_file', { path: manifestPath, start_byte: 0 })];
          break;
        case 2: {
          const page = outputs.get('manifest');
          assert.ok(page?.startsWith(eof), 'the sandbox returned the complete manifest');
          const manifest = JSON.parse(page.slice(eof.length));
          const expected = sources.map(({ name, input, output }, i) => ({
            name, input, output, hash: createHash('sha256').update(notes[i].text).digest('hex'),
          }));
          assert.deepEqual(manifest, expected);
          calls = manifest.map((s, i) => call('read-' + i, 'read_file', { path: s.input, start_byte: 0 }));
          break;
        }
        case 3: {
          const page = outputs.get('read-0') || '';
          const next = /^\[next start_byte=(\d+)\]\n/.exec(page);
          assert.ok(next, 'the long note returned a continuation byte offset');
          firstPage = page.slice(next[0].length);
          assert.equal(Number(next[1]), Buffer.byteLength(firstPage));
          assert.equal(outputs.get('read-1'), eof + notes[1].text);
          calls = [call('continue', 'read_file', { path: sources[0].input, start_byte: Number(next[1]) })];
          break;
        }
        case 4: {
          const last = outputs.get('continue');
          assert.ok(last?.startsWith(eof), 'the second page reached EOF');
          assert.equal(firstPage + last.slice(eof.length), notes[0].text);
          calls = sources.map((s, i) => call('write-' + i, 'write_file', { path: s.output, content: notes[i].proof }));
          break;
        }
        case 5:
          calls = sources.flatMap((s, i) => [
            call('update-' + i, 'lean_update', { path: s.output }),
            call('sync-' + i, 'lean_sync', { path: s.output }),
          ]);
          break;
        case 6:
          for (let i = 0; i < sources.length; i++) {
            const state = JSON.parse(outputs.get('sync-' + i));
            assert.equal(state.readiness.save_ready, true, sources[i].output);
            assert.equal(state.diagnostics.counts.error, 0, sources[i].output);
          }
          calls = [call('report', 'finish_report', { note: report })];
          break;
        default:
          throw new Error('Unexpected model turn ' + requests);
      }
      const events = [...calls, { type: 'response.completed', response: { usage: { input_tokens: 10, output_tokens: 10 } } }];
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join(''));
    } catch (error) {
      failure ??= error;
      res.writeHead(400).end('Test fixture rejected the request');
    }
  });
  return { server, get requests() { return requests; }, get failure() { return failure; } };
}

async function main() {
  const output = process.env.EUREKA_TEST_OUTPUT, image = process.env.EUREKA_TEST_IMAGE;
  assert.ok(output && image, 'Set EUREKA_TEST_OUTPUT to a fresh directory and set EUREKA_TEST_IMAGE.');
  const storage = process.env.EUREKA_TEST_DOCKER_STORAGE;
  const docker = storage ? { storage, runtime: await prepareDockerRuntime(image) } : undefined;
  const run = docker ? path.join(storage, 'runs', randomUUID()) : path.join(output, 'run');
  await fs.mkdir(path.join(run, 'store'), { recursive: true, mode: 0o700 });
  const root = path.join(output, 'project'), input = path.join(output, 'notes'), template = path.join(run, 'template');
  await fs.mkdir(root, { recursive: true });
  await fs.mkdir(input);
  for (const file of ['lean-toolchain', 'lakefile.toml', 'lake-manifest.json']) {
    await fs.copyFile(path.join(__dirname, 'fixtures/core', file), path.join(root, file));
  }
  for (const note of notes) await fs.writeFile(path.join(input, note.name), note.text);
  const plan = await collectNotes([input], 'Proofs/Notes');
  const files = plan.sources.map(s => s.output);
  const verification = { challenge_module: 'EurekaVSCode.Challenge', solution_module: 'EurekaVSCode.Solution',
    theorem_names: ['EurekaVSCode.notesAnchor'], permitted_axioms: [] };
  await snapshotProject(root, template, { files, prepared: false, verification }, files,
    Object.fromEntries(files.map(f => [f, '-- Pending translation\n'])));
  await writeNotesInput(template, plan);

  const model = scriptedModel(plan.sources);
  model.server.listen(0, '127.0.0.1');
  await once(model.server, 'listening');
  let child, timer;
  try {
    const settings = {
      harnessPath: docker ? '/opt/eureka' : process.env.EUREKA_TEST_HARNESS,
      packagesPath: docker ? '/opt/eureka/packages' : process.env.EUREKA_TEST_PACKAGES,
      image: docker?.runtime.image || image, baseUrl: 'http://127.0.0.1:' + model.server.address().port,
      model: 'scripted-notes-test', noBearerAuth: true, logprobs: false, maxTurns: 7, maxOutputTokens: 500,
      agents: 1, memoryMiB: 2048, cpus: 1, effort: 'low',
    };
    child = launchController(buildInvocation(settings, run, 'autoformalize', notesPrompt(plan)), run, undefined, docker);
    timer = setTimeout(() => stopController(child), 180000);
    const [code] = await once(child, 'close');
    if (model.failure) throw model.failure;
    assert.equal(code, 0, await fs.readFile(path.join(run, 'run.log'), 'utf8'));
    assert.equal(model.requests, 6);
    const reader = new TraceReader(path.join(run, 'trace.jsonl'));
    await reader.read();
    const agent = [...reader.agents.values()].find(a => a.status === 'reported');
    assert.ok(agent?.candidate);
    assert.equal(agent.note, report);
    for (const [i, file] of files.entries()) {
      assert.equal(await fs.readFile(path.join(agent.candidate, file), 'utf8'), notes[i].proof);
      assert.equal(await fs.readFile(path.join(input, notes[i].name), 'utf8'), notes[i].text);
    }
    assert.deepEqual((await fs.readdir(root)).sort(), ['lake-manifest.json', 'lakefile.toml', 'lean-toolchain']);
    if (docker) await ensureDockerRunStopped(run);
    await fs.writeFile(path.join(output, 'result.json'), JSON.stringify({
      passed: true, requests: model.requests, reported: true, independentlyVerified: false, workspaceUnchanged: true, files,
    }, null, 2));
    console.log('PASS: controller read both original notes through EOF, Lean checked both generated modules, and the workspace stayed unchanged.');
  } finally {
    clearTimeout(timer);
    if (child && child.exitCode === null && child.signalCode === null) stopController(child);
    await new Promise(resolve => model.server.close(resolve));
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
