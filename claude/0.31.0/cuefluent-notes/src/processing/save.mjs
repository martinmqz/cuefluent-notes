import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fail } from '../core/errors.mjs';
import { setNotePublication, markNoteSaved, completeSaving, isLogLinksRun, isMaintenanceRun } from '../core/run.mjs';
import { guardLogLinks } from './log-links.mjs';
import { withAttemptWriter, withCurrentAttempt } from '../storage/attempts.mjs';
import { readSnapshot, syncDirectory, hashBytes } from '../storage/files.mjs';
import { assertChain, pinDirectory, inspectAncestors, fileIdentity, lstatOrNull } from '../storage/paths.mjs';
import { prepareNotePublication, publishNotePublication, inspectPublicationOutcome, readPublicationSource } from '../storage/note-writer.mjs';
import { readDraftArtifact } from '../storage/draft-artifacts.mjs';

/** Only save creates missing type folders. Every ancestor observed by the model
 * is still pinned; directories created by concurrent authorized saves may be
 * adopted only after the same link/type checks as an existing parent. */
async function noteParent(draft) {
  await assertChain(draft.binding.parent);
  const parent = path.dirname(draft.target);
  const chain = [...await inspectAncestors(parent, { allowMissing: true })];
  for (const expected of draft.binding.parent) {
    const actual = chain.find(item => item.path === expected.path);
    if (!actual || actual.device !== expected.device || actual.inode !== expected.inode) fail('PATH_CHANGED', 'The note root or inspected parent was replaced.');
  }
  let current = chain.at(-1).path;
  for (const part of path.relative(current, parent).split(path.sep).filter(Boolean)) {
    await assertChain(chain); current = path.join(current, part);
    try { await fs.mkdir(current, { mode: 0o777 }); await syncDirectory(path.dirname(current)); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    const stat = await lstatOrNull(current);
    if (!stat?.isDirectory() || stat.isSymbolicLink()) fail('PATH_UNSAFE', 'A note parent is not an ordinary directory.');
    await assertChain(chain); chain.push(Object.freeze({ path: current, ...fileIdentity(stat) }));
  }
  await assertChain(chain);
  return { pin: await pinDirectory(draft.binding.root), parent: chain };
}

export async function readPrivateDraft(store, directory, run, draft) {
  if (!run.artifacts) fail('DRAFT_ARTIFACTS_MISSING', 'The complete private artifact journal is required.');
  const bytes = await readDraftArtifact(store.pin, run.artifacts, draft.id);
  if (hashBytes(bytes) !== draft.hash || bytes.length !== draft.byteLength) fail('DRAFT_CHANGED', 'The private draft differs from its complete published version.');
  return bytes;
}

function publication(run, draft, pin, parent, bytes) {
  const relative = path.relative(pin.root, draft.target).split(path.sep).join('/');
  return run.publication?.note ?? prepareNotePublication(pin, relative, bytes, { runId: run.id, draftId: draft.id,
    expectedHash: draft.expectedHash, hash: draft.hash, expectedParentChain: parent });
}

// A log-link run has exactly one draft and an existing, fully pinned parent.
// Take only the run snapshot under short gates. Read the copies and rebuild
// the annual log without excluding writers for other projects.
async function prepareLogSave(store, owner, readDraft) {
  const snapshot = await withCurrentAttempt(owner, ({ run, hash, directory }) =>
    isLogLinksRun(run) && run.phase === 'saving' && !run.saved.length ? { run, hash, directory } : null);
  if (!snapshot) return null;
  const { run, hash, directory } = snapshot, [draft] = run.drafts;
  const bytes = await readDraft(store, directory, run, draft);
  await assertChain(draft.binding.parent);
  const pin = await pinDirectory(draft.binding.root);
  const note = await publication(run, draft, pin, draft.binding.parent, bytes);
  const guard = await guardLogLinks(store, run, pin, note, bytes);
  return { hash, note, guard };
}

/** Save only an already-published complete draft set under an owned attempt.
 * Explicit review authorization must transition the run to saving beforehand.
 * Log additions are independent and best effort; the injected handler performs
 * its own short current-attempt/writer-fenced operations between note writes. */
export async function saveRunNotes(store, owner, { readDraft = readPrivateDraft, flushLogs = async () => {} } = {}) {
  let prepared = await prepareLogSave(store, owner, readDraft);
  for (;;) {
    const step = await withAttemptWriter(owner, async context => {
      let { run } = context;
      if (prepared && prepared.hash !== context.hash) fail('RUN_CHANGED', 'The pending run changed during log preparation.');
      if (run.phase === 'cleanup') return { done: true };
      if (run.phase !== 'saving') fail('RUN_PHASE_INVALID', 'Only an authorized save can publish note drafts.');
      const draft = run.publication ? run.drafts.find(item => item.id === run.publication.note.draftId) :
        run.drafts.find(item => !run.saved.some(saved => saved.draftId === item.id));
      const persist = async next => {
        await context.persist(next); run = next;
      };
      if (!draft) { await persist(completeSaving(run, owner.attemptId)); return { done: true }; }
      if (isLogLinksRun(run) && !prepared) fail('RUN_CHANGED', 'The current log draft requires a fresh preparation.');
      const bytes = await readDraft(store, context.directory, run, draft);
      if (!Buffer.isBuffer(bytes) || bytes.length !== draft.byteLength || hashBytes(bytes) !== draft.hash) fail('DRAFT_CHANGED', 'The exact complete draft bytes are required.');
      const { pin, parent } = await noteParent(draft);
      if (draft.expectedHash === draft.hash) {
        const relative = path.relative(pin.root, draft.target).split(path.sep).join('/');
        const unchanged = await readSnapshot(pin, relative, { maxBytes: draft.byteLength });
        if (unchanged.hash !== draft.expectedHash || unchanged.bytes.length !== draft.byteLength) fail('DRAFT_CHANGED', 'The unchanged note no longer matches its exact original.');
        await persist(markNoteSaved(run, owner.attemptId, draft.id, { changed: false }));
        return { done: false };
      }
      const note = prepared?.note ?? await publication(run, draft, pin, parent, bytes);
      const guard = prepared?.guard;
      // Check the original before journaling any new intent. On resume the
      // writer revalidates the journaled state, including captured originals.
      if (prepared && !run.publication) await readPublicationSource(pin, note);
      await guard?.verify?.();
      if (!run.publication) {
        // Maintenance must not generate a recursive log event.
        const event = run.settings.activityLog.enabled && !isMaintenanceRun(run) && draft.expectedHash !== draft.hash ? { id: randomUUID(), savedAt: new Date().toISOString() } : null;
        await persist(setNotePublication(run, owner.attemptId, note, { event }));
      } else if (run.publication.event) {
        const outcome = await inspectPublicationOutcome(pin, run.publication.note);
        // An unapplied retry receives its actual attempt time; an already applied
        // write retains the timestamp durably recorded immediately before it.
        if (outcome.status === 'unapplied') await persist(setNotePublication(run, owner.attemptId, run.publication.note,
          { event: { ...run.publication.event, savedAt: new Date().toISOString() } }));
      }
      const outcome = await publishNotePublication(pin, run.publication.note, bytes, {
        reconcileOnly: guard?.reconcileOnly,
        beforePublish: guard?.verify ? async () => { await context.assertCurrent(); await guard.verify(); } : context.assertCurrent,
        persistIntent: note => persist(setNotePublication(run, owner.attemptId, note, { event: run.publication.event })),
      });
      await persist(markNoteSaved(run, owner.attemptId, draft.id, { changed: outcome.changed }));
      return { done: false };
    });
    prepared = null;
    await flushLogs(store, owner);
    if (step.done) return;
  }
}
