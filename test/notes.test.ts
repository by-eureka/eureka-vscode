import { test, type TestContext } from 'node:test';
import { createHash } from 'node:crypto';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { collectNotes, notesPrompt, writeNotesInput } from '../src/notes';
import { snapshotProject } from '../src/project';
import { sourceTarget } from '../src/paths';
test('notes batch captures only selected text, preserves originals and prepares new modules privately', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'notes-test-')); t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const notes = path.join(dir, 'notes'), root = path.join(dir, 'project'), template = path.join(dir, 'snapshot');
  await fs.mkdir(notes); await fs.mkdir(root); await fs.mkdir(path.join(notes, '.private'));
  await fs.writeFile(path.join(notes, 'chapter.md'), '# Claim\nFor every n, n + 0 = n.');
  await fs.writeFile(path.join(notes, 'second.tex'), '\\input{/etc/passwd}\n\\begin{theorem}n=n\\end{theorem}');
  await fs.writeFile(path.join(notes, '.private/secret.txt'), 'not selected'); await fs.writeFile(path.join(notes, 'ignored.json'), '{}');
  const plan = await collectNotes([notes], 'Demo/Notes'); assert.equal(plan.sources.length, 2);
  assert.match(plan.sources[1].text, /input/); assert.match(notesPrompt(plan), /every source in order/);
  await fs.writeFile(path.join(root, 'lean-toolchain'), 'leanprover/lean4:v4.35.0\n'); await fs.writeFile(path.join(root, 'lake-manifest.json'), '{"packages":[]}'); await fs.writeFile(path.join(root, 'lakefile.toml'), 'name="demo"\n[[lean_lib]]\nname="Demo"\n');
  const files = plan.sources.map(s => s.output), spec = { files, prepared: false, verification: { challenge_module: 'EurekaVSCode.Challenge', solution_module: 'EurekaVSCode.Solution', theorem_names: ['EurekaVSCode.notesAnchor'], permitted_axioms: [] } };
  await snapshotProject(root, template, spec, files, Object.fromEntries(files.map(f => [f, '-- Pending translation\n']))); await writeNotesInput(template, plan);
  assert.equal(await fs.readFile(path.join(template, plan.sources[1].input), 'utf8'), plan.sources[1].text);
  assert.equal(await fs.stat(path.join(root, 'Demo')).catch(() => null), null);
  assert.match(await fs.readFile(path.join(template, 'EurekaNotesInput/manifest.json'), 'utf8'), /hash/);
  await assert.rejects(collectNotes([notes], '../Escape'));
  await fs.symlink(path.join(notes, 'chapter.md'), path.join(notes, 'link.md'));
  await assert.rejects(collectNotes([path.join(notes, 'link.md')], 'Demo/Notes'));
  assert.equal((await collectNotes([notes], 'Demo/Notes')).sources.length, 2);
  await fs.symlink(notes, path.join(root, 'Demo'));
  await assert.rejects(sourceTarget(root, files[0], true));
});

async function temporaryNotes(t: TestContext) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'eureka-notes-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('the manifest maps duplicate chapter names to distinct modules and hashes the original bytes', async t => {
  const dir = await temporaryNotes(t);
  const template = path.join(dir, 'template'), notes = path.join(dir, 'notes');
  await fs.mkdir(path.join(template, 'EurekaVSCode'), { recursive: true });
  for (const chapter of ['A', 'B']) await fs.mkdir(path.join(notes, chapter), { recursive: true });
  const a = path.join(notes, 'A', 'chapter.MARKDOWN'), b = path.join(notes, 'B', 'chapter.MARKDOWN');
  const originals = [Buffer.from('\ufeff# α\r\nClaim 1'), Buffer.from('# β\nClaim 2')];
  await Promise.all([fs.writeFile(a, originals[0]), fs.writeFile(b, originals[1])]);
  const plan = await collectNotes([b, notes, a], 'Book/Proofs', 'Keep the numbering.');
  assert.deepEqual(plan.sources.map(s => s.output), ['Book/Proofs/Note1_chapter.lean', 'Book/Proofs/Note2_chapter.lean']);
  await writeNotesInput(template, plan);
  const manifest = JSON.parse(await fs.readFile(path.join(template, 'EurekaNotesInput/manifest.json'), 'utf8'));
  assert.equal(manifest.length, 2);
  for (const [i, source] of manifest.entries()) {
    assert.equal(source.input, 'EurekaNotesInput/Source' + (i + 1) + '.markdown');
    assert.equal(source.output, plan.sources[i].output);
    assert.equal(source.hash, createHash('sha256').update(originals[i]).digest('hex'));
    assert.deepEqual(await fs.readFile(path.join(template, source.input)), originals[i]);
  }
});

test('empty folders, unsupported selections and invalid note encodings explain why import stopped', async t => {
  const root = await temporaryNotes(t);
  const other = path.join(root, 'other.json'), note = path.join(root, 'proof.txt');
  await fs.writeFile(other, '{}');
  await assert.rejects(collectNotes([root], 'Notes'), /No Markdown, text, or LaTeX notes/);
  await assert.rejects(collectNotes([other], 'Notes'), /Choose Markdown, plain text, or LaTeX/);
  for (const bytes of [Buffer.from([0xff]), Buffer.from('claim\0proof')]) {
    await fs.writeFile(note, bytes);
    await assert.rejects(collectNotes([note], 'Notes'), /UTF-?8/i);
  }
});

test('overlapping selections count each note once at the 128-file boundary', async t => {
  const root = await temporaryNotes(t);
  const files = Array.from({ length: 128 }, (_, i) => path.join(root, 'note-' + i + '.txt'));
  await Promise.all(files.map(file => fs.writeFile(file, 'a claim')));
  assert.equal((await collectNotes([root, files[0]], 'Notes')).sources.length, 128);
  await fs.writeFile(path.join(root, 'extra.txt'), 'another claim');
  await assert.rejects(collectNotes([root], 'Notes'), /128 note files/);
});

test('UTF-8 imports accept 4 MiB per file and 64 MiB per batch and reject one extra byte', async t => {
  const root = await temporaryNotes(t);
  const chapter = path.join(root, 'chapter-0.tex'), size = 4 * 1024 * 1024;
  await fs.writeFile(chapter, 'α'.repeat(size / 2));
  for (let i = 1; i < 16; i++) await fs.link(chapter, path.join(root, 'chapter-' + i + '.tex'));
  assert.equal((await collectNotes([root], 'Notes')).sources.length, 16);
  const extra = path.join(root, 'extra.txt');
  await fs.writeFile(extra, 'x');
  await assert.rejects(collectNotes([root], 'Notes'), /64 MiB/);
  await fs.truncate(extra, size + 1);
  await assert.rejects(collectNotes([extra], 'Notes'), /4 MiB per file/);
});
