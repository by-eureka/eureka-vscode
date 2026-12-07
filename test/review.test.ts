import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { publicReview, reviewDiff, reviewStatus, unchangedSinceReview, ReviewFile } from '../src/review';
test('review previews count changes and collapse unchanged context', () => {
  const before = Array.from({ length: 80 }, (_, i) => `line ${i}`).join('\n') + '\n';
  const after = before.replace('line 40\n', 'proof accepted\nextra line\n');
  const diff = reviewDiff(before, after);
  assert.equal(diff.added, 2); assert.equal(diff.removed, 1); assert.ok(diff.rows.length < 20); assert.ok(diff.rows.some(r => r.kind === 'gap' && r.omitted! > 0));
});
test('reviews distinguish conflicts, unsaved old applies, accepted files and newer edits', () => {
  assert.equal(reviewStatus('original', 'candidate', 'original'), 'pending');
  assert.equal(reviewStatus('newer edits', 'candidate', 'original'), 'conflict');
  assert.equal(reviewStatus('candidate', 'candidate', 'original', true), 'unsaved');
  assert.equal(reviewStatus('candidate', 'candidate', 'original', false), 'accepted');
  assert.equal(reviewStatus('same', 'same', 'same'), 'unchanged');
  assert.equal(unchangedSinceReview('newer edits', { before: 'original' } as ReviewFile), false);
});
test('unusually large diff previews remain bounded and never mutate the proposal', () => {
  const before = 'x'.repeat(20000), after = 'y'.repeat(20000), result = reviewDiff(before, after);
  assert.ok(result.truncated); assert.ok(result.rows.length <= 800); assert.ok(result.rows.every(r => r.text.length <= 2000)); assert.equal(after.length, 20000);
});

test('an uncomputed diff has unknown counts while a clipped diff keeps its exact totals', () => {
  const after = '-- added line\n'.repeat(801);
  const clipped = reviewDiff('', after);
  assert.equal(clipped.truncated, true);
  assert.deepEqual([clipped.added, clipped.removed], [801, 0]);
  assert.equal(clipped.rows.length, 800);
  assert.equal(clipped.rows.at(-1)?.newLine, 800);

  const original = 'theorem demo : True := trivial\n';
  const proposal = after.repeat(6);
  const large = reviewDiff(original, proposal);
  assert.equal(large.truncated, true);
  assert.deepEqual([large.added, large.removed], [null, null]);
  assert.equal(large.rows.length, 1);
  assert.equal(large.rows[0].kind, 'gap');
  const file: ReviewFile = { file: 'Demo.lean', text: proposal, before: original, baseline: original, original, status: 'pending', ...large };
  const review = publicReview({ id: 'revision', runId: 'run', agentId: 'lead', agentLabel: 'Lead',
    verified: true, files: [file], selectedFile: 'previous-selection.lean', busy: false });
  assert.equal(review.selected?.file, 'Demo.lean');
  assert.equal(review.files[0].added, null);
  assert.equal(review.selected?.removed, null);
  assert.equal(JSON.stringify(review).includes('-- added line'), false);
});

test('the preview marks which side of a final-line edit lacks a newline', () => {
  const line = 'theorem demo : True := trivial';
  for (const [before, after, unterminated] of [
    [line, `${line}\n`, 'remove'],
    [`${line}\n`, line, 'add'],
  ]) {
    const diff = reviewDiff(before, after);
    assert.deepEqual([diff.added, diff.removed], [1, 1]);
    assert.deepEqual(diff.rows.filter(row => row.noFinalNewline).map(row => row.kind), [unterminated]);
    assert.deepEqual(diff.rows.map(row => row.text), [line, line]);
  }
  const diff = reviewDiff('before\noriginal', 'after\nreplacement');
  assert.deepEqual(diff.rows.filter(row => row.noFinalNewline).map(row => row.text), ['original', 'replacement']);
  assert.equal(reviewDiff(line, line).rows.some(row => row.noFinalNewline), false);
});
