import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CodeAction, CodeLens, Range } from 'vscode';
import * as host from './fixtures/activationHost';
import { activate, profile } from './fixtures/testExtension';
const lemmaProvider = require('../src/leanLenses') as typeof import('../src/leanLenses');

test('the editor offers the same versioned declaration ranges in actions and lenses', async t => {
  const { context, storage } = await profile(t);
  const uri = host.Uri.file(storage + '/Demo.lean');
  const doc = { version: 4, uri, lineAt: () => ({ text: 'theorem example : True := by trivial' }) };
  const token = { isCancellationRequested: false };
  let actions!: (document: typeof doc, range: Range) => CodeAction[];
  let lenses!: (document: typeof doc, cancellation: typeof token) => Promise<CodeLens[]>;
  t.mock.method(host.languages, 'registerCodeActionsProvider', (_selector: unknown, provider: { provideCodeActions: typeof actions }) => {
    actions = provider.provideCodeActions; return host.resource();
  });
  t.mock.method(host.languages, 'registerCodeLensProvider', (_selector: unknown, provider: { provideCodeLenses: typeof lenses }) => {
    lenses = provider.provideCodeLenses; return host.resource();
  });
  const range = (line: number) => ({ start: { line, character: 0 }, end: { line, character: 8 }, isEmpty: false }) as Range;
  const top = range(2), nested = range(4), macro = range(8);
  const symbols = t.mock.method(host.commands, 'executeCommand', async () => [
    { kind: 0, range: top, selectionRange: top, children: [{ kind: host.SymbolKind.Function, range: top, selectionRange: top, children: [] }] },
    { kind: host.SymbolKind.Constant, location: { range: nested } },
  ]);
  t.mock.method(lemmaProvider, 'leanLemmaRanges', async () => [top, macro]);
  activate(context);
  assert.deepEqual(actions(doc, top), []);
  assert.deepEqual(await lenses(doc, token), []);
  host.workspace.isTrusted = true; t.after(() => { host.workspace.isTrusted = false; });
  assert.deepEqual(await lenses(doc, token), []);
  assert.deepEqual(actions(doc, top), []);
  t.mock.method(host.workspace, 'getWorkspaceFolder', () => ({ uri: host.Uri.file(storage) }));
  const commands = actions(doc, top).map(action => action.command!);
  assert.deepEqual(commands.map(command => command.arguments), ['autoprove', 'learn', 'refactor'].map(name => [uri, top, name, 4]));
  const caret = { ...top, isEmpty: true } as Range;
  const line = actions(doc, caret)[0].command!.arguments![1];
  assert.deepEqual(line, new host.Range(2, 0, 2, doc.lineAt().text.length));
  const result = await lenses(doc, token);
  assert.deepEqual(result.map(l => l.command?.arguments), [top, nested, macro].flatMap(r =>
    ['autoprove', 'learn', 'refactor'].map(workflow => [uri, r, workflow, 4])));
  assert.ok(result.every(l => l.command?.command === 'eureka.runAtSelection'));
  token.isCancellationRequested = true;
  assert.deepEqual(await lenses(doc, token), []);
  token.isCancellationRequested = false;
  symbols.mock.mockImplementationOnce(async () => { doc.version++; return []; });
  assert.deepEqual(await lenses(doc, token), []);
});
