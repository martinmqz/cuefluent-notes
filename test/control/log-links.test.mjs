import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { hashBytes } from '../../src/storage/files.mjs';
import { queryLogEntries } from '../../src/logs/index.mjs';
import { NOTE_PROFILE, validateNote } from '../../src/notes/index.mjs';
import { describeFailure } from '../../src/diagnostics.mjs';
import { logLinksFixture as fixture, archiveFolder, target, before, after } from '../support/log-links.mjs';

const restore = { direction: 'restore' };
const hidden = /Private (summary|heading|body)|note-log-entry|Note activity/;
const evidence = { code: 'LOG_LINKS_EVIDENCE' }, changed = { code: 'LOG_LINKS_CHANGED' };
const invalid = { code: 'DIRECT_NOTE_ARGUMENT' };

// Include private state in the read-only check without opening gate files.
async function snapshot(root) {
  const paths = (await fs.readdir(root, { recursive: true })).sort();
  return Promise.all(paths.map(async name => {
    const file = path.join(root, name), stat = await fs.lstat(file, { bigint: true });
    return [name, stat.ino, stat.size, stat.mtimeNs];
  }));
}

test('a read-only preview and automatic relocation change only the approved hrefs, even on retry', async t => {
  const f = await fixture(t), initial = await snapshot(f.root), preview = await f.preview();
  assert.equal(f.tools.tools.find(tool => tool.name === 'cuefluent_preview_log_links').annotations.readOnlyHint, true);
  assert.equal(f.tools.tools.find(tool => tool.name === 'cuefluent_relocate_log_links').annotations.readOnlyHint, false);
  assert.deepEqual(await snapshot(f.root), initial);
  assert.deepEqual([preview.state, preview.saving], ['previewed', 'auto']);
  assert.equal(preview.projectId, 'demo');
  for (const [key, value] of Object.entries(f.input)) assert.equal(preview[key], value);
  assert.match(preview.proposal, /^[a-f0-9]{64}$/);
  assert.deepEqual(preview.changes, { lines: f.lines, before, after });
  assert.doesNotMatch(JSON.stringify(preview), hidden);
  const requestId = randomUUID(), saved = await f.apply(preview.proposal, { requestId });
  assert.deepEqual([saved.state, saved.runId, saved.result.paths, saved.result.counts.saved], ['saved', requestId, [f.log], 1]);
  assert.deepEqual(await f.read(), f.expected);
  assert.deepEqual(await fs.readFile(f.active), f.note);
  assert.deepEqual(await fs.readFile(f.archived), f.note);
  const stat = await fs.lstat(f.log, { bigint: true }), replay = await f.apply(preview.proposal, { requestId });
  assert.deepEqual([replay.state, replay.runId, replay.result], [saved.state, requestId, saved.result]);
  await assert.rejects(f.apply(preview.proposal, { requestId, ...restore }), { code: 'DIRECT_NOTE_REQUEST_CHANGED' });
  assert.equal((await fs.lstat(f.log, { bigint: true })).mtimeNs, stat.mtimeNs);
  const empty = await f.preview();
  assert.deepEqual(empty.changes.lines, []);
  await assert.rejects(f.apply(empty.proposal), { code: 'LOG_LINKS_EMPTY' });
  assert.deepEqual(await f.read(), f.expected);
});

test('a note save still logs its event after a formatter removes escapes from an archived label', async t => {
  const f = await fixture(t);
  assert.equal((await f.apply((await f.preview()).proposal)).state, 'saved');
  const edited = f.expected.toString().replace(String.raw`meetings\/Design \#1\.md`, target);
  assert.notEqual(edited, f.expected.toString());
  await fs.writeFile(f.log, edited);
  const saved = await f.create();
  assert.equal(saved.state, 'saved');
  const log = await f.read();
  assert.ok(log.toString().startsWith(edited));
  const { entries, unrecognizedEntries } = queryLogEntries(log, { year: f.year });
  assert.equal(unrecognizedEntries, 0);
  assert.equal(entries.filter(entry => entry.target === 'later.md').length, 1);
  assert.equal(entries.filter(entry => entry.target === target && entry.archivePath === archiveFolder + '/' + target).length, 2);
  await assert.rejects(f.preview(restore), { code: 'LOG_ENTRY_INVALID' });
});

test('log-link refusals give safe history and size checks without exposing or changing the annual log', async t => {
  const f = await fixture(t), text = f.original.toString();
  for (const [code, source] of [
    ['LOG_ENTRY_INVALID', text.replace(before, after)],
    ['LOG_NOTE_INVALID', text + '\n' + 'x'.repeat(65537)],
    ['LOG_INVALID', text.replace('About this log', 'Unexpected layout')],
  ]) {
    await fs.writeFile(f.log, source);
    await assert.rejects(f.preview(), error => {
      const result = describeFailure(error, { stage: 'tool', toolName: 'cuefluent_preview_log_links' });
      assert.equal(result.error, code);
      assert.match(result.recovery, /preserve the (?:activity )?log/i);
      assert.match(result.recovery, /mixed/i);
      assert.match(result.recovery, /size limit/i);
      assert.doesNotMatch(JSON.stringify(result), hidden);
      return true;
    });
    assert.equal((await f.read()).toString(), source);
  }
  assert.equal((await f.status()).run, null);
});

test('preview and relocation report an oversized annual log without admitting a run or changing it', async t => {
  const f = await fixture(t), { proposal } = await f.preview();
  await fs.truncate(f.log, NOTE_PROFILE.fileBytes + 1);
  const original = await f.read();
  for (const invoke of [() => f.preview(), () => f.apply(proposal)]) {
    await assert.rejects(invoke(), error => {
      const result = describeFailure(error);
      assert.equal(result.error, 'LOG_NOTE_INVALID');
      assert.match(result.recovery, /preserve the log/i);
      assert.match(result.recovery, /size limit/i);
      return true;
    });
  }
  assert.equal((await f.status()).run, null);
  assert.deepEqual(await f.read(), original);
});

test('protected manual links check headings separately from the redirected archive path', async t => {
  const f = await fixture(t);
  await fs.appendFile(f.log, `\n## Personal entries\n\n[ok](${after}#decision) [bad](${after}#missing)\n`);
  const report = await f.call('cuefluent_review_library', { logs: true, archive: { folder: archiveFolder, targets: [target] } });
  const { logArchived, logUnresolved, logUnchecked } = report.relations;
  assert.deepEqual([logArchived, logUnresolved, logUnchecked], [1, 1, 0]);
  assert.doesNotMatch(JSON.stringify(report), /Personal entries|#missing|#decision/);
});

test('after removing the original, archive evidence still verifies and a normal append survives the inverse relocation', async t => {
  const f = await fixture(t), { proposal } = await f.preview(), requestId = randomUUID();
  const saved = await f.apply(proposal, { requestId });
  assert.equal(saved.state, 'saved');
  await fs.unlink(f.active);
  assert.deepEqual((await f.apply(proposal, { requestId })).result, saved.result);
  const report = await f.call('cuefluent_review_library', { logs: true, dependencies: true, archive: { folder: archiveFolder, targets: [target] } });
  assert.deepEqual([report.coverage.logs.state, report.coverage.archive.state], ['complete', 'complete']);
  const { logReferences, logArchived, logUnchecked, logUnresolved, outgoing } = report.relations;
  assert.deepEqual([logReferences, logArchived, logUnchecked, logUnresolved, outgoing.archived], [1, 2, 0, 0, 0]);
  assert.doesNotMatch(JSON.stringify(report), hidden);
  assert.equal((await f.create()).state, 'saved');
  const appended = await f.read(), queried = queryLogEntries(appended, { year: f.year });
  assert.equal(queried.unrecognizedEntries, 0);
  assert.equal(queried.entries.length, 4);
  assert.equal(queried.entries.filter(entry => entry.target === target && entry.archivePath === archiveFolder + '/' + target).length, 2);
  assert.equal(queried.entries.find(entry => entry.target === 'later.md').summary, 'Ordinary append');
  await assert.rejects(f.preview(restore), evidence);
  await fs.copyFile(f.archived, f.active);
  const inverse = await f.preview(restore);
  assert.deepEqual(inverse.changes, { lines: f.lines, before: after, after: before });
  assert.equal((await f.apply(inverse.proposal, restore)).state, 'saved');
  assert.deepEqual(await f.read(), Buffer.from(appended.toString().replaceAll(after, before)));
  const verified = await f.call('cuefluent_review_library', { logs: true });
  assert.equal(verified.notes.find(row => row.target === target).relations.incoming.logs, 2);
  assert.equal(verified.relations.logUnresolved, 0);
});

test('review exposes only the change list and supports Keep pending, Discard and a fresh Save', async t => {
  const f = await fixture(t, 'review'), preview = await f.preview(), runId = randomUUID();
  assert.equal(preview.saving, 'review');
  const review = await f.apply(preview.proposal, { requestId: runId });
  assert.deepEqual([review.state, review.kind, review.draftCount, review.choices], ['review', 'log-links', 1, ['Save', 'Discard', 'Keep pending']]);
  const [draft] = review.drafts;
  assert.deepEqual([draft.target, draft.part, draft.content, draft.expectedHash, draft.hash], [f.log, 'changes', '', hashBytes(f.original), hashBytes(f.expected)]);
  assert.deepEqual(JSON.parse(draft.changes), preview.changes);
  assert.doesNotMatch(JSON.stringify(review), hidden);
  const again = await f.apply(preview.proposal, { requestId: runId }), pending = await f.call('cuefluent_review_note', { runId });
  for (const page of [again, pending]) assert.deepEqual([page.revision, page.drafts], [review.revision, review.drafts]);
  assert.equal((await f.create()).state, 'busy');
  await assert.rejects(f.call('cuefluent_save_note', { runId, revision: 'f'.repeat(64) }), { code: 'REVIEW_REVISION_STALE' });
  assert.deepEqual(await f.read(), f.original);
  const discarded = await f.call('cuefluent_skip_note', { runId, revision: review.revision });
  assert.equal(discarded.state, 'skipped');
  assert.equal((await f.status()).run, null);
  assert.deepEqual(await f.read(), f.original);
  const fresh = await f.apply(preview.proposal);
  const saved = await f.call('cuefluent_save_note', { runId: fresh.runId, revision: fresh.revision });
  assert.deepEqual([saved.state, saved.result.paths], ['saved', [f.log]]);
  assert.deepEqual(await f.read(), f.expected);
});

test('invalid selections, missing evidence and unequal copies never admit a run', async t => {
  const f = await fixture(t), { proposal } = await f.preview();
  for (const extra of [{ target: '../outside.md' }, { target: 'logs/' + f.year + '.md' }, { archiveFolder: '../evidence' },
    { archiveFolder: 'evidence/NUL' }, { target: 'x.txt' }, { year: String(f.year) }, { direction: 'move' }, { extra: true }]) {
    await assert.rejects(f.preview(extra), invalid);
    await assert.rejects(f.apply(proposal, extra), invalid);
  }
  await assert.rejects(f.preview({ archiveFolder: 'notes' }), { code: 'LIBRARY_REVIEW_ARGUMENT' });
  await assert.rejects(f.apply(undefined), invalid);
  await assert.rejects(f.apply('f'.repeat(64)), changed);
  await fs.unlink(f.archived);
  await assert.rejects(f.preview(), evidence);
  await fs.writeFile(f.archived, Buffer.concat([f.note, Buffer.from('\nManual edit.\n')]));
  await assert.rejects(f.preview(), evidence);
  await assert.rejects(f.apply(proposal), evidence);
  assert.deepEqual(await f.read(), f.original);
  assert.equal((await f.status()).run, null);
});

test('copy equality works with unsupported metadata without granting library coverage or accepting invalid notes or logs', async t => {
  const f = await fixture(t);
  const future = Buffer.from(f.note.toString().replace('schema_version: 1', 'schema_version: 99'));
  const validation = validateNote(future);
  assert.ok(validation.valid);
  assert.equal(validation.metadata.status, 'unsupported');
  for (const bytes of [Buffer.from('# No sections'), f.original]) {
    await fs.writeFile(f.active, bytes);
    await fs.writeFile(f.archived, bytes);
    await assert.rejects(f.preview(), evidence);
  }
  await fs.writeFile(f.active, future);
  await fs.writeFile(f.archived, future);
  assert.equal((await f.apply((await f.preview()).proposal)).state, 'saved');
  assert.deepEqual(await f.read(), f.expected);
  const report = await f.call('cuefluent_review_library', { logs: true, archive: { folder: archiveFolder, targets: [target] } });
  assert.equal(report.coverage.archive.state, 'unavailable');
  assert.equal(report.relations.logUnchecked, 2);
  assert.equal((await f.apply((await f.preview(restore)).proposal, restore)).state, 'saved');
  assert.deepEqual(await f.read(), f.original);
  for (const file of [f.active, f.archived]) assert.deepEqual(await fs.readFile(file), future);
});

test('both copies can still match but an edit requires a new preview, and the archived copy is rechecked on Save', async t => {
  const f = await fixture(t, 'review'), preview = await f.preview();
  await fs.appendFile(f.active, '\nAn edit to both copies.\n');
  await fs.copyFile(f.active, f.archived);
  await assert.rejects(f.apply(preview.proposal), changed);
  assert.equal((await f.status()).run, null);
  const fresh = await f.preview();
  assert.notEqual(fresh.proposal, preview.proposal);
  assert.deepEqual(fresh.changes, preview.changes);
  const { runId, revision } = await f.apply(fresh.proposal);
  await fs.appendFile(f.archived, '\nAn archive-only edit.\n');
  const edited = await fs.readFile(f.archived);
  await assert.rejects(f.call('cuefluent_save_note', { runId, revision }), evidence);
  assert.equal((await f.call('cuefluent_skip_note', { runId, revision })).state, 'skipped');
  assert.deepEqual(await fs.readFile(f.archived), edited);
  assert.deepEqual(await f.read(), f.original);
});

test('a concurrent log edit invalidates a preview, and a later edit survives a reviewed save attempt', async t => {
  const f = await fixture(t, 'review'), preview = await f.preview();
  await fs.appendFile(f.log, '\nA manual addition.\n');
  await assert.rejects(f.apply(preview.proposal), changed);
  assert.equal((await f.status()).run, null);
  const { runId, revision } = await f.apply((await f.preview()).proposal);
  await fs.appendFile(f.log, '\nAnother addition.\n');
  const edited = await f.read();
  await assert.rejects(f.call('cuefluent_save_note', { runId, revision }), { code: 'NOTE_PUBLICATION_CONFLICT' });
  assert.deepEqual(await f.read(), edited);
  assert.equal((await f.call('cuefluent_skip_note', { runId, revision })).state, 'skipped');
  assert.deepEqual(await f.read(), edited);
});
