import fs from 'node:fs/promises';
import path from 'node:path';
import { fail } from '../core/errors.mjs';
import { isLogArchivePath } from '../core/note-path.mjs';
import { relocateLogLinks } from '../logs/index.mjs';
import { logRelative } from '../logs/storage.mjs';
import { NOTE_PROFILE } from '../notes/profile.mjs';
import { hashBytes, readSnapshot } from '../storage/files.mjs';
import { readPublicationSource } from '../storage/note-writer.mjs';
import { assertChain, inspectParent, lstatOrNull, pinDirectory, sameIdentity } from '../storage/paths.mjs';
import { readSettings } from '../storage/store.mjs';
import { inspectArchive, observe } from './library-archive.mjs';

export const logLinksChanged = () => fail('LOG_LINKS_CHANGED', 'Preview the current log and both note copies again.');
const evidence = () => fail('LOG_LINKS_EVIDENCE', 'Verify the exact active and staged archive copies before changing links.');
const limit = { maxBytes: NOTE_PROFILE.fileBytes };

/** The same constructor is used for preview, admission and every unapplied
 * publication attempt. No path taken from the body of a log is ever opened. */
export async function proposeLogLinks(store, { projectId, year, target, archiveFolder, direction }, publication) {
  const relative = logRelative(year);
  if (!isLogArchivePath(archiveFolder, target) || !['archive', 'restore'].includes(direction))
    fail('DIRECT_NOTE_ARGUMENT', 'Choose one portable note path and a separate archive folder.');
  const settings = await readSettings(store);
  const project = settings.value.projects.find(item => item.id === projectId);
  if (!project) fail('PROJECT_UNCONFIGURED', 'The project is not configured.');
  if (project.destination.kind !== 'directory') fail('DIRECT_NOTE_ARGUMENT', 'Activity logs require a directory destination.');
  const root = await pinDirectory(project.destination.path);
  const pin = { ...root, canonicalRoot: await fs.realpath(root.root) };
  await assertChain(pin.chain);
  if (publication && publication.root !== pin.root) logLinksChanged();
  const archive = await inspectArchive(project, { folder: archiveFolder, targets: [target] }, store, settings.value,
    { notes: 1, bytes: NOTE_PROFILE.fileBytes });
  const archived = archive.hashes.get(archiveFolder + '/' + target);
  if (!archived) evidence();
  const active = await observe(pin, target);
  if (active.reason || active.stat.size > limit.maxBytes) evidence();
  const copy = await readSnapshot(pin, target, limit);
  if (copy.hash !== archived || !sameIdentity(active.stat, copy.identity)) evidence();

  // An interrupted publication can have the original in the writer's
  // identity-checked capture. Never substitute whatever is at the live path.
  const { file, chain } = await inspectParent(pin, relative);
  const log = publication ? null : await observe(pin, relative);
  if (log?.reason) evidence();
  const original = publication ?? await readSnapshot(pin, relative, limit);
  const identity = original.identity;
  if (log && !sameIdentity(log.stat, identity)) logLinksChanged();
  const { bytes, lines, before, after } = relocateLogLinks(original.bytes, { year, target, archiveFolder, direction });
  const hash = hashBytes(bytes);
  const proposal = hashBytes(JSON.stringify(['cuefluent-log-links', 1, projectId, settings.hash, year, target, archiveFolder, direction,
    active.version, archive.fingerprint, chain, identity.device, identity.inode, original.hash, hash]));
  async function verify() {
    await assertChain(chain);
    // A case-only rename can preserve every identity. Check the logs
    // directory even while the writer holds the original in its capture.
    if (await fs.realpath(path.dirname(file)) !== path.join(pin.canonicalRoot, 'logs') ||
        (await lstatOrNull(file) && await fs.realpath(file) !== path.join(pin.canonicalRoot, relative))) logLinksChanged();
    if (!await archive.verify() || (await observe(pin, target)).version !== active.version ||
        (await readSettings(store)).hash !== settings.hash) logLinksChanged();
  }
  await verify();
  if (log && (await observe(pin, relative)).version !== log.version) logLinksChanged();
  return {
    preview: { state: 'previewed', projectId, saving: project.saving, year, target, archiveFolder, direction, proposal,
      changes: { lines, before, after } },
    draft: { target: file, expectedHash: original.hash, hash, bytes, summary: null, heading: null, binding: { root: pin.root, parent: chain } },
    verify,
  };
}

/** Once the writer has applied the exact bytes, only reconciliation remains.
 * Changes to a note copy after that point must not block finishing the run. */
export async function guardLogLinks(store, run, pin, note, bytes) {
  const source = await readPublicationSource(pin, note);
  if (source.status !== 'unapplied') return { reconcileOnly: true };
  const links = run.scope.logLinks;
  const { preview, draft, verify } = await proposeLogLinks(store, { projectId: run.projectId, ...links },
    { root: note.root, bytes: source.bytes, hash: note.expectedHash, identity: note.original });
  if (links.proposal !== preview.proposal || !draft.bytes.equals(bytes)) logLinksChanged();
  return { verify };
}
