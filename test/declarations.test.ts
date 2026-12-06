import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { lemmaCandidates, leanCodeMask } from '../src/declarations';

test('lemma candidates preserve positions and ignore nested comments and strings', () => {
  const text = '-- lemma fake : True := by trivial\n/- outer\n/- lemma nested : True := by trivial -/\nlemma hidden : True := by trivial\n-/\ndef text := "hello\nlemma stringFake : True := by trivial"\n@[simp] protected lemma «real name» : True := by trivial\nlemma multiline : True := by\n  trivial\n';
  const mask = leanCodeMask(text);
  assert.equal(mask.length, text.length); assert.equal(mask.split('\n').length, text.split('\n').length);
  assert.deepEqual(lemmaCandidates(text).map(c => [c.name, c.line, c.column]), [['«real name»', 7, 24], ['multiline', 8, 6]]);
});

test('escaped string delimiters and unfinished escapes preserve declaration offsets', () => {
  const prefix = 'def text := ';
  const literal = '"quoted ' + '\\' + '"lemma hidden : True := by trivial"';
  const unfinished = '"ends with ' + '\\';
  const next = 'lemma visible : True := by trivial';
  for (const escaped of [literal, unfinished]) {
    const line = prefix + escaped;
    assert.equal(leanCodeMask(line), prefix + ' '.repeat(escaped.length));
  }
  assert.deepEqual(lemmaCandidates(prefix + literal + '\n' + next).map(c => [c.name, c.line, c.column]),
    [['visible', 1, 6]]);
});
