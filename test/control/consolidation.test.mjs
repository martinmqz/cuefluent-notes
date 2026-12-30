import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createControlBridge } from '../../src/client/control-server.mjs';
import { previewConsolidation } from '../../src/control/consolidation.mjs';
import { createDirectNoteTools, DIRECT_NOTE_BYTES } from '../../src/control/direct-notes.mjs';
import { reviewLibrary } from '../../src/control/library-review.mjs';
import { REVIEW_PAGE_BYTES } from '../../src/control/review.mjs';
import { createProject } from '../../src/core/settings.mjs';
import { SOURCE_LOCATOR_LENGTH, createGeneratedNote } from '../../src/notes/index.mjs';
import { hashBytes } from '../../src/storage/files.mjs';
import { initializeStore, readSettings, updateSettings } from '../../src/storage/store.mjs';

const skillVersion = '0.27.0', tool = 'cuefluent_preview_consolidation';
const invalid = { code: 'LIBRARY_REVIEW_ARGUMENT' }, stale = { code: 'LIBRARY_REVIEW_CHANGED' };
const conflict = { code: 'DIRECT_NOTE_CONFLICT' };
const history = '# Trial\n\n## Verification\n<!-- aliases: REL-72 -->\nSam completed the review.\n';
const content = '# Rollout\n\n## Verification\n<!-- aliases: REL-72 -->\nSam completed the [review](history.md#verification).\n';
const summary = 'Preserve the verification decision.';
const source = { type: 'document', ref: 'history.md', locator: 'Verification' };
const generated = body => createGeneratedNote(body, { id: randomUUID(), now: '2026-10-01T00:00:00Z', skillVersion }).toString('utf8');

async function fixture(t, { saving = 'review', single = false } = {}) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cue-consolidate-')));
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  const cwd = path.join(root, 'project'), notes = path.join(root, 'notes');
  await fs.mkdir(cwd); await fs.mkdir(notes);
  const project = createProject({ id: 'demo', root: cwd, saving, destination: single
    ? { kind: 'file', path: path.join(notes, 'history.md') } : { kind: 'directory', path: notes } });
  const store = await initializeStore(path.join(root, 'private'), { schemaVersion: 1, projects: [project] });
  async function write(target, value) {
    const file = path.join(notes, target);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, value);
  }
  await write('history.md', history);
  async function request(scope = {}, target = 'summary.md') {
    const review = { projectId: project.id, ...scope };
    const { snapshot } = await reviewLibrary(store, review, { skillVersion });
    const original = scope.folder ? scope.folder + '/history.md' : 'history.md';
    return { ...review, snapshot, decisions: [{ target: original, action: 'consolidate', destination: target }],
      candidate: { target, content, summary, sources: [source] },
      questions: [{ priority: 'required', query: 'REL-72', expected: { target, section: 1, heading: 'Verification' } }],
      evidence: [{ section: 1, target: original, originalSection: 1, heading: 'Verification',
        claim: 'Sam completed the review.', required: true }] };
  }
  const preview = input => previewConsolidation(store, input, { skillVersion });
  return { root, notes, store, write, request, preview };
}

// Observe every entry but never open SQLite gates through a second descriptor.
async function tree(root) {
  const names = (await fs.readdir(root, { recursive: true })).sort();
  return Promise.all(names.map(async name => {
    const file = path.join(root, name), stat = await fs.lstat(file, { bigint: true });
    const bytes = stat.isFile() && !name.endsWith('.sqlite') ? await fs.readFile(file) : null;
    return [name, stat.ino, stat.size, stat.mtimeNs, bytes];
  }));
}

async function collect(call, input) {
  const pages = [], chunks = new Map();
  let cursor;
  do {
    assert.ok(pages.length < 32, 'preview pagination failed to terminate');
    const page = await call(cursor ? { ...input, cursor } : input);
    assert.equal(page.state, 'previewed');
    assert.equal(page.desktopSearch, 'unchecked');
    assert.equal(page.snapshot, input.snapshot);
    assert.ok(page.proposal);
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= REVIEW_PAGE_BYTES);
    if (pages.length) assert.equal(page.proposal, pages[0].proposal);
    for (const { part, start, end, totalBytes, content: piece } of page.parts) {
      const chunk = chunks.get(part) ?? { totalBytes, text: '' };
      assert.equal(start, Buffer.byteLength(chunk.text));
      assert.equal(totalBytes, chunk.totalBytes);
      assert.ok(end > start && end <= totalBytes);
      chunk.text += piece;
      assert.equal(end, Buffer.byteLength(chunk.text));
      chunks.set(part, chunk);
    }
    pages.push(page);
    cursor = page.next;
  } while (cursor !== null);
  const parts = {};
  for (const [name, { text, totalBytes }] of chunks) {
    assert.equal(Buffer.byteLength(text), totalBytes);
    parts[name] = JSON.parse(text);
  }
  return { pages, parts };
}

for (const saving of ['auto', 'review']) {
  test(`consolidation preview in ${saving} mode preserves the entire directory and private store`, async t => {
    const f = await fixture(t, { saving });
    await f.write('logs/2026.md', '# Activity\n\n## Events\n[Trial](../history.md)\n');
    const input = await f.request({ logs: true }, 'new/summary.md');
    input.candidate.content = content.replace('(history.md', '(../history.md');
    input.candidate.sources = [{ ...source, ref: '../history.md' }];
    const before = await tree(f.root);
    const { pages, parts } = await collect(f.preview, input);
    assert.deepEqual(parts.candidate, input.candidate);
    assert.deepEqual(parts.additions, input.candidate.sources);
    assert.match(parts.visible, /Sam completed the/);
    assert.doesNotMatch(parts.visible, /aliases:|cuefluent/);
    for (const part of ['terms', 'references', 'questions', 'evidence']) assert.ok(parts[part].length);
    assert.equal(pages[0].coverage.logs.inspected, 1);
    assert.deepEqual(await f.preview(input), pages[0]);
    assert.deepEqual(await tree(f.root), before);
  });
}

test('evidence and proposed sources accept the same full locator and reject one extra UTF-16 unit', async t => {
  const f = await fixture(t), input = await f.request();
  const locator = '📍'.repeat(SOURCE_LOCATOR_LENGTH / 2);
  input.evidence[0].locator = locator;
  input.candidate.sources[0] = { ...source, locator };
  const { parts } = await collect(f.preview, input);
  assert.equal(parts.additions[0].locator, locator);
  assert.equal(parts.evidence[0].locator, locator);
  await assert.rejects(f.preview({ ...input, evidence: [{ ...input.evidence[0], locator: locator + 'x' }] }),
    { code: 'LIBRARY_REVIEW_ARGUMENT' });
  await assert.rejects(f.preview({ ...input, candidate: { ...input.candidate, sources: [{ ...source, locator: locator + 'x' }] } }),
    { code: 'NOTE_SOURCE_LOCATOR' });
});

test('completion requires coverage and a checked map, and a missing required section blocks the plan', async t => {
  const f = await fixture(t);
  const log = '# Activity\n\n## Events\nNo changes.\n';
  await f.write('logs/year.md', log);
  const input = await f.request({ logs: true });
  input.candidate = { target: 'summary.md', content: history.replace('Trial', 'Rollout'), summary };
  const { pages, parts } = await collect(f.preview, input);
  assert.equal(pages[0].status, 'needs-review');
  assert.ok(pages[0].terms.coexistenceConflicts > 0);
  assert.equal(pages[0].terms.conflicts, 0);
  const { scenario } = pages[0], bytes = Buffer.byteLength(history + log);
  assert.equal(scenario.onDiskIfSaved, 'create');
  assert.equal(scenario.removed, 1);
  assert.equal(scenario.newSummaries, 1);
  assert.equal(scenario.authoredBytes, Buffer.byteLength(input.candidate.content));
  assert.ok(scenario.estimatedDraftBytes > scenario.authoredBytes);
  assert.deepEqual(scenario.before, { files: 2, sections: 2, bytes });
  assert.deepEqual(scenario.coexistence, { files: 3, sections: 3, bytes: bytes + scenario.estimatedDraftBytes });
  assert.deepEqual(scenario.projected, { files: 2, sections: 2, bytes: Buffer.byteLength(log) + scenario.estimatedDraftBytes });
  assert.deepEqual(parts.evidence, input.evidence);
  assert.deepEqual(parts.questions, input.questions);
  assert.equal(parts.references.find(row => row.kind === 'evidence').status, 'verified');
  const query = parts.terms.find(row => row.kind === 'question');
  assert.equal(query.intended, true);
  assert.deepEqual(query.owners, { before: 1, coexistence: 2, projected: 1 });
  const distinct = { ...input, decisions: [{ ...input.decisions[0], retain: true }],
    candidate: { ...input.candidate, content: '# Rollout\n\n## Next steps\nSam completed the review.\n' },
    questions: [{ query: 'Next steps', priority: 'required',
      expected: { target: 'summary.md', section: 1, heading: 'Next steps' } }] };
  assert.equal((await f.preview(distinct)).status, 'complete');
  for (const key of ['questions', 'evidence']) {
    const partial = { ...distinct };
    delete partial[key];
    assert.equal((await f.preview(partial)).status, 'needs-review');
  }
  const noLogs = await f.request();
  assert.equal((await f.preview({ ...noLogs, candidate: distinct.candidate, decisions: distinct.decisions,
    questions: distinct.questions })).status, 'needs-review');
  const retained = await f.preview({ ...input, decisions: [{ ...input.decisions[0], retain: true }] });
  assert.equal(retained.status, 'needs-review');
  assert.equal(retained.scenario.removed, 0);
  assert.deepEqual(retained.scenario.coexistence, retained.scenario.projected);
  const evidence = [{ ...input.evidence[0], originalSection: 2 }];
  assert.equal((await f.preview({ ...input, evidence })).status, 'blocked');
});

test('an incoming whole-note citation requires review when only a later decision changes', async t => {
  const f = await fixture(t);
  const target = 'summary.md';
  const original = '# Rollout\n\n## Overview\nSam completed the review.\n\n## Decision\nApproved.\n';
  await f.write(target, original);
  await f.write('logs/year.md', '# Activity\n\n## Events\nNo changes.\n');
  await f.write('guide.md', createGeneratedNote('# Guide\n\n## Release\nSee the rollout.\n', {
    id: randomUUID(), now: '2026-10-01T00:00:00Z', skillVersion,
    metadata: { sources: [{ type: 'document', ref: target }] },
  }));
  const input = await f.request({ logs: true }, target);
  input.decisions[0].retain = true;
  input.questions = [{ query: 'Overview', priority: 'control', expected: { target, section: 1, heading: 'Overview' } }];
  input.candidate = { target, content: original, expectedHash: hashBytes(original), summary };
  assert.equal((await f.preview(input)).status, 'complete');
  input.candidate.content = original.replace('Approved.', 'Rejected.');
  const page = await f.preview(input);
  assert.equal(page.terms.needsReview, false);
  assert.equal(page.references.incoming.retargeted, 1);
  assert.equal(page.status, 'needs-review');
});

test('protects table structure and struck-out decisions even when the same words remain', async t => {
  const f = await fixture(t);
  for (const [before, after] of [
    ['~~Approved~~', 'Approved'],
    ['| Owner | Approver |\n| --- | --- |\n| Sam | Lee |', '| Owner | Approver |\n| --- | --- |\n| Sam Lee | |'],
  ]) {
    const markdown = text => history.replace('Sam completed the review.', text);
    await f.write('history.md', markdown(before));
    const input = await f.request();
    input.candidate.content = markdown(after);
    const { parts } = await collect(f.preview, input);
    const question = parts.terms.find(row => row.kind === 'question');
    assert.equal(question.answerChanged, true);
    assert.equal(question.needsReview, true);
  }
});

test('reserves transport space for a continuation before scanning the notes', async t => {
  const f = await fixture(t), input = await f.request();
  input.evidence = Array.from({ length: 256 }, () => ({ ...input.evidence[0], claim: '界'.repeat(1300) }));
  const padding = 1024 * 1024 - 500 - Buffer.byteLength(JSON.stringify(input));
  input.candidate.content += 'a'.repeat(padding);
  assert.equal(Buffer.byteLength(JSON.stringify(input)), 1024 * 1024 - 500);
  await assert.rejects(f.preview(input), { code: 'CONTROL_REQUEST_LIMIT' });
});

test('a candidate can check approved archive citations without bringing their terms into search', async t => {
  const f = await fixture(t, { saving: 'auto' });
  const archive = { folder: 'archive', targets: ['team/old.md'] };
  const ref = '../../archive/team/old.md';
  await f.write('../archive/team/old.md', '# Hidden original\n\n## Result\n<!-- aliases: OnlyInArchive -->\nOriginal finding.\n');
  await f.write('guides/history.md', history);
  const input = await f.request({ archive, folder: 'guides' }, 'guides/summary.md');
  input.candidate.content = content.replace('history.md#verification', ref + '#result');
  input.candidate.sources = [{ type: 'document', ref }];
  const before = await tree(f.root);
  const { pages, parts } = await collect(f.preview, input);
  assert.equal(pages[0].coverage.archive.inspected, 1);
  assert.equal(pages[0].references.outgoing.after.archived, 2);
  assert.equal(pages[0].references.outgoing.after.unresolved, 0);
  assert.deepEqual(parts.references.filter(item => item.kind === 'reference').map(item => item.after.archiveIndex), [0, 0]);
  assert.doesNotMatch(JSON.stringify(pages), /Hidden original|OnlyInArchive|Original finding/);
  assert.deepEqual(await tree(f.root), before);
  const { archive: omitted, ...noPermission } = input;
  await assert.rejects(f.preview(noPermission), stale);
  const changed = { ...input, candidate: { ...input.candidate, content: input.candidate.content.replace('#result', '#absent') } };
  const bad = await collect(f.preview, changed);
  assert.equal(bad.pages[0].references.outgoing.after.archived, 1);
  assert.equal(bad.parts.references.find(item => item.reference === 'link').after.reason, 'missing-heading');
  assert.equal(bad.pages[0].status, 'needs-review');
  await f.write('../archive/team/old.md', history);
  await assert.rejects(f.preview(input), stale);
});

test('an unavailable project keeps archive evidence unchecked in a preview until a fresh review', async t => {
  const f = await fixture(t);
  const { value, hash } = await readSettings(f.store);
  const root = path.join(f.root, 'second'), other = path.join(root, 'notes');
  await fs.mkdir(root);
  const second = createProject({ id: 'second', root, destination: { kind: 'directory', path: other } });
  await updateSettings(f.store, { ...value, projects: [...value.projects, second] }, { expectedHash: hash });
  await f.write('../archive/trial.md', history);
  await fs.symlink(path.join(f.root, 'archive'), other, 'junction');
  const archive = { folder: 'archive', targets: ['trial.md'] };
  const input = await f.request({ archive });
  input.candidate.content = content.replace('history.md', '../archive/trial.md');
  const preview = await f.preview(input);
  assert.equal(preview.status, 'needs-review');
  assert.deepEqual(preview.coverage.archive.reasons, ['other-destination-unverified']);
  assert.equal(preview.references.outgoing.after.unchecked, 1);
  assert.equal(preview.references.outgoing.after.archived, 0);
  await fs.unlink(other);
  await fs.mkdir(other);
  await assert.rejects(f.preview(input), stale);
  const fresh = await f.request({ archive });
  const verified = await f.preview({ ...fresh, candidate: input.candidate });
  assert.equal(verified.references.outgoing.after.archived, 1);
});

test('escaped Unicode pages preserve the proposal and bind each continuation to the entire request', async t => {
  const f = await fixture(t);
  const input = await f.request({ logs: true });
  input.candidate.content += ('Review "🧭" and café.\n'.repeat(2300));
  const { pages, parts } = await collect(f.preview, input);
  assert.ok(pages.length > 1);
  assert.deepEqual(parts.candidate, input.candidate);
  assert.equal(parts.visible, input.candidate.content.replace('<!-- aliases: REL-72 -->\n', ''));
  const cursor = pages[0].next;
  const shifted = cursor.replace(/\d+$/, offset => String(Number(offset) + 1));
  await assert.rejects(f.preview({ ...input, cursor: shifted }), stale);
  await assert.rejects(previewConsolidation(f.store, { ...input, cursor }, { skillVersion: '0.27.1' }), stale);
  for (const change of [
    { candidate: { ...input.candidate, summary: 'Changed.' } },
    { candidate: { ...input.candidate, content: content + 'Changed.' } },
    { candidate: { ...input.candidate, sources: [{ ...source, locator: 'Other' }] } },
    { candidate: { ...input.candidate, sources: [source, source] } },
    { decisions: [{ ...input.decisions[0], retain: true }] },
    { questions: [{ ...input.questions[0], query: 'REL-73' }] },
    { evidence: [{ ...input.evidence[0], claim: 'Another claim.' }] },
    { logs: false },
  ]) await assert.rejects(f.preview({ ...input, ...change, cursor }), stale);
  await f.write('history.md', history.replace('Sam', 'Lee'));
  await assert.rejects(f.preview({ ...input, cursor }), stale);
  await assert.rejects(f.preview(input), stale);
});

test('new and changed targets invalidate the snapshot, and an edit must match the inspected hash', async t => {
  const f = await fixture(t);
  const fresh = await f.request();
  const original = generated(content);
  await f.write('summary.md', original);
  await assert.rejects(f.preview(fresh), stale);
  const edit = await f.request();
  await assert.rejects(f.preview(edit), conflict);
  await assert.rejects(f.preview({ ...edit, candidate: { ...edit.candidate, expectedHash: 'a'.repeat(64) } }), conflict);
  edit.candidate.expectedHash = hashBytes(original);
  const same = await f.preview({ ...edit, candidate: { ...edit.candidate, sources: [] } });
  assert.equal(same.scenario.onDiskIfSaved, 'unchanged');
  assert.equal(same.scenario.estimatedDraftBytes, Buffer.byteLength(original));
  assert.deepEqual(same.scenario.coexistence, same.scenario.before);
  edit.candidate.content += '\n## Follow-up\nMore evidence.\n';
  const { pages, parts } = await collect(f.preview, edit);
  const { scenario } = pages[0];
  assert.equal(scenario.onDiskIfSaved, 'edit');
  assert.equal(scenario.newSummaries, 0);
  assert.deepEqual(scenario.before, { files: 2, sections: 2, bytes: Buffer.byteLength(history + original) });
  assert.deepEqual(scenario.coexistence, { files: 2, sections: 3, bytes: Buffer.byteLength(history) + scenario.estimatedDraftBytes });
  assert.deepEqual(scenario.projected, { files: 1, sections: 2, bytes: scenario.estimatedDraftBytes });
  assert.equal(parts.candidate.expectedHash, edit.candidate.expectedHash);
  assert.equal(await fs.readFile(path.join(f.notes, 'summary.md'), 'utf8'), original);
  await f.write('summary.md', original.replace('Sam', 'Lee'));
  await assert.rejects(f.preview(edit), stale);
});

test('independent detail pages preserve every alias, repeated link and deduplicated addition', async t => {
  const f = await fixture(t), input = await f.request();
  const aliases = Array.from({ length: 180 }, (_, index) => 'Release ' + index);
  const links = '[Evidence](history.md#verification)\n'.repeat(300);
  input.candidate.content = content.replace('REL-72', ['REL-72', ...aliases].join(', ')) + links;
  input.candidate.sources = [source, source];
  const { pages, parts } = await collect(f.preview, input);
  for (const key of ['terms', 'references']) {
    assert.ok(pages.flatMap(page => page.parts).filter(part => part.part === key).length > 1);
  }
  assert.deepEqual(parts.candidate.sources, [source, source]);
  assert.deepEqual(parts.additions, [source]);
  assert.deepEqual(parts.terms.filter(row => row.field === 'alias' && row.change === 'added').map(row => row.literal), aliases);
  assert.equal(parts.references.filter(row => row.reference === 'link').length, 301);
  assert.equal(pages[0].references.outgoing.after.resolved, 302);
  assert.equal(pages[0].terms.partial, false);
  assert.equal(pages[0].references.partial, false);
});

test('a file created during the scan cannot become an implicit update', async t => {
  const f = await fixture(t), input = await f.request();
  const open = fs.opendir;
  let created = false;
  t.mock.method(fs, 'opendir', async (directory, ...rest) => {
    const entries = await open(directory, ...rest);
    if (created || directory !== f.notes) return entries;
    return (async function* () {
      yield* entries;
      await f.write('summary.md', history);
      created = true;
    })();
  });
  await assert.rejects(f.preview(input), error => ['LIBRARY_REVIEW_CHANGED', 'WORKSPACE_NOTE_UNREAD'].includes(error.code));
  assert.equal(created, true);
  assert.equal(await fs.readFile(path.join(f.notes, 'summary.md'), 'utf8'), history);
});

test('a contributor edited after the scan while validating the draft invalidates the result', async t => {
  const f = await fixture(t), input = await f.request();
  const open = fs.opendir;
  let passes = 0;
  t.mock.method(fs, 'opendir', async (directory, ...rest) => {
    if (directory === f.notes && ++passes === 2) await f.write('history.md', history.replace('Sam', 'Lee'));
    return open(directory, ...rest);
  });
  await assert.rejects(f.preview(input), stale);
  assert.ok(passes >= 2);
});

test('a settings change invalidates review scope before any destination scan', async t => {
  const f = await fixture(t), input = await f.request();
  const { value, hash } = await readSettings(f.store);
  await updateSettings(f.store, { ...value, projects: [{ ...value.projects[0], saving: 'auto' }] }, { expectedHash: hash });
  const open = fs.opendir;
  t.mock.method(fs, 'opendir', (directory, ...rest) => {
    assert.ok(!directory.startsWith(f.notes), 'a settings mismatch must be rejected before scanning notes');
    return open(directory, ...rest);
  });
  await assert.rejects(f.preview(input), stale);
});

test('an unrelated pending review remains private and unchanged during a preview', async t => {
  const f = await fixture(t);
  const tools = createDirectNoteTools({ client: 'claude', store: f.store, skillVersion });
  const pending = await tools.call('cuefluent_create_note', { projectId: 'demo', target: 'other.md', requestId: randomUUID(),
    content: '# Other\n\n## Decision\nUnrelated pending review.\n', summary: 'Other.' });
  assert.equal(pending.state, 'review');
  const input = await f.request();
  const before = await tree(f.root);
  const preview = await collect(f.preview, input);
  assert.doesNotMatch(JSON.stringify(preview), /Unrelated pending review|other\.md/);
  assert.deepEqual(await tree(f.root), before);
  const after = await tools.call('cuefluent_review_note', { projectId: 'demo', runId: pending.runId });
  assert.equal(after.revision, pending.revision);
});

test('dependency reads never make an existing target editable or expose unrelated notes or log text', async t => {
  const f = await fixture(t);
  const other = '# Private guide\n\n## Hidden title\n<!-- aliases: REL-72 -->\n[Trial](history.md)\n';
  await f.write('unlisted.md', other);
  await f.write('logs/year.md', '# Protected history\n\n## Journal\n[Entry](../history.md)\n');
  const scope = { targets: ['history.md'], dependencies: true, logs: true };
  const input = await f.request(scope);
  const { pages, parts } = await collect(f.preview, input);
  assert.equal(pages[0].coverage.dependencies.inspected, 2);
  assert.equal(pages[0].references.logReferences, 1);
  assert.equal(parts.terms.find(row => row.kind === 'question').owners.projected, 2);
  assert.doesNotMatch(JSON.stringify({ pages, parts }), /unlisted|Private guide|Hidden title|Protected history|year\.md|Journal/);
  const expected = { ...input.questions[0].expected, target: 'unlisted.md' };
  await assert.rejects(f.preview({ ...input, questions: [{ ...input.questions[0], expected }] }), invalid);
  await assert.rejects(f.preview({ ...input, evidence: [{ ...input.evidence[0], target: 'unlisted.md' }] }), invalid);
  const edit = await f.request(scope, 'unlisted.md');
  edit.candidate.expectedHash = hashBytes(other);
  await assert.rejects(f.preview(edit), invalid);
  await assert.rejects(f.preview(await f.request({ targets: ['history.md'] }, 'unlisted.md')), invalid);
  await assert.rejects(f.preview(await f.request({ targets: ['history.md'] }, 'not-inspected.md')), invalid);
});

test('a complete folder scan proves absence only inside the selected folder', async t => {
  const f = await fixture(t);
  await f.write('docs/history.md', history);
  const input = await f.request({ folder: 'docs' }, 'docs/summary.md');
  const page = await f.preview(input);
  assert.equal(page.status, 'needs-review');
  assert.equal(page.coverage.dependencies.state, 'out-of-scope');
  assert.equal(page.scenario.onDiskIfSaved, 'create');
  await assert.rejects(f.preview(await f.request({ folder: 'docs' })), invalid);
});

test('directory-only preview refuses aliases of an existing path, mixed plans and mutation arguments', async t => {
  const f = await fixture(t);
  await f.write('other.md', history);
  const input = await f.request();
  const [choice] = input.decisions;
  for (const destination of ['.git/file.md', 'logs/2026.md', 'history.md', 'HISTORY.md', 'OTHER.md', 'other.md/file.md']) {
    const candidate = { ...input.candidate, target: destination };
    await assert.rejects(f.preview({ ...input, candidate, decisions: [{ ...choice, destination }] }), invalid);
  }
  for (const fields of [
    { decisions: [] }, { decisions: [{ ...choice, destination: 'elsewhere.md' }] },
    { decisions: [choice, { target: 'other.md', action: 'archive-candidate' }] },
    { decisions: [choice, { ...choice, target: 'other.md', destination: 'two.md' }] },
    { save: true }, { requestId: randomUUID() }, { questions: [{ ...input.questions[0], expected: { section: 0 } }] },
  ]) await assert.rejects(f.preview({ ...input, ...fields }), invalid);
  const trap = () => assert.fail('preview must not invoke accessors');
  const questions = Object.defineProperty([], '0', { enumerable: true, get: trap });
  await assert.rejects(f.preview({ ...input, questions }), invalid);
  const single = await fixture(t, { single: true });
  await assert.rejects(single.preview(await single.request()), invalid);
});

test('preview applies direct writer limits, including UTF-8 byte counts and existing aliases', async t => {
  const f = await fixture(t, { saving: 'auto' });
  await f.write('summary.md', content);
  const input = await f.request();
  const original = { ...input.candidate, expectedHash: hashBytes(content), sources: [] };
  const create = await f.request({}, 'new.md');
  const before = await tree(f.root);
  await assert.rejects(f.preview({ ...create, candidate: { ...create.candidate, expectedHash: hashBytes(content) } }), conflict);
  await assert.rejects(f.preview({ ...input, candidate: { ...original, sources: [source] } }), { code: 'NOTE_SOURCES_UNSUPPORTED' });
  await assert.rejects(f.preview({ ...input, candidate: { ...original, content: content.replace('REL-72', 'REL-73') } }),
    { code: 'NOTE_ALIASES_CHANGED' });
  const bad = [
    [{ content: generated(content) }, 'LIBRARY_REVIEW_ARGUMENT'],
    [{ content: '<!-- cuefluent\n{schema_version: 1}\n-->\n' + content }, 'LIBRARY_REVIEW_ARGUMENT'],
    [{ sources: [{ ...source, ref: '~/private/document' }] }, 'NOTE_SOURCE_REFERENCE'],
    [{ content: content + '<!-- hidden -->\n' }, 'NOTE_COMMENT_ADDED'],
    [{ content: content + '界'.repeat(DIRECT_NOTE_BYTES / 2) }, 'DIRECT_NOTE_CONTENT_LIMIT'],
  ];
  for (const [change, code] of bad) {
    await assert.rejects(f.preview({ ...create, candidate: { ...create.candidate, ...change } }), { code });
  }
  assert.deepEqual(await tree(f.root), before);
});

test('both MCP hosts offer a read-only preview, including safe handling of a missing private store', async t => {
  const f = await fixture(t);
  const input = await f.request();
  const expected = await f.preview(input);
  const forbidden = () => assert.fail('preview must not use a chat or worker capability');
  for (const client of ['codex', 'claude']) {
    const options = { client, skillVersion, launchProcessing: forbidden };
    const directNotes = createDirectNoteTools({ ...options, store: f.store });
    assert.equal(directNotes.tools.find(entry => entry.name === tool).annotations.readOnlyHint, true);
    const bridge = createControlBridge({ client, directNotes, codexAdapter: { bindCommand: forbidden },
      executeInvocation: forbidden, readInvocation: forbidden });
    const protocol = bridge.protocol({ version: skillVersion });
    await protocol({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: {} } });
    await protocol({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const call = async (id, args) => (await protocol({ jsonrpc: '2.0', id, method: 'tools/call',
      params: { name: tool, arguments: args } })).result;
    const result = await call(2, input);
    assert.equal(result.isError, false);
    assert.deepEqual(result.structuredContent, expected);
    assert.deepEqual(JSON.parse(result.content[0].text), expected);
    assert.equal((await call(3, { ...input, process: true })).isError, true);
    const absent = createDirectNoteTools({ ...options, store: null });
    assert.equal((await absent.call(tool, input)).state, 'unconfigured');
  }
});
