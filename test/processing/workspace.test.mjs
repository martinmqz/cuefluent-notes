import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { openNoteWorkspace, NOTE_WORKSPACE_TOOLS, WORKSPACE_LIMITS } from '../../src/processing/workspace.mjs';
import { createProject } from '../../src/core/settings.mjs';
import { SOURCE_LOCATOR_LENGTH, createGeneratedNote, inspectMetadata } from '../../src/notes/index.mjs';
import { createAnnualLog, appendLogEntry, queryLogEntries } from '../../src/logs/index.mjs';

const runId = '12345678-1234-4123-8123-123456789abc', now = '2026-10-22T01:00:00Z', skillVersion = '0.16.0-dev.0';
const body = '# Synthetic topic\n\n## Answer\n\nUseful original content.\n';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
async function fixture(t, options = {}) {
  const temporary = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'cuefluent-workspace-'));
  t.after(() => fs.rm(temporary, { recursive: true, force: true }));
  const root = path.join(temporary, 'notes'); await fs.mkdir(root);
  const project = createProject({ id: 'synthetic', root: path.join(temporary, 'project'), destination: options.file ? { kind: 'file', path: path.join(root, 'chosen.md') } : { kind: 'directory', path: root } });
  const open = extra => openNoteWorkspace({ project, runId, skillVersion, now, ...extra });
  return { temporary, root, project, open };
}
const finish = async workspace => { await workspace.finish_drafting({ outcome: 'drafted' }); return workspace.manifest(); };

test('draft workspaces reject malformed SemVer and retain valid build metadata without imposing a new version length limit', async t => {
  const f = await fixture(t);
  for (const skillVersion of ['0.16.0-01', '0.16.0-.', '0.16.0-dev..1', '0.16.0+build..1', '01.16.0']) {
    await assert.rejects(f.open({ skillVersion }), { code: 'WORKSPACE_CONTEXT_INVALID' });
    assert.deepEqual(await fs.readdir(f.root), []);
  }
  for (const skillVersion of ['0.16.0-01a+001.build-0', `0.16.0-${'x'.repeat(300)}`]) {
    const workspace = await f.open({ skillVersion });
    await workspace.draft_note({ target: 'new.md', content: body, summary: 'Add synthetic answer' });
    const metadata = inspectMetadata((await finish(workspace)).drafts[0].bytes);
    assert.equal(metadata.value.generation.skill_version, skillVersion);
    assert.deepEqual(await fs.readdir(f.root), []);
  }
});

test('new note drafts stay private, receive fresh metadata, retain existing parent binding, and return independent manifest bytes', async t => {
  const f = await fixture(t), workspace = await f.open();
  await assert.rejects(workspace.manifest(), { code: 'WORKSPACE_NOT_FINISHED' });
  const result = await workspace.draft_note({ target: 'knowledge-base/new.md', content: body, summary: 'Add synthetic answer', heading: 'Answer' });
  assert.equal(result.expectedHash, null); assert(!JSON.stringify(result).includes(body));
  assert.deepEqual(await fs.readdir(f.root), []);
  const manifest = await finish(workspace), draft = manifest.drafts[0];
  assert.equal(draft.target, path.join(f.root, 'knowledge-base', 'new.md')); assert.equal(draft.hash, hash(draft.bytes));
  assert.equal(draft.binding.root, f.root); assert.equal(draft.binding.parent.at(-1).path, f.root);
  assert(draft.binding.parent.every(parent => typeof parent.device === 'string' && typeof parent.inode === 'string'));
  const metadata = inspectMetadata(draft.bytes);
  assert.equal(metadata.status, 'supported'); assert.equal(metadata.value.generation.skill_version, skillVersion); assert.equal(metadata.value.sources, undefined);
  draft.bytes.fill(0); assert.equal(hash((await workspace.manifest()).drafts[0].bytes), draft.hash);
  await assert.rejects(workspace.draft_note({ target: 'other.md', content: body, summary: 'Other' }), { code: 'WORKSPACE_FINISHED' });
});

test('workspace document sources stay in private metadata for new notes and source-only updates', async t => {
  const f = await fixture(t), sources = [{ type: 'document', ref: 'Synthetic meeting', locator: '00:48–04:58' }];
  const workspace = await f.open();
  await workspace.draft_note({ target: 'new.md', content: body, summary: 'Record meeting', sources });
  const created = (await finish(workspace)).drafts[0];
  assert.deepEqual(inspectMetadata(created.bytes).value.sources, sources); assert.ok(created.bytes.toString().endsWith(body));
  assert.equal(created.hash, hash(created.bytes)); assert.deepEqual(await fs.readdir(f.root), []);
  await fs.writeFile(path.join(f.root, 'existing.md'), created.bytes);
  const update = await f.open(); await update.read_note({ target: 'existing.md' });
  const addition = { type: 'document', ref: 'Synthetic design', locator: 'Badge proposal '.padEnd(SOURCE_LOCATOR_LENGTH, 'é') };
  const receipt = await update.draft_note({ target: 'existing.md', content: body, summary: 'Retain inspected design source', sources: [addition] });
  assert.equal(receipt.changed, true);
  const revised = (await finish(update)).drafts[0];
  assert.equal(revised.expectedHash, created.hash); assert.notEqual(revised.hash, created.hash);
  assert.deepEqual(inspectMetadata(revised.bytes).value.sources, [...sources, addition]);
  assert.ok((await fs.readFile(path.join(f.root, 'existing.md'))).equals(created.bytes));
});

test('a queued exact edit can cite a transcript after 128 sources without reading the whole note', async t => {
  const f = await fixture(t), target = 'story.md';
  const sources = Array.from({ length: 128 }, (_, index) => ({ type: 'document', ref: `Document ${index}` }));
  const transcript = { type: 'document', ref: 'Follow-up transcript' };
  const large = body + 'Additional retained detail.\n'.repeat(3000);
  const original = createGeneratedNote(large, { now, skillVersion, metadata: { sources } });
  await fs.writeFile(path.join(f.root, target), original);
  const workspace = await f.open();
  const range = await workspace.read_note({ target, start: inspectMetadata(original).end, maxBytes: 128 });
  assert.match(range.content, /Useful original content/);
  await workspace.draft_note({ target, edits: [{ oldText: 'Useful original content.', newText: 'Revised content.' }],
    sources: [transcript], summary: 'Record follow-up' });
  const [draft] = (await finish(workspace)).drafts;
  assert.deepEqual(inspectMetadata(draft.bytes).value.sources, [...sources, transcript]);
  assert.ok(draft.bytes.toString().endsWith(large.replace('Useful original content.', 'Revised content.')));
  assert.deepEqual(await fs.readFile(path.join(f.root, target)), original);
});

test('workspace refuses invalid or unsupported source additions without dropping them or admitting a draft', async t => {
  const f = await fixture(t), workspace = await f.open(), source = { type: 'document', ref: 'Synthetic source' };
  const request = { target: 'new.md', content: body, summary: 'Record meeting' };
  for (const sources of [null, [{ type: 'session', client: 'codex', session_id: 'invented', unit_id: 'invented', revision: 'a'.repeat(64) }]]) {
    await assert.rejects(workspace.draft_note({ ...request, sources }), { code: 'NOTE_SOURCE_ARGUMENT' });
  }
  for (const [code, extra] of [['NOTE_SOURCE_FIELD', { source_hash: `sha256:${'a'.repeat(64)}` }], ['NOTE_SOURCE_FIELD', { session_id: 'invented' }],
    ['NOTE_SOURCE_REFERENCE', { ref: '/synthetic/private/capture.png' }], ['NOTE_SOURCE_LOCATOR', { locator: 'x'.repeat(SOURCE_LOCATOR_LENGTH + 1) }]]) {
    await assert.rejects(workspace.draft_note({ ...request, sources: [{ ...source, ...extra }] }), { code });
  }
  await fs.writeFile(path.join(f.root, 'plain.md'), body); await workspace.read_note({ target: 'plain.md' });
  await assert.rejects(workspace.draft_note({ ...request, target: 'plain.md', sources: [source] }), { code: 'NOTE_SOURCES_UNSUPPORTED' });
  await workspace.finish_drafting({ outcome: 'nothing-useful' }); assert.deepEqual((await workspace.manifest()).drafts, []);
  assert.equal(await fs.readFile(path.join(f.root, 'plain.md'), 'utf8'), body);
});

test('workspace drafts add no hidden comment and keep or remove the ones a note already has', async t => {
  const f = await fixture(t), workspace = await f.open();
  const commented = `${body}\n<!-- Evidence: captured earlier -->\n`;
  await assert.rejects(workspace.draft_note({ target: 'new.md', content: commented, summary: 'Record topic' }), { code: 'NOTE_COMMENT_ADDED' });
  const original = createGeneratedNote(commented, { id: 'existing', now, skillVersion });
  await fs.writeFile(path.join(f.root, 'existing.md'), original); await workspace.read_note({ target: 'existing.md' });
  const kept = commented.replace('original', 'revised'), request = { target: 'existing.md', summary: 'Revise topic' };
  for (const content of [`${kept}\n<!-- Another remark -->\n`, `${kept}\n<!-- Evidence: captured earlier -->\n`, kept.replace('captured earlier', 'captured later')]) {
    await assert.rejects(workspace.draft_note({ ...request, content }), { code: 'NOTE_COMMENT_ADDED' });
  }
  await assert.rejects(workspace.draft_note({ ...request, edits: [{ oldText: 'Useful original content.', newText: 'Useful content. <!-- inline remark -->' }] }), { code: 'NOTE_COMMENT_ADDED' });
  const retained = await workspace.draft_note({ ...request, content: kept });
  assert.equal(retained.changed, true); assert.deepEqual(retained.warnings, ['html-comment']);
  const removed = await workspace.draft_note({ ...request, content: body.replace('original', 'revised'), summary: 'Remove bookkeeping' });
  assert.equal(removed.changed, true); assert.deepEqual(removed.warnings, []);
  const drafts = (await finish(workspace)).drafts;
  assert.deepEqual(drafts.map(draft => path.basename(draft.target)), ['existing.md']);
  assert.ok(drafts[0].bytes.toString().endsWith(body.replace('original', 'revised')));
  assert.ok((await fs.readFile(path.join(f.root, 'existing.md'))).equals(original));
});

test('repeated source submissions use the cumulative budget without replacing the last accepted draft on refusal', async t => {
  const f = await fixture(t), workspace = await f.open({ limits: { draftBytes: 2048 } });
  const sources = [{ type: 'document', ref: `Synthetic ${'x'.repeat(800)}` }];
  const request = { target: 'new.md', content: body, summary: 'Keep useful content', sources };
  const first = await workspace.draft_note(request);
  const second = await workspace.draft_note({ ...request, content: body.replace('original', 'revised') });
  await assert.rejects(workspace.draft_note(request), { code: 'WORKSPACE_DRAFT_LIMIT' });
  const draft = (await finish(workspace)).drafts[0];
  assert.notEqual(first.hash, second.hash); assert.equal(draft.hash, second.hash);
  assert.deepEqual(inspectMetadata(draft.bytes).value.sources, sources);
  assert.ok(draft.bytes.toString().endsWith(body.replace('original', 'revised')));
  assert.deepEqual(await fs.readdir(f.root), []);
});

test('read versions and expected hashes remain pinned after manual file changes and model drafts', async t => {
  const f = await fixture(t), file = path.join(f.root, 'existing.md'); await fs.writeFile(file, body);
  const workspace = await f.open(), first = await workspace.read_note({ target: 'existing.md' });
  await fs.writeFile(file, body.replace('original', 'manual edit'));
  const again = await workspace.read_note({ target: 'existing.md' }); assert.equal(again.content, first.content); assert.equal(again.hash, first.hash);
  await workspace.draft_note({ target: 'existing.md', edits: [{ oldText: 'original', newText: 'drafted' }], summary: 'Update answer' });
  await fs.writeFile(file, 'Another manual edit');
  const manifest = await finish(workspace), draft = manifest.drafts[0];
  assert.equal(draft.expectedHash, hash(body)); assert.equal(draft.bytes.toString(), body.replace('original', 'drafted'));
  assert.equal(await fs.readFile(file, 'utf8'), 'Another manual edit');
});

test('unread existing files conflict, absent versions remain absent, and duplicate portable target spellings fail', async t => {
  const f = await fixture(t), file = path.join(f.root, 'existing.md'); await fs.writeFile(file, body);
  const workspace = await f.open();
  await assert.rejects(workspace.draft_note({ target: file, content: body, summary: 'Overwrite unread' }), { code: 'WORKSPACE_NOTE_UNREAD' });
  assert.equal((await workspace.read_note({ target: 'new.md' })).exists, false);
  await fs.writeFile(path.join(f.root, 'new.md'), 'Concurrent newly created note');
  await workspace.draft_note({ target: 'new.md', content: body, summary: 'Create from pinned absence' });
  await assert.rejects(workspace.read_note({ target: 'NEW.md' }), { code: 'WORKSPACE_TARGET_ALIAS' });
  assert.equal((await finish(workspace)).drafts[0].expectedHash, null);
});

test('small exact edits preserve a large existing note without model-visible full content or private truncation', async t => {
  const f = await fixture(t), large = body + '\n' + ('A useful retained paragraph. '.repeat(100) + '\n\n').repeat(100);
  await fs.writeFile(path.join(f.root, 'large.md'), large);
  const workspace = await f.open(), read = await workspace.read_note({ target: 'large.md', maxBytes: 80 });
  assert.equal(read.totalBytes, Buffer.byteLength(large)); assert(read.content.length <= 80); assert(read.next !== null);
  const result = await workspace.draft_note({ target: 'large.md', edits: [{ oldText: 'Useful original content.', newText: 'Useful precise change.' }], summary: 'Refine answer' });
  assert(result.bytes > 128 * 1024); assert(JSON.stringify(result).length < 1024);
  const manifest = await finish(workspace); assert.equal(manifest.drafts[0].bytes.toString(), large.replace('Useful original content.', 'Useful precise change.'));
  assert.equal(await fs.readFile(path.join(f.root, 'large.md'), 'utf8'), large);
});

test('edits require one exact match in the pinned original and safe UTF-8 boundaries', async t => {
  const f = await fixture(t), text = '# Topic\n\n## Answer\n\n😀 unique café; duplicate duplicate.\n'; await fs.writeFile(path.join(f.root, 'utf8.md'), text);
  const workspace = await f.open(); await workspace.read_note({ target: 'utf8.md', maxBytes: 20 });
  const start = Buffer.byteLength(text.slice(0, text.indexOf('😀')));
  const point = await workspace.read_note({ target: 'utf8.md', start, maxBytes: 5 }); assert.equal(point.content, '😀 '); assert.equal(point.end, start + 5);
  await assert.rejects(workspace.read_note({ target: 'utf8.md', start: start + 1 }), { code: 'WORKSPACE_RANGE_INVALID' });
  for (const oldText of ['missing', 'duplicate']) await assert.rejects(workspace.draft_note({ target: 'utf8.md', edits: [{ oldText, newText: 'replacement' }], summary: 'Bad edit' }), { code: 'WORKSPACE_EDIT_NOT_UNIQUE' });
  await assert.rejects(workspace.draft_note({ target: 'utf8.md', content: '\uD800', summary: 'Invalid unicode' }), { code: 'NOTE_UTF8_INVALID' });
});

test('existing plain/schema1/future metadata and useful aliases are preserved and malformed updates fail', async t => {
  const f = await fixture(t), aliasBody = body.replace('Useful', '<!-- aliases: stable alias -->\n\nUseful');
  const supported = createGeneratedNote(aliasBody, { id: 'stable', now: '2026-10-21T00:00:00Z', skillVersion: '1.0.0', metadata: { custom: { owner: 'synthetic' } } });
  const futurePrefix = '\uFEFF\r\n<!-- cuefluent\r\nschema_version: 99\r\nfuture: [one, two]\r\n-->\r\n';
  const originals = { 'plain.md': aliasBody, 'schema.md': supported, 'future.md': futurePrefix + aliasBody };
  const workspace = await f.open();
  for (const [name, bytes] of Object.entries(originals)) { await fs.writeFile(path.join(f.root, name), bytes); await workspace.read_note({ target: name });
    await workspace.draft_note({ target: name, edits: [{ oldText: 'original', newText: 'verified' }], summary: 'Useful change' }); }
  await assert.rejects(workspace.draft_note({ target: 'plain.md', content: body, summary: 'Drop alias' }), { code: 'NOTE_ALIASES_CHANGED' });
  const manifest = await finish(workspace), schema = inspectMetadata(manifest.drafts.find(draft => draft.target.endsWith('schema.md')).bytes);
  assert.equal(schema.value.id, 'stable'); assert.equal(schema.value.custom.owner, 'synthetic'); assert.equal(schema.value.created, '2026-10-21T00:00:00Z');
  assert(manifest.drafts.find(draft => draft.target.endsWith('future.md')).bytes.toString().startsWith(futurePrefix));
  assert.equal(inspectMetadata(manifest.drafts.find(draft => draft.target.endsWith('plain.md')).bytes).status, 'absent');
  await fs.writeFile(path.join(f.root, 'malformed.md'), '<!-- cuefluent\nschema_version: 1\nid: [bad\n-->\n' + body);
  const malformed = await f.open(); await malformed.read_note({ target: 'malformed.md' });
  await assert.rejects(malformed.draft_note({ target: 'malformed.md', content: body, summary: 'Repair silently' }), { code: 'NOTE_METADATA_INVALID' });
});

test('no useful edit keeps exact bytes/timestamps and requires an explicit successful finish', async t => {
  const f = await fixture(t), bytes = createGeneratedNote(body, { now: '2026-10-21T00:00:00Z', skillVersion: '1.0.0' });
  await fs.writeFile(path.join(f.root, 'same.md'), bytes);
  const workspace = await f.open(); await workspace.read_note({ target: 'same.md' });
  const receipt = await workspace.draft_note({ target: 'same.md', content: body.replace('original', 'unnecessary'), usefulChange: false, summary: 'No useful change' });
  assert.equal(receipt.hash, hash(bytes)); assert.equal(receipt.hash, receipt.expectedHash);
  const manifest = await finish(workspace); assert.equal(manifest.outcome, 'nothing-useful'); assert.deepEqual(manifest.drafts, []);
  assert.deepEqual(await fs.readFile(path.join(f.root, 'same.md')), bytes);
  const empty = await f.open(); await empty.finish_drafting({ outcome: 'nothing-useful' }); assert.deepEqual((await empty.manifest()).drafts, []);
  const conflict = await f.open(); await conflict.draft_note({ target: 'new.md', content: body, summary: 'New useful note' });
  await assert.rejects(conflict.finish_drafting({ outcome: 'nothing-useful' }), { code: 'WORKSPACE_FINISH_CONFLICT' });
});

test('existing imperfect notes can be improved or explicitly left byte-identical', async t => {
  const f = await fixture(t), file = path.join(f.root, 'plain.md'), original = '# Existing topic\n\nRetained useful content.\n';
  await fs.writeFile(file, original);
  const repair = await f.open(); await repair.read_note({ target: 'plain.md' });
  await repair.draft_note({ target: 'plain.md', edits: [{ oldText: 'Retained useful content.', newText: '## Answer\n\nRetained useful content.' }], summary: 'Organize existing content' });
  const repaired = await finish(repair);
  assert.equal(repaired.drafts[0].expectedHash, hash(original));
  assert.equal(repaired.drafts[0].bytes.toString(), '# Existing topic\n\n## Answer\n\nRetained useful content.\n');
  const unchanged = await f.open(); await unchanged.read_note({ target: 'plain.md' });
  const receipt = await unchanged.draft_note({ target: 'plain.md', content: 'An unnecessary replacement', usefulChange: false, summary: 'Nothing useful to add' });
  assert.equal(receipt.changed, false); assert(receipt.warnings.includes('no-answer-sections'));
  assert.equal((await finish(unchanged)).outcome, 'nothing-useful');
  assert.equal(await fs.readFile(file, 'utf8'), original);
});

test('context, submitted output, private aggregate and per-file bounds fail explicitly without publishing/truncating notes', async t => {
  const f = await fixture(t); await fs.writeFile(path.join(f.root, 'one.md'), body);
  const smallContext = await f.open({ limits: { contextBytes: 400 } }); await smallContext.read_note({ target: 'one.md', maxBytes: 10 });
  await assert.rejects(smallContext.read_note({ target: 'one.md', maxBytes: 10 }), { code: 'WORKSPACE_CONTEXT_LIMIT' });
  const smallDraft = await f.open({ limits: { draftBytes: 50 } });
  await assert.rejects(smallDraft.draft_note({ target: 'new.md', content: body, summary: 'Too much' }), { code: 'WORKSPACE_DRAFT_LIMIT' });
  const smallPrivate = await f.open({ limits: { privateBytes: 80 } }); await smallPrivate.read_note({ target: 'one.md' });
  await assert.rejects(smallPrivate.draft_note({ target: 'one.md', content: body.replace('original', 'updated'), summary: 'Private cap' }), { code: 'WORKSPACE_PRIVATE_LIMIT' });
  const smallFile = await f.open({ limits: { fileBytes: 20 } }); await assert.rejects(smallFile.read_note({ target: 'one.md' }), { code: 'READ_LIMIT_EXCEEDED' });
  assert.deepEqual(await fs.readdir(f.root), ['one.md']); assert.equal(await fs.readFile(path.join(f.root, 'one.md'), 'utf8'), body);
});

test('listing is bounded/paged and does not grant overwrite authority; explicit file destination remains exact', async t => {
  const f = await fixture(t); await fs.mkdir(path.join(f.root, 'logs')); await fs.mkdir(path.join(f.root, 'tasks'));
  await fs.writeFile(path.join(f.root, 'b.md'), body); await fs.writeFile(path.join(f.root, 'a.md'), body);
  const workspace = await f.open(), page = await workspace.list_notes({ limit: 1 });
  assert.equal(page.entries[0].target, path.join(f.root, 'a.md')); assert.equal(page.nextCursor, 'a.md');
  const next = await workspace.list_notes({ cursor: page.nextCursor, limit: 10 }); assert.deepEqual(next.entries.map(entry => path.basename(entry.target)), ['b.md', 'tasks']);
  await assert.rejects(workspace.draft_note({ target: 'a.md', content: body, summary: 'Listed only' }), { code: 'WORKSPACE_NOTE_UNREAD' });
  const explicit = await fixture(t, { file: true }), fileWorkspace = await explicit.open();
  await fileWorkspace.draft_note({ target: 'chosen.md', content: body, summary: 'Explicit target' });
  await assert.rejects(fileWorkspace.draft_note({ target: 'elsewhere.md', content: body, summary: 'Wrong target' }), { code: 'NOTE_TARGET_OUTSIDE' });
  assert.equal((await finish(fileWorkspace)).drafts[0].target, explicit.project.destination.path);
});

test('a listing names a folder as listed, the root by its own path, and either with a trailing separator', async t => {
  const f = await fixture(t); await fs.mkdir(path.join(f.root, 'tasks'));
  await fs.writeFile(path.join(f.root, 'a.md'), body); await fs.writeFile(path.join(f.root, 'tasks', 'b.md'), body);
  const workspace = await f.open(), names = async input => (await workspace.list_notes(input)).entries.map(entry => path.relative(f.root, entry.target));
  for (const directory of [undefined, f.root, f.root + path.sep]) assert.deepEqual(await names({ directory }), ['a.md', 'tasks']);
  for (const directory of ['tasks', path.join(f.root, 'tasks'), path.join(f.root, 'tasks') + path.sep]) assert.deepEqual(await names({ directory }), [path.join('tasks', 'b.md')]);
  await assert.rejects(workspace.list_notes({ directory: '.' }), { code: 'PATH_INVALID' });
});

test('model tools name a note and its folders in their exact spelling, and the listed spelling still works after a refusal', async t => {
  const f = await fixture(t), decomposed = 'café.md'; await fs.mkdir(path.join(f.root, 'tasks'));
  for (const name of ['meeting.md', 'tasks/plan.md', decomposed]) await fs.writeFile(path.join(f.root, ...name.split('/')), body);
  const listing = async () => (await fs.readdir(f.root, { recursive: true })).sort(), before = await listing(), workspace = await f.open();
  // Case and Unicode normalization variants of existing names, whatever the volume folds.
  for (const target of ['Meeting.md', 'Tasks/plan.md', 'tasks/Plan.md', 'café.md']) await assert.rejects(workspace.read_note({ target }), { code: 'WORKSPACE_TARGET_ALIAS' }, target);
  await assert.rejects(workspace.draft_note({ target: 'Tasks/new.md', content: body, summary: 'Misplaced note' }), { code: 'WORKSPACE_TARGET_ALIAS' });
  await assert.rejects(workspace.list_notes({ directory: 'Tasks' }), { code: 'WORKSPACE_TARGET_ALIAS' });
  for (const target of ['meeting.md', 'tasks/plan.md', decomposed]) assert.equal((await workspace.read_note({ target })).exists, true, target);
  assert.deepEqual((await workspace.list_notes({ directory: 'tasks' })).entries.map(entry => path.basename(entry.target)), ['plan.md']);
  await workspace.draft_note({ target: 'tasks/new.md', content: body, summary: 'New task note' });
  assert.deepEqual((await finish(workspace)).drafts.map(draft => path.relative(f.root, draft.target)), [path.join('tasks', 'new.md')]);
  assert.deepEqual(await listing(), before);
});

test('a note renamed by case after it was read is not drafted under its old name, and a renamed file destination is not listed', async t => {
  const f = await fixture(t); await fs.writeFile(path.join(f.root, 'meeting.md'), body);
  const workspace = await f.open(); assert.equal((await workspace.read_note({ target: 'meeting.md' })).exists, true);
  await fs.rename(path.join(f.root, 'meeting.md'), path.join(f.root, 'Meeting.md'));
  await assert.rejects(workspace.draft_note({ target: 'meeting.md', content: body.replace('original', 'revised'), summary: 'Revised note' }), { code: 'WORKSPACE_TARGET_ALIAS' });
  assert.deepEqual(await fs.readdir(f.root), ['Meeting.md']);
  const explicit = await fixture(t, { file: true }); await fs.writeFile(path.join(explicit.root, 'Chosen.md'), body);
  for (const work of [workspace => workspace.list_notes(), workspace => workspace.read_note({ target: 'chosen.md' })]) {
    await assert.rejects(work(await explicit.open()), { code: 'WORKSPACE_TARGET_ALIAS', message: /configured note file/ });
  }
});

test('path/link defenses reserve logs even off and bind replaced parents/root without creating missing directories', async t => {
  const f = await fixture(t); await fs.mkdir(path.join(f.root, 'tasks')); await fs.writeFile(path.join(f.root, 'tasks', 'one.md'), body);
  const workspace = await f.open();
  for (const target of ['logs/new.md', '../outside.md', 'NUL.md', 'bad\\name.md']) await assert.rejects(workspace.draft_note({ target, content: body, summary: 'Unsafe target' }));
  await workspace.read_note({ target: 'tasks/one.md' }); await fs.rename(path.join(f.root, 'tasks'), path.join(f.root, 'old-tasks')); await fs.mkdir(path.join(f.root, 'tasks'));
  await assert.rejects(workspace.read_note({ target: 'tasks/one.md' }), { code: 'PATH_CHANGED' });
  if (process.platform !== 'win32') {
    await fs.symlink(path.join(f.root, 'old-tasks'), path.join(f.root, 'linked'));
    await assert.rejects(workspace.read_note({ target: 'linked/one.md' }), { code: 'PATH_UNSAFE' });
    await fs.link(path.join(f.root, 'old-tasks', 'one.md'), path.join(f.root, 'hard.md'));
    await assert.rejects(workspace.read_note({ target: 'hard.md' }), { code: 'PATH_UNSAFE' });
  }
  const pinned = await f.open(); await fs.rename(f.root, path.join(f.temporary, 'old-root')); await fs.mkdir(f.root);
  await assert.rejects(pinned.list_notes(), { code: 'PATH_CHANGED' });
});

test('bounded activity log queries require trusted reader and do not authorize ordinary log drafts', async t => {
  const f = await fixture(t); await fs.mkdir(path.join(f.root, 'logs'));
  const log = createAnnualLog({ year: 2026, noteId: 'annual', seriesId: 'series', timezone: 'UTC', skillVersion, createdAt: now });
  const appended = appendLogEntry(log, { eventId: runId, projectId: 'synthetic', savedAt: now, action: 'created', target: 'topic.md', summary: 'Synthetic save' }, { year: 2026, seriesId: 'series', timezone: 'UTC' });
  await fs.writeFile(path.join(f.root, 'logs', '2026.md'), appended.bytes);
  const workspace = await f.open({ readActivityLog: async query => queryLogEntries(appended.bytes, { ...query, seriesId: 'series', timezone: 'UTC' }) });
  const result = await workspace.read_activity_log({ year: 2026, limit: 1 }); assert.equal(result.entries.length, 1); assert.equal(result.entries[0].target, 'topic.md');
  await assert.rejects(workspace.draft_note({ target: 'logs/2026.md', content: body, summary: 'Forbidden' }), { code: 'NOTE_TARGET_RESERVED' });
  await assert.rejects((await f.open()).read_activity_log({ year: 2026 }), { code: 'WORKSPACE_LOG_UNAVAILABLE' });
  const tooMuch = await f.open({ limits: { contextBytes: 100 }, readActivityLog: async () => ({ entries: ['x'.repeat(101)] }) });
  await assert.rejects(tooMuch.read_activity_log({ year: 2026 }), { code: 'WORKSPACE_CONTEXT_LIMIT' });
  assert.equal(NOTE_WORKSPACE_TOOLS.length, 5); assert(NOTE_WORKSPACE_TOOLS.every(tool => tool.inputSchema.additionalProperties === false));
  assert(Object.isFrozen(NOTE_WORKSPACE_TOOLS[2].inputSchema.properties.edits.items)); assert(!NOTE_WORKSPACE_TOOLS.some(tool => tool.name === 'manifest'));
});

test('a refused draft receipt leaves no draft and the reserved terminal receipt remains usable', async t => {
  const f = await fixture(t), workspace = await f.open({ limits: { contextBytes: 100 } });
  await assert.rejects(workspace.draft_note({ target: 'new.md', content: body, summary: 'Should not be retained' }), { code: 'WORKSPACE_CONTEXT_LIMIT' });
  assert.deepEqual(await workspace.finish_drafting({ outcome: 'nothing-useful' }), { outcome: 'nothing-useful', drafts: 0 });
  assert.deepEqual((await workspace.manifest()).drafts, []);
});

test('exhausted ordinary context cannot strand an acknowledged draft set', async t => {
  const f = await fixture(t), workspace = await f.open({ limits: { contextBytes: 550 } });
  const receipt = await workspace.draft_note({ target: 'new.md', content: body, summary: 'Retain this draft' });
  for (;;) {
    try { await workspace.list_notes(); } catch (error) { assert.equal(error.code, 'WORKSPACE_CONTEXT_LIMIT'); break; }
  }
  assert.equal((await finish(workspace)).drafts[0].hash, receipt.hash);
});

test('unsafe linked entries do not hide safe notes from a listing or grant read/write authority', async t => {
  const f = await fixture(t); await fs.writeFile(path.join(f.root, 'safe.md'), body);
  await fs.writeFile(path.join(f.temporary, 'outside.md'), body);
  await fs.link(path.join(f.temporary, 'outside.md'), path.join(f.root, 'hard.md'));
  if (process.platform !== 'win32') await fs.symlink(path.join(f.temporary, 'outside.md'), path.join(f.root, 'linked.md'));
  const workspace = await f.open();
  assert.deepEqual((await workspace.list_notes()).entries, [{ target: path.join(f.root, 'safe.md'), kind: 'note' }]);
  await assert.rejects(workspace.read_note({ target: 'hard.md' }), { code: 'PATH_UNSAFE' });
  await assert.rejects(workspace.draft_note({ target: 'hard.md', content: body, summary: 'Must refuse' }), { code: 'PATH_UNSAFE' });
});


test('note workspaces apply the project format to new notes and useful updates', async t => {
  for (const expandedMetadata of [false, true]) {
    const f = await fixture(t), project = createProject({ ...f.project, expandedMetadata });
    const workspace = await f.open({ project });
    await workspace.draft_note({ target: 'new.md', content: body, summary: 'Add synthetic note.' });
    const draft = (await finish(workspace)).drafts[0];
    assert.equal(inspectMetadata(draft.bytes).raw.trim().split('\n').length > 3, expandedMetadata);
    const original = createGeneratedNote(body, { now, skillVersion, expandedMetadata: !expandedMetadata });
    await fs.writeFile(path.join(f.root, 'existing.md'), original);
    const update = await f.open({ project });
    await update.read_note({ target: 'existing.md' });
    await update.draft_note({ target: 'existing.md', content: body.replace('original', 'updated'), summary: 'Update synthetic note.' });
    const changed = (await finish(update)).drafts[0];
    assert.equal(inspectMetadata(changed.bytes).raw.trim().split('\n').length > 3, expandedMetadata);
    assert.equal(inspectMetadata(changed.bytes).value.id, inspectMetadata(original).value.id);
    assert.deepEqual(await fs.readFile(path.join(f.root, 'existing.md')), original);
  }
});

test('trusted drafting keeps note validation and private bounds without changing queued submission accounting', async t => {
  const f = await fixture(t), request = { target: 'large.md', content: body + 'Useful synthetic paragraph.\n'.repeat(5000), summary: 'Keep the complete note' };
  assert.ok(Buffer.byteLength(JSON.stringify(request)) > WORKSPACE_LIMITS.draftBytes);
  const queued = await f.open();
  await assert.rejects(queued.draft_note(request), { code: 'WORKSPACE_DRAFT_LIMIT' });
  await queued.finish_drafting({ outcome: 'nothing-useful' }); assert.deepEqual((await queued.manifest()).drafts, []);
  const direct = await f.open({ limits: { contextBytes: 100 } });
  await direct.draft(request); assert.ok((await finish(direct)).drafts[0].bytes.toString().endsWith(request.content));
  for (const key of ['draftBytes', 'contextBytes', 'readBytes']) {
    await assert.rejects(f.open({ limits: { [key]: WORKSPACE_LIMITS[key] + 1 } }), { code: 'WORKSPACE_ARGUMENT' });
  }
  await assert.rejects((await f.open({ limits: { privateBytes: 100 } })).draft(request), { code: 'WORKSPACE_PRIVATE_LIMIT' });
  await assert.rejects((await f.open({ limits: { fileBytes: 100 } })).draft(request), { code: 'NOTE_FILE_LIMIT' });
  await assert.rejects((await f.open()).draft({ ...request, content: '# No answer sections\n' }), { code: 'NOTE_INVALID' });
  assert.deepEqual(await fs.readdir(f.root), []);
  assert(!NOTE_WORKSPACE_TOOLS.some(tool => ['original', 'draft', 'manifest'].includes(tool.name)));
});

test('HTML-heavy draft receipts deduplicate warnings without exhausting note context or dropping the complete draft', async t => {
  const f = await fixture(t), workspace = await f.open();
  const content = '# Editor shortcuts\n\n## Shortcuts\n\n| Action | Keys |\n| --- | --- |\n' +
    Array.from({ length: 1500 }, (_, i) => `| Command ${i} | <kbd>Ctrl</kbd>+<kbd>N</kbd> |\n`).join('');
  assert(Buffer.byteLength(content) > WORKSPACE_LIMITS.contextBytes);
  const receipt = await workspace.draft_note({ target: 'shortcuts.md', content, summary: 'Keep the complete shortcut table' });
  assert.deepEqual(receipt.warnings, ['raw-html']); assert.equal(receipt.warningCount, 6000);
  assert(Buffer.byteLength(JSON.stringify(receipt)) < 1024);
  assert((await finish(workspace)).drafts[0].bytes.toString().endsWith(content));
  assert.deepEqual(await fs.readdir(f.root), []);
});

test('queued full replacements refuse unread sections while exact edits retain the complete large original', async t => {
  const f = await fixture(t), original = body + 'Retained paragraph.\n'.repeat(5000) + '\n## Tail\n\nKeep this tail.\n';
  const target = 'large.md'; await fs.writeFile(path.join(f.root, target), original);
  const workspace = await f.open(), read = await workspace.read_note({ target });
  assert(read.next); assert(Buffer.byteLength(original) > WORKSPACE_LIMITS.contextBytes);
  const request = { target, content: read.content + '\nNew checkpoint.\n', summary: 'Update the checkpoint' };
  await assert.rejects(workspace.draft_note(request), { code: 'WORKSPACE_NOTE_INCOMPLETE' });
  await assert.rejects(workspace.finish_drafting({ outcome: 'drafted' }), { code: 'WORKSPACE_FINISH_CONFLICT' });
  const receipt = await workspace.draft_note({ target, edits: [{ oldText: 'Useful original content.', newText: 'Useful updated content.' }], summary: 'Update only the inspected section' });
  await assert.rejects(workspace.draft_note(request), { code: 'WORKSPACE_NOTE_INCOMPLETE' });
  const draft = (await finish(workspace)).drafts[0];
  assert.equal(draft.hash, receipt.hash); assert.equal(draft.expectedHash, hash(original));
  assert.equal(draft.bytes.toString(), original.replace('Useful original content.', 'Useful updated content.'));
  assert.equal(await fs.readFile(path.join(f.root, target), 'utf8'), original);
});

test('complete replacement coverage merges successful out-of-order overlapping ranges without counting gaps or duplicate reads', async t => {
  const f = await fixture(t), target = 'ranges.md', original = body + 'Retained paragraph.\n'.repeat(800);
  await fs.writeFile(path.join(f.root, target), original);
  const workspace = await f.open(), request = { target, content: original.replace('original', 'revised'), summary: 'Keep all inspected sections' };
  const tail = await workspace.read_note({ target, start: 12000 }); assert.equal(tail.next, null);
  await workspace.read_note({ target, maxBytes: 8000 });
  await workspace.read_note({ target, maxBytes: 8000 });
  await assert.rejects(workspace.draft_note(request), { code: 'WORKSPACE_NOTE_INCOMPLETE' });
  await workspace.read_note({ target, start: 7000, maxBytes: 6000 });
  await workspace.draft_note(request);
  const draft = (await finish(workspace)).drafts[0];
  assert.equal(draft.expectedHash, hash(original)); assert.equal(draft.bytes.toString(), request.content);
  assert.equal(await fs.readFile(path.join(f.root, target), 'utf8'), original);
});

test('refused range output and trusted snapshot inspection do not count as model read coverage', async t => {
  const f = await fixture(t), target = 'existing.md'; await fs.writeFile(path.join(f.root, target), body);
  const workspace = await f.open({ limits: { contextBytes: 400 } });
  await workspace.read_note({ target, maxBytes: 10 });
  await assert.rejects(workspace.read_note({ target }), { code: 'WORKSPACE_CONTEXT_LIMIT' });
  const inspected = await workspace.original({ target }); assert.equal(inspected.hash, hash(body));
  const request = { target, content: body.replace('original', 'updated'), summary: 'Preserve the complete note' };
  await assert.rejects(workspace.draft_note(request), { code: 'WORKSPACE_NOTE_INCOMPLETE' });
  await workspace.draft(request);
  assert.equal((await finish(workspace)).drafts[0].bytes.toString(), request.content);
  assert.equal(await fs.readFile(path.join(f.root, target), 'utf8'), body);
});
