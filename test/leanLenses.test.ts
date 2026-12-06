import * as assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { beforeEach, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { CancellationToken, TextDocument } from 'vscode';
import { commands, Position, Range } from './fixtures/lensHost';

const host = pathToFileURL(require.resolve('./fixtures/lensHost')).href;
const hooks = registerHooks({ resolve(specifier, context, next) {
  return specifier === 'vscode' ? { url: host, shortCircuit: true } : next(specifier, context);
} });
const { leanLemmaRanges } = require('../src/leanLenses') as typeof import('../src/leanLenses');
hooks.deregister();

const folding = 'vscode.executeFoldingRangeProvider';
const definition = 'vscode.executeDefinitionProvider';
const uri = 'file:///project/Proof.lean';
const single = 'lemma first : True := by trivial';
const multiple = 'lemma second : True := by';
const tactic = '  trivial';

function document(source: string, languageId = 'lean4') {
  const lines = source.split('\n');
  const state = { languageId, uri, version: 1, isClosed: false, lineCount: lines.length,
    getText: () => source, lineAt: (i: number) => ({ text: lines[i] }) };
  const ranges = (token = { isCancellationRequested: false }) =>
    leanLemmaRanges(state as unknown as TextDocument, token as CancellationToken);
  return { state, ranges };
}
function self(pos: Position) {
  const range = new Range(pos.line, pos.character - 1, pos.line, pos.character + 1);
  return { uri, range };
}
function providers(folds: () => unknown, definitions: (pos: Position) => unknown = pos => [self(pos)]) {
  commands.executeCommand.mock.mockImplementation((command, resource, pos) => {
    assert.equal(resource, uri);
    if (command === folding) return folds();
    assert.equal(command, definition);
    return definitions(pos!);
  });
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(accept => { resolve = accept; });
  return { promise, resolve };
}
beforeEach(() => commands.executeCommand.mock.resetCalls());

test('only Lean documents with a candidate within the size limit query the editor', async () => {
  for (const doc of [document(single, 'plaintext'), document(' '.repeat(2 * 1024 * 1024) + single), document('-- ' + single)]) {
    assert.deepEqual(await doc.ranges(), []);
  }
  assert.equal(commands.executeCommand.mock.callCount(), 0);
});

test('self-definitions, attribute folds and single-line fallbacks produce source-ordered full ranges', async () => {
  const doc = document(['@[simp]', multiple, tactic, single, single, single, single].join('\n'));
  providers(() => [{ start: 0, end: 2 }, { start: 0, end: 5 }, { start: 1, end: 4, kind: 'comment' }],
    pos => {
      const { range } = self(pos);
      switch (pos.line) {
        case 1: return [{ targetUri: uri, targetSelectionRange: range, targetRange: new Range(0, 0, 6, 3) }];
        case 3: return [{ targetUri: uri, targetRange: range }];
        case 4: return [{ uri: 'file:///elsewhere.lean', range }];
        case 5: return [{ uri, range: new Range(5, 0, 5, 5) }];
        default: return undefined;
      }
    });
  assert.deepEqual(await doc.ranges(), [new Range(1, 0, 2, tactic.length), new Range(3, 0, 3, single.length)]);
});

test('missing folds never offer a truncated tactic block or an unfinished declaration', async () => {
  providers(() => undefined);
  const continued = 'lemma continued : True := by first';
  const doc = document([multiple, '', '  -- preceding comment', tactic, continued, '  | trivial', 'lemma incomplete : True := by', single].join('\n'));
  assert.deepEqual(await doc.ranges(), [new Range(7, 0, 7, single.length)]);
});

test('out-of-bounds folds and unrelated enclosing declarations are ignored', async () => {
  const doc = document([multiple, tactic, 'lemma later : True', '  := by trivial'].join('\n'));
  providers(() => [{ start: 0, end: 99 }, { start: 0, end: 3, kind: 'comment' }]);
  assert.deepEqual(await doc.ranges(), []);
});

test('overlapping requests share the provider result and a fresh cache hit sends no requests', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const gate = deferred<unknown[]>();
  providers(() => gate.promise);
  const doc = document(single);
  const first = doc.ranges(), second = doc.ranges();
  assert.equal(commands.executeCommand.mock.callCount(), 1);
  gate.resolve([]);
  const expected = [new Range(0, 0, 0, single.length)];
  assert.deepEqual(await Promise.all([first, second]), [expected, expected]);
  assert.deepEqual(await doc.ranges(), expected);
  assert.equal(commands.executeCommand.mock.callCount(), 2);
  now += 2000;
  assert.deepEqual(await doc.ranges(), expected);
  assert.equal(commands.executeCommand.mock.callCount(), 4);
});

test('cancelled and closed documents never serve a cached action or call the editor', async () => {
  providers(() => []);
  const doc = document(single);
  assert.equal((await doc.ranges()).length, 1);
  assert.deepEqual(await doc.ranges({ isCancellationRequested: true }), []);
  doc.state.isClosed = true;
  assert.deepEqual(await doc.ranges(), []);
  assert.equal(commands.executeCommand.mock.callCount(), 2);
});

test('an edit while folding discards the old result and the waiting request queries the new version', async () => {
  const gate = deferred<unknown[]>();
  providers(() => gate.promise);
  const doc = document(single);
  const old = doc.ranges();
  doc.state.version++;
  const current = doc.ranges();
  gate.resolve([]);
  assert.deepEqual(await old, []);
  assert.deepEqual(await current, [new Range(0, 0, 0, single.length)]);
  const calls = commands.executeCommand.mock.calls.map(c => c.arguments[0]);
  assert.deepEqual(calls, [folding, folding, definition]);
});

test('cancelling the pending lookup also discards a cancelled waiter and permits a later retry', async () => {
  const gate = deferred<unknown[]>(), hasDefinition = deferred<void>();
  providers(() => [], () => { hasDefinition.resolve(); return gate.promise; });
  const doc = document(single);
  const token = { isCancellationRequested: false };
  const owner = doc.ranges(token), waiter = doc.ranges(token);
  await hasDefinition.promise;
  token.isCancellationRequested = true;
  gate.resolve([self(new Position(0, 7))]);
  assert.deepEqual(await Promise.all([owner, waiter]), [[], []]);
  providers(() => []);
  assert.equal((await doc.ranges()).length, 1);
});

test('provider errors release pending work and the next request can succeed', async () => {
  const doc = document(single);
  providers(() => { throw Error('language server restarting'); });
  await assert.rejects(doc.ranges(), /language server restarting/);
  providers(() => []);
  assert.equal((await doc.ranges()).length, 1);
});

test('large documents query at most 300 definitions with six lookups in flight', async () => {
  const doc = document(Array.from({ length: 305 }, (_, n) => 'lemma test' + n + ' : True := trivial').join('\n'));
  let active = 0, peak = 0;
  providers(() => [], async pos => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return [self(pos)];
  });
  const ranges = await doc.ranges();
  assert.equal(peak, 6);
  assert.deepEqual(ranges.map(r => r.start.line), Array.from({ length: 300 }, (_, i) => i));
});
