import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Script } from 'node:vm';
import { JSDOM } from 'jsdom';
import { reviewDiff } from '../src/review';
import { groupTurns, normalizeEvent } from '../src/trace';
import { reviewState, workbenchState } from './fixtures';
const dashboardPath = path.resolve(__dirname, '../../media/dashboard.js');
const dashboardScript = new Script(fs.readFileSync(dashboardPath, 'utf8'), { filename: pathToFileURL(dashboardPath).href });

function harness(tab = 'trace', initialState: Record<string, string> = {}) {
  const dom = new JSDOM(`<body data-layout="editor" data-initial-tab="${tab}"><div id="app"></div></body>`, { runScripts: 'outside-only' });
  const messages: any[] = [];
  let savedState = structuredClone(initialState);
  (dom.window as any).acquireVsCodeApi = () => ({
    postMessage: (m: unknown) => messages.push(m),
    getState: () => structuredClone(savedState),
    setState: (state: Record<string, string>) => { savedState = structuredClone(state); },
  });
  dashboardScript.runInContext(dom.getInternalVMContext());
  return { dom, messages, saved: () => savedState, post: (data: any) => dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data: structuredClone(data) })) };
}
test('a running task shows recent activity, streams progress and keeps the draft when stopped', t => {
  const { dom, messages, post } = harness('task');
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const state = workbenchState(7);
  Object.assign(state.run, { owned: true, status: 'running' });
  Object.assign(state.agents[0], { status: 'running', phase: 'Checking Main.lean', stream: { text: 'Trying the induction step' } });
  post(state);
  assert.equal(doc.querySelector('.live-phase')?.textContent, 'Checking Main.lean');
  assert.equal(doc.querySelector('.live-output pre')?.textContent, 'Trying the induction step');
  const activity = doc.querySelectorAll<HTMLButtonElement>('.recent-activity .tool-row');
  assert.equal(activity.length, 5);
  activity[0].click();
  assert.equal(doc.getElementById('trace-view')!.hidden, false);
  assert.equal(messages.at(-1).seq, state.turns[2].calls[0].end.seq);

  post({ type: 'navigate', tab: 'task' });
  const prompt = doc.querySelector<HTMLTextAreaElement>('#prompt')!;
  prompt.value = 'Try the converse next';
  const send = doc.querySelector<HTMLButtonElement>('#send-task')!;
  assert.equal(send.getAttribute('aria-label'), 'Stop and save progress');
  send.click();
  assert.equal(messages.at(-1).type, 'stop');
  assert.equal(messages.at(-1).runId, state.selected);
  assert.ok(!messages.some(message => message.type === 'startTask'));
  state.run.status = 'stopping';
  post(state);
  assert.equal(doc.getElementById('run-status')!.textContent, 'Saving progress');
  state.run.owned = false;
  state.run.status = 'stopped';
  post(state);
  assert.match(doc.querySelector('.result-heading')!.textContent!, /Stopped/);
  assert.equal(prompt.value, 'Try the converse next');
});

test('the trace inspector ignores superseded replies and replies for a different run', t => {
  const { dom, messages, post } = harness('trace');
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const state = workbenchState(1);
  post(state);
  doc.querySelector<HTMLButtonElement>('.turn-summary')!.click();
  doc.querySelector<HTMLButtonElement>('.inline-actions button')!.click();
  const answer = messages.at(-1);
  doc.querySelectorAll<HTMLButtonElement>('#inspector-actions button')[1].click();
  const reasoning = messages.at(-1);
  assert.equal(answer.kind, 'answer');
  assert.equal(reasoning.kind, 'reasoning');
  assert.ok(reasoning.requestId > answer.requestId);
  const reply = { type: 'detail', seq: reasoning.seq, requestId: reasoning.requestId, runId: state.selected, title: 'Reasoning', text: 'The induction step', truncated: true };
  post({ ...reply, requestId: answer.requestId });
  post({ ...reply, runId: 'previous-run' });
  assert.match(doc.getElementById('inspector-body')!.textContent!, /Loading/);
  post(reply);
  assert.equal(doc.querySelector('.detail-text')!.textContent, reply.text);
  doc.querySelector<HTMLButtonElement>('#inspector-body button')!.click();
  assert.equal(messages.at(-1).type, 'record');
  assert.equal(messages.at(-1).seq, reasoning.seq);
  state.selected = 'next-run';
  post(state);
  post({ ...reply, text: 'Late result' });
  assert.equal(doc.getElementById('inspector')!.hidden, true);
  assert.ok(!doc.getElementById('inspector-body')!.textContent!.includes('Late result'));
});
test('long traces stay collapsed and tool details render hostile text literally', () => {
  const { dom, messages, post } = harness(); const state = workbenchState(500); post(state);
  assert.equal(dom.window.document.querySelectorAll('.turn-row').length, 500);
  assert.equal(dom.window.document.querySelectorAll('.turn-children').length, 0);
  assert.equal(dom.window.document.querySelectorAll('.detail-text').length, 0);
  const first = dom.window.document.querySelector<HTMLButtonElement>('.turn-summary')!; first.click();
  assert.equal(dom.window.document.querySelectorAll('.turn-children').length, 1);
  const tool = dom.window.document.querySelector<HTMLButtonElement>('.turn-children .tool-row')!; tool.click();
  const request = messages.at(-1); assert.equal(request.type, 'detail'); assert.equal(request.kind, 'tool');
  const attack = '<img src=x onerror="window.pwned=true">';
  post({ type: 'detail', runId: state.selected, requestId: request.requestId, seq: request.seq, title: 'Tool output', text: attack });
  assert.equal(dom.window.document.querySelectorAll('img').length, 0); assert.equal((dom.window as any).pwned, undefined);
  assert.equal(dom.window.document.querySelector('.detail-text')?.textContent, attack);
  first.click(); assert.equal(dom.window.document.querySelectorAll('.turn-children').length, 0);
  dom.window.close();
});
test('trace filtering and background updates preserve the task draft and expansion state', () => {
  const { dom, post } = harness(); const state = workbenchState(120); post(state);
  const prompt = dom.window.document.getElementById('prompt') as HTMLTextAreaElement;
  prompt.value = 'Please explain this argument'; prompt.setSelectionRange(7, 14);
  (dom.window.document.querySelector('.turn-summary') as HTMLButtonElement).click();
  state.events++; post(state);
  assert.equal(prompt.value, 'Please explain this argument'); assert.equal(prompt.selectionStart, 7);
  assert.equal(dom.window.document.querySelectorAll('.turn-children').length, 1);
  const filter = dom.window.document.getElementById('trace-kind') as HTMLSelectElement; filter.value = 'edits'; filter.dispatchEvent(new dom.window.Event('change'));
  assert.equal(dom.window.document.querySelectorAll('.turn-row').length, Math.floor(120 / 9));
  dom.window.close();
});
test('review, accept/save, saved state and undo live in the same view', () => {
  const { dom, messages, post } = harness('changes'); const state = reviewState(); post(state);
  const accept = dom.window.document.getElementById('accept-file') as HTMLButtonElement;
  assert.equal(accept.textContent, 'Accept & save'); assert.equal(accept.hidden, false);
  assert.ok(dom.window.document.querySelectorAll('.diff-add').length > 0); accept.click();
  assert.equal(messages.at(-1).type, 'accept'); assert.equal(messages.at(-1).reviewId, 'review-1'); assert.equal(messages.at(-1).file, 'Demo.lean');
  state.review.files[0].status = 'accepted'; state.review.files[0].acceptedHere = true; state.review.selected.status = 'accepted'; post(state);
  assert.match(dom.window.document.getElementById('review-title')!.textContent!, /accepted/);
  assert.match(dom.window.document.getElementById('review-description')!.textContent!, /saved/);
  assert.equal(accept.hidden, true);
  const undo = dom.window.document.getElementById('undo-review') as HTMLButtonElement; assert.equal(undo.hidden, false); undo.click(); assert.equal(messages.at(-1).type, 'undoReview');
  dom.window.close();
});

test('candidate review identifies a final newline change on the correct side', t => {
  const { dom, post } = harness('changes');
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const state = reviewState();
  const source = 'theorem demo : True := trivial';
  Object.assign(state.review.selected, reviewDiff(source, `${source}\n`));
  post(state);
  assert.equal(doc.querySelector('.diff-remove .line-ending-note')?.textContent, 'No newline at end of file');
  assert.equal(doc.querySelector('.diff-add .line-ending-note'), null);
});
test('a changed proof file keeps its comparison and recovery actions during a multi-file review', t => {
  const { dom, messages, post } = harness('changes');
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const state = reviewState();
  const review = state.review;
  const helper = { ...review.selected, file: 'Helper.lean', status: 'pending' };
  state.run.files.push(helper.file);
  review.files.push(helper);
  post(state);
  const acceptAll = doc.querySelector<HTMLButtonElement>('#accept-all')!;
  assert.equal(acceptAll.hidden, false);
  acceptAll.click();
  assert.equal(messages.at(-1).type, 'accept');
  assert.equal(messages.at(-1).all, true);
  assert.equal(messages.at(-1).reviewId, review.id);
  doc.querySelectorAll<HTMLButtonElement>('.review-file')[1].click();
  assert.equal(messages.at(-1).type, 'reviewFile');
  assert.equal(messages.at(-1).file, helper.file);

  helper.status = 'conflict';
  review.selectedFile = helper.file;
  review.selected = helper;
  post(state);
  assert.equal(doc.getElementById('diff-filename')!.textContent, helper.file);
  assert.equal(doc.getElementById('accept-file')!.hidden, true);
  assert.equal(acceptAll.hidden, true);
  assert.match(doc.getElementById('review-next')!.textContent!, /Your file changed/);
  assert.equal(doc.getElementById('open-reviewed-file')!.hidden, false);
  doc.getElementById('open-reviewed-file')!.click();
  assert.equal(messages.at(-1).type, 'openReviewedFile');
  assert.equal(doc.getElementById('refresh-review')!.hidden, false);
  doc.getElementById('refresh-review')!.click();
  assert.equal(messages.at(-1).type, 'refreshReview');
});

test('a partially accepted result counts only the files saved and keeps the rest in review', t => {
  const { dom, post, messages } = harness('task');
  t.after(() => dom.window.close());
  const doc = dom.window.document, state = reviewState();
  state.run.files.push('Helper.lean');
  state.review.files.push({ ...state.review.selected, file: 'Helper.lean' });
  const heading = () => doc.querySelector('.result-card strong')?.textContent;
  post(state);
  assert.equal(heading(), '2 files ready to review');
  state.review.files[0].status = 'accepted';
  post(state);
  assert.equal(heading(), '1 of 2 files accepted');
  const resume = doc.querySelector<HTMLButtonElement>('.result-card button')!;
  assert.equal(resume.textContent, 'Continue review');
  resume.click();
  assert.equal(messages.at(-1).type, 'review');
  post({ type: 'navigate', tab: 'task' });
  state.review.files[1].status = 'accepted';
  post(state);
  assert.equal(heading(), '2 files accepted');
  assert.equal(doc.querySelector('.result-card button')?.textContent, 'View accepted changes');
  for (const file of state.review.files) file.status = 'pending';
  post(state);
  assert.equal(heading(), '2 files ready to review');
});

test('imported traces keep model output readable without offering candidate actions', t => {
  const { dom, post, messages } = harness('task');
  t.after(() => dom.window.close());
  const doc = dom.window.document, state = workbenchState(1);
  Object.assign(state.run, { imported: true, reviewable: false, status: 'read only', files: [] });
  state.agents[0].note = 'Claim from the imported trace';
  post(state);
  assert.equal(doc.querySelector('.result-heading')?.textContent, 'Saved trajectory');
  assert.equal(doc.querySelector('.report-note pre')?.textContent, state.agents[0].note);
  assert.equal(doc.querySelector('.success-heading, .result-card'), null);
  assert.equal(doc.getElementById('followup-row')!.hidden, true);
  doc.querySelector<HTMLButtonElement>('[data-tab=changes]')!.click();
  assert.equal(doc.getElementById('load-review')!.hidden, true);
  assert.ok(!messages.some(m => m.type === 'review'));
});

test('a translation report keeps its proposal and each save outcome visible during review', t => {
  const { dom, post, messages } = harness('task');
  t.after(() => dom.window.close());
  const doc = dom.window.document, state = reviewState();
  state.run.noteSources = [{ name: 'chapter.md' }];
  Object.assign(state.agents[0], { status: 'reported', note: 'One section needs a proof.' });
  state.review.verified = false;
  post(state);
  assert.equal(doc.querySelector('.result-heading')?.textContent, 'The report is ready.');
  assert.match(doc.querySelector('.assistant-message')!.textContent!, /1 source note.*1 proposed module/);
  assert.equal(doc.getElementById('followup-row')!.hidden, true);
  post({ type: 'navigate', tab: 'changes' });
  assert.equal(doc.getElementById('review-verdict')!.textContent, 'Translation proposal');
  assert.equal(doc.getElementById('review-verdict')!.classList.contains('warning'), true);
  const file = state.review.files[0];
  const accept = doc.querySelector<HTMLButtonElement>('#accept-file')!;
  file.status = 'unsaved'; state.review.busy = true; post(state);
  assert.equal(accept.disabled, true); assert.equal(accept.textContent, 'Saving…');
  file.truncated = true; state.review.busy = false; state.review.error = 'Could not save the file'; post(state);
  assert.equal(doc.getElementById('diff-note')!.hidden, false);
  assert.equal(doc.getElementById('review-error')!.textContent, state.review.error);
  assert.equal(accept.disabled, false); assert.equal(accept.textContent, 'Save changes');
  accept.click(); assert.equal(messages.at(-1).file, file.file);
  file.status = 'unchanged'; state.review.error = undefined; post(state);
  assert.equal(accept.hidden, true);
  assert.match(doc.getElementById('review-next')!.textContent!, /already matches/);
  doc.getElementById('open-reviewed-file')!.click();
  assert.equal(messages.at(-1).type, 'openReviewedFile');
});

test('a follow-up uses the selected candidate once and a new run clears that selection', t => {
  const { dom, messages, post } = harness('task');
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const state = workbenchState(1);
  post(state);
  const checkbox = doc.querySelector<HTMLInputElement>('#continue-candidate')!;
  checkbox.click();
  assert.equal(doc.querySelector<HTMLSelectElement>('#scope')!.disabled, true);
  const prompt = doc.querySelector<HTMLTextAreaElement>('#prompt')!;
  prompt.value = 'Now prove the converse';
  prompt.dispatchEvent(new dom.window.Event('input'));
  const composer = doc.querySelector<HTMLFormElement>('#composer')!;
  composer.requestSubmit();
  composer.requestSubmit();
  const starts = messages.filter(message => message.type === 'startTask');
  assert.equal(starts.length, 1);
  assert.equal(starts[0].continueFrom, state.selected);
  assert.equal(starts[0].prompt, prompt.value);
  assert.equal(prompt.value, 'Now prove the converse');
  state.selected = 'follow-up-run';
  Object.assign(state.run, { owned: true, status: 'running', parentRun: starts[0].continueFrom });
  post(state);
  assert.equal(prompt.value, 'Now prove the converse');
  post({ type: 'taskReady', requestId: starts[0].requestId, runId: state.selected });
  assert.equal(prompt.value, '');
  assert.equal(checkbox.checked, false);
  assert.equal(doc.querySelector<HTMLSelectElement>('#scope')!.disabled, false);
  doc.querySelector<HTMLButtonElement>('.user-message button')!.click();
  assert.equal(messages.at(-1).type, 'select');
  assert.equal(messages.at(-1).id, starts[0].continueFrom);
});

test('the task composer submits a scoped request without losing it to a model configuration update', () => {
  const { dom, messages, post } = harness('task'); const state = workbenchState(1); state.selected = null; delete state.run; post(state);
  const prompt = dom.window.document.getElementById('prompt') as HTMLTextAreaElement;
  prompt.value = 'Prove commutativity'; prompt.dispatchEvent(new dom.window.Event('input'));
  post(state); assert.equal(prompt.value, 'Prove commutativity');
  dom.window.document.getElementById('composer')!.dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  assert.equal(messages.at(-1).type, 'startTask'); assert.equal(messages.at(-1).workflow, 'autoprove'); assert.equal(messages.at(-1).scope, 'file'); assert.equal(messages.at(-1).prompt, 'Prove commutativity');
  dom.window.close();
});
test('review discard preserves history access and keyboard tabs support arrow navigation', () => {
  const { dom, messages, post } = harness('changes'); const state = reviewState(); post(state);
  const discard = dom.window.document.getElementById('discard-changes') as HTMLButtonElement;
  assert.equal(discard.hidden, false); discard.click();
  assert.equal(messages.at(-1).type, 'discardChanges'); assert.equal(messages.at(-1).reviewId, 'review-1');
  state.review = null; state.run.dismissed = true; post(state); post({ type: 'navigate', tab: 'task' });
  assert.match(dom.window.document.getElementById('conversation')!.textContent!, /Candidate discarded.*Review again/);
  const tab = dom.window.document.querySelector('[data-tab="task"]') as HTMLButtonElement; tab.focus();
  tab.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  const trace = dom.window.document.querySelector('[data-tab="trace"]') as HTMLButtonElement;
  assert.equal(trace.getAttribute('aria-selected'), 'true'); assert.equal(dom.window.document.activeElement, trace);
  dom.window.close();
});
test('cancelled task setup reenables the composer without consuming the draft', () => {
  const { dom, post, messages } = harness('task'); const state = workbenchState(1); state.selected = null; delete state.run; post(state);
  const prompt = dom.window.document.getElementById('prompt') as HTMLTextAreaElement;
  prompt.value = 'Keep this draft'; prompt.dispatchEvent(new dom.window.Event('input'));
  dom.window.document.getElementById('composer')!.dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  const send = dom.window.document.getElementById('send-task') as HTMLButtonElement; assert.equal(send.disabled, true);
  post({ type: 'taskReady', requestId: messages.at(-1).requestId }); assert.equal(send.disabled, false); assert.equal(prompt.value, 'Keep this draft');
  dom.window.close();
});

test('run browser pages a large history and routes bulk deletion, pins and rename without opening trajectories', async () => {
  const { historyPage, defaultHistoryFilter } = await import('../src/runHistory');
  const { dom, messages, post } = harness('runs'), state = workbenchState(1);
  const runs = Array.from({ length: 1500 }, (_, i) => ({ id: `run-${i}`, directory: '/storage', root: '/mathlib', files: ['Demo.lean'], workflow: 'autoprove', started: i, status: 'completed', title: i === 1499 ? '<img src=x onerror=evil()>' : `Proof ${i}` }));
  state.history = historyPage(runs, defaultHistoryFilter(), new Set(['run-1498'])); post(state);
  const doc = dom.window.document;
  assert.equal(doc.querySelectorAll('.history-row').length, 50); assert.equal(doc.querySelector('#sessions'), null); assert.equal(doc.querySelectorAll('img').length, 0);
  assert.equal(doc.getElementById('composer')!.hidden, true);
  const active = doc.querySelector('[data-run-id="run-1498"]')!;
  assert.equal(active.querySelector<HTMLInputElement>('input')!.disabled, true); assert.equal(active.querySelector<HTMLButtonElement>('[data-history-focus$=":delete"]')!.disabled, true);
  doc.querySelector<HTMLButtonElement>('[data-history-focus="run-1499:pin"]')!.click(); assert.equal(messages.at(-1).type, 'pinRun');
  doc.querySelector<HTMLButtonElement>('[data-history-focus="run-1499:rename"]')!.click(); assert.equal(messages.at(-1).type, 'renameRun');
  doc.querySelector<HTMLInputElement>('#history-select-page')!.click();
  doc.querySelector<HTMLButtonElement>('#history-delete-selected')!.click(); assert.equal(messages.at(-1).type, 'deleteRuns'); assert.equal(messages.at(-1).ids.length, 49); assert.ok(!messages.at(-1).ids.includes('run-1498'));
  doc.querySelector<HTMLButtonElement>('#history-next')!.click(); assert.equal(messages.at(-1).type, 'historyQuery'); assert.equal(messages.at(-1).page, 1);
  state.history = { ...historyPage(runs, { ...defaultHistoryFilter(), page: 1 }, new Set()), requestId: messages.at(-1).requestId }; post(state);
  assert.equal(doc.querySelectorAll('.history-row').length, 50); assert.equal(doc.getElementById('history-selection-count')!.textContent, '49 selected');
  post({ type: 'historyDeleted', ids: ['run-1499'] }); assert.equal(doc.getElementById('history-selection-count')!.textContent, '48 selected');
  dom.window.close();
});
test('a delayed history snapshot cannot reset a newer page request', async t => {
  const { historyPage, defaultHistoryFilter } = await import('../src/runHistory');
  const { dom, messages, post } = harness('runs'), state = workbenchState(1);
  t.after(() => dom.window.close());
  const runs = Array.from({ length: 125 }, (_, i) => ({ id: `r-${i}`, directory: '/storage',
    files: ['Demo.lean'], workflow: 'autoprove', started: i, status: 'completed' }));
  const page = (index: number, requestId = 0) =>
    ({ ...historyPage(runs, { ...defaultHistoryFilter(), page: index }, new Set()), requestId });
  const next = dom.window.document.querySelector<HTMLButtonElement>('#history-next')!;
  const first = () => dom.window.document.querySelector<HTMLElement>('.history-row')?.dataset.runId;
  state.history = page(0); post(state);
  next.click();
  const requested = messages.at(-1);
  state.history = page(1, requested.requestId); post(state);
  assert.equal(first(), 'r-74');
  state.history = page(0); post(state);
  assert.equal(first(), 'r-74');
  dom.window.document.querySelector<HTMLInputElement>('#history-select-page')!.click();
  dom.window.document.querySelector<HTMLButtonElement>('#history-delete-selected')!.click();
  assert.equal(messages.at(-1).ids[0], 'r-74');
  next.click();
  const latest = messages.at(-1);
  assert.equal(latest.page, 2);
  assert.ok(latest.requestId > requested.requestId);
  state.history = page(2, latest.requestId); post(state);
  assert.equal(first(), 'r-24');
});

test('history search filters the full collection and background updates preserve focus, scroll and draft', async () => {
  const { historyPage, defaultHistoryFilter } = await import('../src/runHistory');
  const { dom, messages, post } = harness('runs'), state = workbenchState(1), doc = dom.window.document;
  const runs = [{ id: 'r', directory: '/storage', root: '/aeneas', files: ['Specs.lean'], workflow: 'autoprove', started: 1, status: 'completed', title: 'Prove spec_12' }];
  state.history = historyPage(runs, defaultHistoryFilter(), new Set()); post(state);
  const prompt = doc.getElementById('prompt') as HTMLTextAreaElement; prompt.value = 'Keep this draft';
  const search = doc.getElementById('history-search') as HTMLInputElement;
  search.value = 'spec_12'; search.focus(); search.dispatchEvent(new dom.window.Event('input'));
  await new Promise(resolve => setTimeout(resolve, 180)); assert.equal(messages.at(-1).query, 'spec_12'); assert.equal(messages.at(-1).page, 0);
  state.history = { ...historyPage(runs, { ...defaultHistoryFilter(), query: search.value }, new Set()), requestId: messages.at(-1).requestId }; post(state);
  const scroll = doc.getElementById('history-scroll')!; scroll.scrollTop = 200;
  state.events++; post(state); assert.equal(doc.activeElement, search); assert.equal(scroll.scrollTop, 200); assert.equal(prompt.value, 'Keep this draft');
  const filter = doc.getElementById('history-status') as HTMLSelectElement; filter.value = 'failed'; filter.dispatchEvent(new dom.window.Event('change'));
  assert.equal(messages.at(-1).status, 'failed');
  state.history = { ...historyPage(runs, { ...defaultHistoryFilter(), query: search.value, status: 'failed' }, new Set()), requestId: messages.at(-1).requestId }; post(state);
  assert.equal(doc.getElementById('history-empty')!.hidden, false); assert.equal(doc.getElementById('history-empty-title')!.textContent, 'No matching runs');
  dom.window.close();
});

test('home explains proof scope and offers explicit navigation without starting a model call', () => {
  const { dom, messages, post } = harness('home'), state = workbenchState(1), doc = dom.window.document;
  state.home = { projects: [{ root: '/demo', files: ['Demo.lean'] }, { root: '/demo/datasets/stochbench/q38', files: ['Proofs/Solution.lean'] }], project: { root: '/demo', name: 'demo', file: 'datasets/stochbench/Q38.lean', files: ['Demo.lean'], toolchain: 'v4.35.0', configured: false }, recent: [{ id: 'last', title: '<img src=x> Prove q38', project: 'q38', started: 1, status: 'running', active: true }] };
  post(state);
  assert.equal(doc.getElementById('home-view')!.hidden, false); assert.equal(doc.getElementById('composer')!.hidden, true);
  assert.match(doc.getElementById('home-project-hint')!.textContent!, /outside the proof scope/);
  assert.match(doc.getElementById('home-runtime-status')!.textContent!, /Configured/); assert.ok(!doc.getElementById('home-runtime-status')!.textContent!.includes('Verified'));
  assert.equal(doc.querySelectorAll('.home-workflow').length, 6); assert.equal(doc.querySelectorAll('img').length, 0);
  doc.getElementById('home-choose-file')!.click(); assert.equal(messages.at(-1).command, 'openProofFile');
  doc.querySelector<HTMLButtonElement>('.home-workflow[data-workflow="autoprove"]')!.click(); assert.equal(messages.at(-1).type, 'composeWorkflow'); assert.ok(!messages.some(m => m.type === 'startTask'));
  doc.querySelector<HTMLButtonElement>('.home-recent-run')!.click(); assert.equal(messages.at(-1).type, 'select'); assert.equal(messages.at(-1).id, 'last');
  post({ type: 'scopeMismatch', message: 'Open the configured solution.' }); doc.getElementById('error-open-proof')!.click(); assert.equal(messages.at(-1).command, 'openProofFile');
  dom.window.close();
});
test('home workflow drafts preserve existing instructions and untrusted setup controls are disabled', () => {
  const { dom, messages, post } = harness('home'), state = workbenchState(1), doc = dom.window.document;
  state.selected = null; delete state.run; state.context.trusted = false; post(state);
  assert.equal(doc.querySelector<HTMLButtonElement>('#home-choose-file')!.disabled, true); assert.equal(doc.querySelector<HTMLButtonElement>('.home-workflow')!.disabled, true);
  const prompt = doc.getElementById('prompt') as HTMLTextAreaElement; prompt.value = 'Keep my argument';
  post({ type: 'composeWorkflow', workflow: 'formalize' }); assert.equal(prompt.value, 'Keep my argument'); assert.equal(doc.getElementById('task-view')!.hidden, false); assert.equal(doc.activeElement, prompt);
  assert.ok(!messages.some(m => m.type === 'startTask'));
  dom.window.close();
});

test('dashboard shortcuts close the action menu and route setup and history commands', t => {
  const { dom, messages, post } = harness('home');
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const state = workbenchState(1);
  state.home = { recent: [{ id: state.selected, title: 'Proof', project: 'Demo', started: 1, active: true }] };
  post(state);

  for (const [id, command] of [
    ['new-task', 'newTask'], ['home-custom-task', 'newTask'], ['home-model', 'configureModel'],
    ['home-runtime', 'setup'], ['home-check-setup', 'checkSetup'],
  ]) {
    doc.getElementById(id)!.click();
    assert.deepEqual(structuredClone(messages.at(-1)), { type: 'command', command });
  }
  const menu = doc.querySelector<HTMLDetailsElement>('.session-bar details')!;
  for (const command of ['setup', 'configureModel', 'autoformalizeNotes', 'prepareProject', 'openTrace', 'settings']) {
    menu.open = true;
    menu.querySelector<HTMLButtonElement>(`[data-command="${command}"]`)!.click();
    assert.deepEqual(structuredClone(messages.at(-1)), { type: 'command', command });
    assert.equal(menu.open, false);
  }

  doc.getElementById('home-active')!.click();
  assert.equal(doc.getElementById('runs-view')!.hidden, false);
  assert.deepEqual(structuredClone(messages.at(-1)), {
    type: 'historyQuery', query: '', status: 'active', project: '', sort: 'newest', page: 0, requestId: 1,
  });
  doc.getElementById('history-switch')!.click();
  assert.deepEqual(structuredClone(messages.at(-1)), { type: 'command', command: 'switchRun' });
  doc.getElementById('home-brand')!.click();
  assert.equal(doc.getElementById('home-view')!.hidden, false);
  const project = doc.querySelector<HTMLSelectElement>('#history-project')!;
  const filter = doc.createElement('option');
  filter.value = '/demo';
  project.append(filter);
  project.value = filter.value;
  doc.querySelector<HTMLInputElement>('#history-search')!.value = 'previous';
  doc.querySelector<HTMLSelectElement>('#history-sort')!.value = 'oldest';
  doc.getElementById('home-all-runs')!.click();
  assert.equal(doc.getElementById('runs-view')!.hidden, false);
  assert.deepEqual(structuredClone(messages.at(-1)), {
    type: 'historyQuery', query: '', status: 'all', project: '', sort: 'oldest', page: 0, requestId: 2,
  });
  doc.getElementById('browse-runs')!.click();
  assert.equal(doc.activeElement, doc.getElementById('history-search'));
});

test('task suggestions fill a draft, and the stop button addresses the active run', t => {
  const { dom, messages, post, saved } = harness('task');
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const state = workbenchState(1);
  const active = { ...state.run, status: 'running', owned: true };
  state.selected = null;
  delete state.run;
  post(state);

  const suggestion = doc.querySelectorAll<HTMLButtonElement>('.suggestion')[1];
  suggestion.click();
  const draft = doc.querySelector<HTMLTextAreaElement>('#prompt')!;
  assert.equal(doc.activeElement, draft);
  assert.equal(draft.value, 'Explain this Lean file and its main proof ideas.');
  assert.equal(saved().draft, draft.value);
  assert.equal(saved().workflow, 'learn');
  assert.ok(!messages.some(message => message.type === 'startTask'));

  doc.getElementById('model-config')!.click();
  assert.deepEqual(structuredClone(messages.at(-1)), { type: 'command', command: 'configureModel' });
  post({ ...state, selected: 'active-run', run: active });
  const stop = doc.querySelector<HTMLButtonElement>('#stop-task')!;
  assert.equal(stop.hidden, false);
  stop.click();
  assert.deepEqual(structuredClone(messages.at(-1)), { type: 'stop', runId: 'active-run' });
  assert.equal(draft.value, 'Explain this Lean file and its main proof ideas.');
});

test('reading an earlier trace pauses live following until the reader jumps back', t => {
  const { dom, post } = harness('trace');
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const state = workbenchState(2);
  const scroll = doc.getElementById('trace-scroll')!;
  Object.defineProperties(scroll, { scrollHeight: { value: 1000 }, clientHeight: { value: 200 } });
  post(state);
  doc.querySelector<HTMLButtonElement>('.turn-summary')!.click();
  assert.equal(doc.querySelectorAll('.turn-children').length, 1);
  doc.getElementById('collapse-all')!.click();
  assert.equal(doc.querySelectorAll('.turn-children').length, 0);

  const following = doc.getElementById('follow-live')!;
  scroll.scrollTop = 100;
  scroll.dispatchEvent(new dom.window.Event('scroll'));
  assert.equal(following.textContent, 'Jump to latest');
  post({ ...state, events: state.events + 1 });
  assert.equal(scroll.scrollTop, 100);
  following.click();
  assert.equal(following.textContent, 'Following live');
  assert.equal(scroll.scrollTop, scroll.scrollHeight);
});

test('closing a review leaves the candidate available for later', t => {
  const { dom, messages, post } = harness('changes');
  t.after(() => dom.window.close());
  const state = reviewState();
  post(state);
  dom.window.document.getElementById('discard-review')!.click();
  assert.deepEqual(structuredClone(messages.at(-1)), { type: 'discardReview', reviewId: state.review.id });
  assert.ok(!messages.some(message => message.type === 'discardChanges'));
});

test('individual run selections can be cleared and the previous page keeps the filters', async t => {
  const { historyPage, defaultHistoryFilter } = await import('../src/runHistory');
  const { dom, messages, post } = harness('runs');
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const state = workbenchState(1);
  const runs = Array.from({ length: 51 }, (_, started) => ({
    id: String(started), directory: '/store/' + started, root: '/demo', files: ['Demo.lean'],
    workflow: 'autoprove', started, status: 'completed',
  }));
  state.history = historyPage(runs, defaultHistoryFilter(), new Set(['49']));
  post(state);
  const active = doc.querySelector<HTMLInputElement>('[data-history-focus="49:select"]')!;
  assert.equal(active.disabled, true);
  active.click();
  assert.equal(active.checked, false);
  doc.querySelector<HTMLInputElement>('[data-history-focus="50:select"]')!.click();
  assert.equal(doc.getElementById('history-selection-count')!.textContent, '1 selected');
  doc.getElementById('history-clear-selection')!.click();
  assert.equal(doc.querySelector<HTMLInputElement>('[data-history-focus="50:select"]')!.checked, false);
  assert.equal(doc.querySelector<HTMLButtonElement>('#history-delete-selected')!.disabled, true);

  doc.getElementById('history-next')!.click();
  const next = messages.at(-1);
  state.history = { ...historyPage(runs, { ...defaultHistoryFilter(), page: 1 }, new Set()), requestId: next.requestId };
  post(state);
  const previous = doc.querySelector<HTMLButtonElement>('#history-previous')!;
  assert.equal(previous.disabled, false);
  previous.click();
  assert.deepEqual(structuredClone(messages.at(-1)), {
    type: 'historyQuery', query: '', status: 'all', project: '', sort: 'newest', page: 0, requestId: next.requestId + 1,
  });
});

test('trace filters preserve actual tool verdicts, unfinished calls and provider retries', t => {
  const { dom, post, messages } = harness('trace');
  t.after(() => dom.window.close());
  const state = workbenchState(0), doc = dom.window.document;
  const events = [
    { event: 'request_retry', reason: 'provider busy' },
    { event: 'model', turn: 1 },
    { event: 'tool', name: 'lean_check', arguments: '{"path":"Demo.lean"}',
      output: JSON.stringify([{ success: true }, { success: false }, { raw: '#check Nat' }]) },
    { event: 'model', turn: 2 },
    { event: 'tool', name: 'shell', arguments: '{"command":"lake build"}', output: '--- exit status: 7 ---' },
    { event: 'model', turn: 3 },
    { event: 'tool', name: 'write_file', arguments: '{"path":"Demo.lean","content":"example : True := trivial"}' },
    { event: 'tool_start', name: 'lean_sync', call_id: 'in-progress', arguments: '{"path":"Demo.lean"}' },
  ];
  state.turns = groupTurns(events.map((e, i) => normalizeEvent(i + 1, { ...e, ts_ms: i, attempt: 'lead' })));
  state.events = events.length; post(state);
  const keys = () => [...doc.querySelectorAll<HTMLElement>('.turn-row')].map(r => r.dataset.key);
  function filter(kind: string) {
    const control = doc.querySelector<HTMLSelectElement>('#trace-kind')!;
    control.value = kind; control.dispatchEvent(new dom.window.Event('change'));
  }
  function expand(key: string) { doc.querySelector<HTMLButtonElement>('[data-key="' + key + '"] .turn-summary')!.click(); }
  filter('errors');
  assert.deepEqual(keys(), ['lead#0', 'lead#1', 'lead#2']);
  expand('lead#0'); doc.querySelector<HTMLButtonElement>('.event-row')!.click();
  assert.equal(messages.at(-1).kind, 'raw'); assert.equal(messages.at(-1).seq, 1);
  expand('lead#1'); expand('lead#2');
  const warning = [...doc.querySelectorAll('.tool-row')].filter(r => r.querySelector('.activity-dot.warning'));
  assert.deepEqual(warning.map(r => r.querySelector('.tool-description')?.textContent), ['1/3 succeeded · 1 without a verdict', 'lake build']);
  filter('edits'); assert.deepEqual(keys(), ['lead#3']);
  expand('lead#3');
  assert.equal(doc.querySelector('.activity-dot.running')?.parentElement?.querySelector('.tool-name')?.textContent, 'Check Lean');
  filter('lean'); assert.deepEqual(keys(), ['lead#1', 'lead#3']);
  const search = doc.querySelector<HTMLInputElement>('#search')!;
  search.value = 'DEMO.LEAN'; search.dispatchEvent(new dom.window.Event('input'));
  assert.deepEqual(keys(), ['lead#1', 'lead#3']);
  search.value = 'missing.lean'; search.dispatchEvent(new dom.window.Event('input'));
  assert.deepEqual(keys(), []); assert.equal(doc.getElementById('trace-empty')!.hidden, false);
});

test('keyboard access to the token chart opens the selected model record and its full reply', t => {
  const { dom, post, messages } = harness('trace');
  t.after(() => dom.window.close());
  const state = workbenchState(2), doc = dom.window.document;
  state.turns[1].model.data.usage = undefined;
  post(state);
  // jsdom has no viewport. Record which rendered turn the browser is asked to reveal.
  let scrolled: Element | undefined;
  dom.window.HTMLElement.prototype.scrollIntoView = function () { scrolled = this; };
  const chart = () => doc.querySelectorAll<SVGRectElement>('#activity-map rect')[1];
  const before = messages.length;
  chart().dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Tab' }));
  assert.equal(messages.length, before);
  for (const key of ['Enter', ' ']) {
    chart().dispatchEvent(new dom.window.KeyboardEvent('keydown', { key, cancelable: true }));
    assert.equal(scrolled?.getAttribute('data-key'), state.turns[1].key);
    assert.equal(messages.at(-1).kind, 'answer'); assert.equal(messages.at(-1).seq, state.turns[1].model.seq);
    assert.equal(doc.querySelector('.turn-row.selected .turn-summary')!.getAttribute('aria-expanded'), 'true');
  }
  const requestTab = [...doc.querySelectorAll<HTMLButtonElement>('.detail-tab')].find(b => b.textContent === 'Request')!;
  requestTab.click();
  const request = messages.at(-1);
  assert.equal(request.kind, 'request');
  post({ type: 'detail', runId: state.selected, requestId: request.requestId, seq: request.seq,
    title: 'Model request', text: 'abbreviated request body', truncated: true });
  assert.equal(doc.querySelector('.detail-text')?.textContent, 'abbreviated request body');
  doc.querySelector<HTMLButtonElement>('#inspector-body button')!.click();
  assert.equal(messages.at(-1).type, 'record'); assert.equal(messages.at(-1).seq, request.seq);
  assert.equal(messages.at(-1).runId, state.selected);
});

test('a rejected tool call stays inspectable alongside valid calls and the checked result', t => {
  const { dom, messages, post } = harness('trace');
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const state = workbenchState(0);
  const output = 'ERROR: tool arguments must be a JSON object';
  const events = [
    { event: 'model', turn: 1 },
    { event: 'tool_start', name: 'read_file', call_id: 'bad', arguments: 'null' },
    { event: 'tool', name: 'read_file', call_id: 'bad', arguments: 'null', output, error: true },
    { event: 'tool', name: 'read_file', call_id: 'good', arguments: '{"path":"Demo.lean"}', output: '#check Nat' },
    { event: 'tool', name: 'lean_check', call_id: 'check', output: '[{"command":"#check Nat","success":true}]' },
  ];
  state.turns = groupTurns(events.map((event, i) => normalizeEvent(i + 1, { attempt: 'lead', ts_ms: 1000 + i, ...event })));
  post(state);
  doc.querySelector<HTMLButtonElement>('.turn-summary')!.click();
  const rows = [...doc.querySelectorAll<HTMLButtonElement>('.turn-children .tool-row')];
  assert.deepEqual(rows.map(row => row.querySelector('.tool-name')?.textContent), ['Read file', 'Read file', 'Try Lean commands']);
  assert.ok(rows[0].querySelector('.activity-dot.warning'));
  assert.match(rows[2].textContent!, /1\/1 succeeded/);

  rows[0].click();
  const rejection = messages.at(-1);
  assert.equal(rejection.kind, 'tool');
  assert.equal(rejection.seq, 3);
  assert.deepEqual([...doc.querySelectorAll('#inspector-actions button')].map(button => button.textContent), ['Full record ↗']);
  post({ type: 'detail', runId: state.selected, requestId: rejection.requestId, seq: rejection.seq, title: 'Read file', text: output });
  assert.equal(doc.querySelector('.detail-text')?.textContent, output);

  rows[1].click();
  assert.ok([...doc.querySelectorAll('#inspector-actions button')].some(button => button.textContent === 'Open source ↗'));
  post({ type: 'navigate', tab: 'task' });
  assert.equal(doc.querySelector('.success-heading')?.textContent, 'Proof verification passed.');
});

test('the trace distinguishes a raw Lean reply from a failed command', () => {
  const { dom, post } = harness();
  const state = workbenchState(1), turn = state.turns[0];
  turn.calls = [{ name: 'lean_check', end: { seq: 1, data: { name: 'lean_check', summary: { total: 2, succeeded: 1, failed: 0, unreported: 1 } } } }];
  post(state);
  const doc = dom.window.document;
  (doc.querySelector('.turn-summary') as HTMLButtonElement).click();
  const row = doc.querySelector('.tool-row')!;
  assert.match(row.textContent!, /1\/2 succeeded · 1 without a verdict/);
  assert.equal(row.querySelector('.activity-dot')?.textContent, '·');
  assert.equal(row.querySelector('.warning, .success'), null);
});

test('trace actions identify the run displayed in the editor and a new task clears its records', t => {
  const { dom, messages, post } = harness('trace');
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const state = workbenchState(1);
  state.turns[0].calls[0].end.data.summary.diagnostics = [{ line: 2, severity: 'error', message: 'Unsolved goal' }];
  post(state);
  doc.querySelector<HTMLButtonElement>('.turn-summary')!.click();
  doc.querySelector<HTMLButtonElement>('.tool-row')!.click();
  const detail = messages.at(-1);
  const buttons = Array.from(doc.querySelectorAll<HTMLButtonElement>('#inspector-actions button'));
  for (const button of buttons) button.click();
  assert.deepEqual(messages.slice(-4).map(m => [m.type, m.runId]), ['detail', 'record', 'source', 'problems'].map(type => [type, state.selected]));
  assert.equal(messages.at(-2).file, 'Demo.lean');
  assert.equal(messages.at(-2).line, 2);
  post({ type: 'detail', runId: state.selected, requestId: detail.requestId, seq: detail.seq, title: 'Lean diagnostic', text: 'original run' });
  post({ type: 'state', selected: null, context: state.context, workflows: state.workflows });
  assert.equal(doc.querySelectorAll('.turn-row, #activity-map rect, #inspector-actions button').length, 0);
  assert.equal(doc.getElementById('trace-empty')!.hidden, false);
  assert.equal(doc.getElementById('inspector')!.hidden, true);
  const sent = messages.length;
  for (const id of ['raw-trace', 'show-problems', 'run-log']) doc.getElementById(id)!.click();
  assert.equal(messages.length, sent);
  post(state);
  post({ type: 'detail', runId: state.selected, requestId: detail.requestId, seq: detail.seq, title: 'Old response', text: 'late reply' });
  assert.equal(doc.getElementById('inspector-body')!.textContent, '');
  assert.ok(doc.querySelector('.turn-row'));
});

test('trace navigation can page and export the selected run without losing its agent filter', t => {
  const { dom, messages, post } = harness('trace');
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const state = workbenchState(3);
  post(state);
  const filter = doc.querySelector<HTMLSelectElement>('#agent-filter')!;
  filter.value = state.agents[1].id;
  filter.dispatchEvent(new dom.window.Event('change'));
  assert.deepEqual(structuredClone(messages.at(-1)), {
    type: 'filter', agent: state.agents[1].id, runId: state.selected,
  });

  state.filter = state.agents[1].id;
  state.historical = true;
  post(state);
  assert.equal(filter.value, state.agents[1].id);
  for (const [control, type] of [
    ['previous-page', 'previous'], ['more-turns', 'earlier'], ['return-live', 'live'],
    ['raw-trace', 'raw'], ['run-log', 'log'], ['show-problems', 'problems'],
  ]) {
    const before = messages.length;
    doc.getElementById(control)!.click();
    assert.deepEqual(structuredClone(messages.slice(before)), [{ type, runId: state.selected }], control);
  }
});

test('the dashboard opens an editor or requests review for the visible tab', t => {
  const { dom, messages, post } = harness('task');
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const state = workbenchState(1);
  post(state);
  doc.getElementById('expand-editor')!.click();
  assert.deepEqual(structuredClone(messages.at(-1)), { type: 'openEditor', tab: 'task' });
  doc.querySelector<HTMLButtonElement>('[data-tab="changes"]')!.click();
  assert.equal(doc.getElementById('changes-view')!.hidden, false);
  assert.deepEqual(structuredClone(messages.at(-1)), { type: 'review', runId: state.selected });
  doc.getElementById('load-review')!.click();
  assert.deepEqual(structuredClone(messages.at(-1)), { type: 'review', runId: state.selected });
  doc.getElementById('expand-editor')!.click();
  assert.deepEqual(structuredClone(messages.at(-1)), { type: 'review', runId: state.selected });

  post({ type: 'scopeMismatch', message: 'Choose a proof file in the current project' });
  assert.equal(doc.getElementById('error-banner')!.hidden, false);
  assert.equal(doc.getElementById('error-open-proof')!.hidden, false);
  doc.getElementById('error-open-proof')!.click();
  assert.deepEqual(structuredClone(messages.at(-1)), { type: 'command', command: 'openProofFile' });
  assert.equal(doc.getElementById('error-banner')!.hidden, true);
  post({ type: 'error', message: 'The run is missing' });
  assert.equal(doc.getElementById('error-open-proof')!.hidden, true);
  doc.getElementById('dismiss-error')!.click();
  assert.equal(doc.getElementById('error-banner')!.hidden, true);
});

test('review displays exact clipped counts and offers the full comparison when counting exceeds the limit', t => {
  const { dom, post, messages } = harness('changes');
  t.after(() => dom.window.close());
  const doc = dom.window.document, state = reviewState();
  const file = state.review.selected;
  for (const [rows, expected] of [[0, '+0 −0'], [801, '+801 −0'], [4100, 'Counts unavailable']] as const) {
    Object.assign(file, reviewDiff('', '-- source line\n'.repeat(rows)));
    post(state);
    assert.equal(doc.querySelector('.file-stat')?.textContent, expected);
    assert.equal(doc.getElementById('diff-stats')!.textContent, expected);
    assert.equal(doc.getElementById('diff-note')!.hidden, rows === 0);
  }
  doc.getElementById('full-comparison')!.click();
  assert.equal(messages.at(-1).type, 'openComparison');
  assert.equal(messages.at(-1).reviewId, state.review.id);
});

test('keyboard submission respects composition and sends one task until the host releases it', t => {
  const { dom, messages, post } = harness('task');
  t.after(() => dom.window.close());
  const state = workbenchState(1);
  state.selected = null;
  delete state.run;
  post(state);
  const doc = dom.window.document;
  const prompt = doc.querySelector<HTMLTextAreaElement>('#prompt')!;
  prompt.value = '  Finish the induction  ';
  prompt.dispatchEvent(new dom.window.Event('input'));
  const enter = (options: KeyboardEventInit = {}) =>
    prompt.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', cancelable: true, ...options }));
  assert.equal(enter({ isComposing: true }), true);
  assert.equal(enter({ shiftKey: true }), true);
  assert.equal(messages.filter(m => m.type === 'startTask').length, 0);
  assert.equal(enter(), false);
  enter();
  assert.deepEqual(messages.filter(m => m.type === 'startTask').map(m => m.prompt), ['Finish the induction']);
  post({ type: 'scopeMismatch', message: 'Open the configured proof file.' });
  assert.equal(doc.getElementById('error-text')!.textContent, 'Open the configured proof file.');
  doc.getElementById('error-open-proof')!.click();
  assert.equal(messages.at(-1).command, 'openProofFile');
  assert.equal(doc.getElementById('error-banner')!.hidden, true);
  assert.equal(prompt.value, '  Finish the induction  ');
  enter();
  assert.equal(messages.filter(m => m.type === 'startTask').length, 1);
  post({ type: 'taskReady', requestId: messages.find(m => m.type === 'startTask').requestId });
  enter();
  assert.equal(messages.filter(m => m.type === 'startTask').length, 2);
});

test('reopening a dashboard restores the task draft, workflow and scope without starting it', t => {
  const first = harness('task');
  t.after(() => first.dom.window.close());
  const state = workbenchState(1);
  state.selected = null;
  delete state.run;
  first.post(state);
  const doc = first.dom.window.document;
  const prompt = doc.querySelector<HTMLTextAreaElement>('#prompt')!;
  prompt.value = 'Explain these lines';
  prompt.dispatchEvent(new first.dom.window.Event('input'));
  for (const [id, value] of [['workflow', 'learn'], ['scope', 'selection']]) {
    const select = doc.querySelector<HTMLSelectElement>('#' + id)!;
    select.value = value;
    select.dispatchEvent(new first.dom.window.Event('change'));
  }
  const next = harness('home', first.saved());
  t.after(() => next.dom.window.close());
  next.post(state);
  const restored = next.dom.window.document;
  assert.equal(restored.getElementById('task-view')!.hidden, false);
  assert.equal(restored.querySelector<HTMLTextAreaElement>('#prompt')!.value, 'Explain these lines');
  assert.equal(restored.querySelector<HTMLSelectElement>('#workflow')!.value, 'learn');
  assert.equal(restored.querySelector<HTMLSelectElement>('#scope')!.value, 'selection');
  assert.equal(next.messages.some(m => m.type === 'startTask'), false);
  for (const [runtimeReady, connected, command] of [[false, false, 'setup'], [true, false, 'configureModel']] as const) {
    Object.assign(state.context, { runtimeReady, connected });
    next.post(state);
    restored.querySelector<HTMLButtonElement>('#send-task')!.click();
    assert.equal(next.messages.at(-1).command, command);
    assert.equal(restored.querySelector<HTMLTextAreaElement>('#prompt')!.value, 'Explain these lines');
  }
  assert.equal(next.messages.some(m => m.type === 'startTask'), false);
});

test('selecting history during launch preserves new writing and only the matching reply releases the composer', t => {
  const { dom, post, messages, saved } = harness('task');
  t.after(() => dom.window.close());
  const state = workbenchState(1);
  post(state);
  const doc = dom.window.document;
  const draft = doc.querySelector<HTMLTextAreaElement>('#prompt')!;
  const composer = doc.querySelector<HTMLFormElement>('#composer')!;
  const submit = doc.querySelector<HTMLButtonElement>('#send-task')!;
  const write = (text: string) => { draft.value = text; draft.dispatchEvent(new dom.window.Event('input')); };
  write('Check the induction step');
  composer.requestSubmit();
  const first = messages.at(-1);
  write('Try the base case next');
  state.selected = 'another-saved-run';
  post(state);
  assert.equal(draft.value, 'Try the base case next');
  post({ type: 'error', message: 'A different command failed.' });
  post({ type: 'taskReady', requestId: 'another-dashboard', runId: 'unrelated' });
  assert.equal(submit.disabled, true);
  composer.requestSubmit();
  assert.equal(messages.filter(m => m.type === 'startTask').length, 1);
  post({ type: 'taskReady', requestId: first.requestId, runId: 'started-run' });
  assert.equal(submit.disabled, false);
  assert.equal(saved().draft, 'Try the base case next');
  composer.requestSubmit();
  const second = messages.at(-1);
  assert.notEqual(first.requestId, second.requestId);
  post({ type: 'taskReady', requestId: first.requestId, runId: 'started-run' });
  assert.equal(submit.disabled, true);
  post({ type: 'taskReady', requestId: second.requestId, runId: 'next-run' });
  assert.equal(draft.value, '');
  assert.equal(saved().draft, '');
});
