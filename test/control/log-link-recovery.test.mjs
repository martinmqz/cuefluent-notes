import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { guardLogLinks } from '../../src/processing/log-links.mjs';
import { logLinksFixture } from '../support/log-links.mjs';
import { beginSaving, setNotePublication } from '../../src/core/run.mjs';
import { ownDirectAttempt, withAttemptWriter } from '../../src/storage/attempts.mjs';
import { prepareNotePublication, publishNotePublication } from '../../src/storage/note-writer.mjs';
import { pinDirectory } from '../../src/storage/paths.mjs';
import { logRelative } from '../../src/logs/storage.mjs';
import { probeGate } from '../../src/storage/gates.mjs';
import { gateOptions } from '../../src/storage/store.mjs';

test('saving prepares both copies outside the writer gate and rechecks the archive inside it', async t => {
  const f = await logLinksFixture(t, 'review');
  const { runId, revision } = await f.apply((await f.preview()).proposal);
  const reads = [], open = fs.open, realpath = fs.realpath;
  const available = () => Boolean(probeGate(f.store.writerGate, gateOptions).available);
  t.mock.method(fs, 'open', async (file, ...args) => {
    if (file === f.archived || file === f.active) reads.push([file, available()]);
    return open(file, ...args);
  });
  let changed = false;
  t.mock.method(fs, 'realpath', async (file, ...args) => {
    if (reads.length && !changed && file === path.dirname(f.log) && !available()) {
      changed = true;
      await fs.appendFile(f.archived, '\nChanged after preparation.\n');
    }
    return realpath(file, ...args);
  });
  await assert.rejects(f.call('cuefluent_save_note', { runId, revision }), { code: 'LOG_LINKS_CHANGED' });
  assert.deepEqual(reads, [[f.archived, true], [f.active, true]]);
  assert.equal(changed, true);
  assert.deepEqual(await f.read(), f.original);
  assert.equal((await f.call('cuefluent_skip_note', { runId, revision })).state, 'skipped');
});

// Stop at a real writer checkpoint, before or after publication but before
// the draft has its saved receipt. Recovery must distinguish the two states.
async function interrupt(f, applied) {
  const { runId, revision } = await f.apply((await f.preview()).proposal);
  await ownDirectAttempt(f.store, 'demo', runId, owner => withAttemptWriter(owner, async context => {
    const run = beginSaving(context.run, owner.attemptId);
    const [draft] = run.drafts;
    const pin = await pinDirectory(f.notes);
    const note = await prepareNotePublication(pin, logRelative(f.year), f.expected, { runId, draftId: draft.id,
      expectedHash: draft.expectedHash, hash: draft.hash, expectedParentChain: draft.binding.parent });
    const persistIntent = intent => context.persist(setNotePublication(context.run, owner.attemptId, intent));
    await context.persist(run);
    await persistIntent(note);
    const publish = publishNotePublication(pin, note, f.expected, { persistIntent,
      beforePublish: async () => { if (!applied) throw new Error('simulated interruption'); } });
    if (applied) await publish;
    else await assert.rejects(publish, /simulated interruption/);
  }));
  assert.deepEqual(await f.read(), applied ? f.expected : f.original);
  return { runId, revision };
}

test('a staged log link save checks the evidence again on resume and can be discarded safely', async t => {
  const f = await logLinksFixture(t, 'review'), decision = await interrupt(f, false);
  await fs.appendFile(f.active, '\nEdited after staging.\n');
  await assert.rejects(f.call('cuefluent_save_note', decision), { code: 'LOG_LINKS_EVIDENCE' });
  assert.match((await f.status()).run.recovery, /preview/);
  assert.deepEqual(await f.read(), f.original);
  assert.equal((await f.call('cuefluent_skip_note', decision)).state, 'skipped');
  assert.deepEqual(await f.read(), f.original);
});

test('an intact interrupted stage can resume from the exact preview', async t => {
  const f = await logLinksFixture(t, 'review'), decision = await interrupt(f, false);
  assert.equal((await f.call('cuefluent_save_note', decision)).state, 'saved');
  assert.deepEqual(await f.read(), f.expected);
});

test('a completed log link write only reconciles on retry even if the original note has since moved', async t => {
  const f = await logLinksFixture(t, 'review'), decision = await interrupt(f, true);
  const stat = await fs.stat(f.log, { bigint: true });
  await fs.unlink(f.active);
  assert.equal((await f.call('cuefluent_save_note', decision)).state, 'saved');
  assert.equal((await fs.stat(f.log, { bigint: true })).ino, stat.ino);
  assert.deepEqual(await f.read(), f.expected);
  assert.equal((await f.status()).run, null);
});

test('a case-only rename of the logs directory after preview refuses the save and preserves the log', async t => {
  const f = await logLinksFixture(t, 'review');
  const { runId, revision } = await f.apply((await f.preview()).proposal);
  const original = path.dirname(f.log), renamed = path.join(f.notes, 'LOGS');
  await fs.rename(original, renamed);
  // A missing pinned parent fails the directory check. If the old spelling
  // still resolves, the exact spelling check must catch the alias instead.
  const alias = await fs.stat(original, { throwIfNoEntry: false });
  await assert.rejects(f.call('cuefluent_save_note', { runId, revision }),
    { code: alias ? 'LOG_LINKS_CHANGED' : 'PATH_UNSAFE' });
  assert.ok(!(await fs.readdir(f.notes)).includes('logs'));
  assert.deepEqual(await fs.readFile(path.join(renamed, path.basename(f.log))), f.original);
  assert.equal((await f.call('cuefluent_skip_note', { runId, revision })).state, 'skipped');
});

// Leave the writer at the exact instant either side of the no-overwrite link.
async function stopAtLink(t, f, applied) {
  const preview = await f.preview();
  const { runId, revision } = await f.apply(preview.proposal);
  const link = fs.link;
  const injected = t.mock.method(fs, 'link', async (from, to) => {
    if (to !== f.log) return link(from, to);
    if (applied) await link(from, to);
    throw new Error('interrupted at link');
  });
  try {
    await assert.rejects(f.call('cuefluent_save_note', { runId, revision }), /interrupted at link/);
  } finally { injected.mock.restore(); }
  const page = await f.call('cuefluent_review_note', { runId });
  assert.deepEqual(JSON.parse(page.drafts[0].changes), applied ? { unavailable: 'saved' } : preview.changes);
  return { runId, revision };
}

test('review reads a captured original and retries the same changes when the public name is absent', async t => {
  const f = await logLinksFixture(t, 'review'), decision = await stopAtLink(t, f, false);
  await assert.rejects(f.read(), { code: 'ENOENT' });
  assert.equal((await f.call('cuefluent_save_note', decision)).state, 'saved');
  assert.deepEqual(await f.read(), f.expected);
});

test('a retry that saw an applied log cannot publish again after the target disappears', async t => {
  const f = await logLinksFixture(t, 'review'), decision = await stopAtLink(t, f, true);
  await fs.appendFile(f.archived, '\nArchive changed after publication.\n');
  await ownDirectAttempt(f.store, 'demo', decision.runId, owner => withAttemptWriter(owner, async context => {
    const pin = await pinDirectory(f.notes), note = context.run.publication.note;
    const guard = await guardLogLinks(f.store, context.run, pin, note, f.expected);
    await fs.unlink(f.log);
    await assert.rejects(publishNotePublication(pin, note, f.expected, guard), { code: 'NOTE_PUBLICATION_CONFLICT' });
    await assert.rejects(f.read(), { code: 'ENOENT' });
  }));
  assert.equal((await f.call('cuefluent_skip_note', decision)).state, 'skipped');
  assert.deepEqual(await f.read(), f.original);
});
