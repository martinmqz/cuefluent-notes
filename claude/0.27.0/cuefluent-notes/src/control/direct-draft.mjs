import { fail } from '../core/errors.mjs';
import { openNoteWorkspace } from '../processing/workspace.mjs';
import { NOTE_PROFILE, inspectMetadata } from '../notes/index.mjs';

export const DIRECT_NOTE_BYTES = 128 * 1024;
const DIRECT_DRAFT_BYTES = DIRECT_NOTE_BYTES + NOTE_PROFILE.metadataBytes;

/** Construct and validate an ordinary note in memory. Both direct submission
 * and consolidation preview use this path. Only the submitting caller can
 * start a run, retain a draft or publish a file. */
export async function manifestFor(project, input, { skillVersion }) {
  // Trusted direct drafting uses its content and complete-note caps; only the
  // queued model tools spend the cumulative workspace submission/context budgets.
  const workspace = await openNoteWorkspace({ project, runId: input.requestId, skillVersion });
  if (input.expectedHash !== undefined) {
    // The snapshot retained here owns both the exact bytes and filesystem binding
    // used by drafting and saving. Its hash is the guard: the inspected original
    // must still be the one being replaced. Never refresh it to make a stale
    // request pass.
    const original = await workspace.original({ target: input.target });
    if (!original.exists || original.hash !== input.expectedHash) fail('DIRECT_NOTE_CONFLICT', 'The existing note changed or disappeared after inspection. Re-read it and reconcile the requested update.');
    const metadata = inspectMetadata(original.bytes);
    if (metadata.status === 'invalid') fail('NOTE_METADATA_INVALID', 'The existing note has malformed metadata.');
    const headerBytes = metadata.raw === null ? 0 : Buffer.byteLength(metadata.raw);
    if (original.totalBytes > DIRECT_DRAFT_BYTES || original.totalBytes - headerBytes > DIRECT_NOTE_BYTES)
      fail('DIRECT_NOTE_UPDATE_LIMIT', 'The existing note exceeds the complete-body or complete-draft update bound. It cannot be shortened to fit.');
  }
  await workspace.draft({ target: input.target, content: input.content, summary: input.summary, ...(input.sources?.length ? { sources: input.sources } : {}) });
  await workspace.finish_drafting({ outcome: 'drafted' });
  const manifest = await workspace.manifest();
  if (manifest.drafts.some(draft => draft.bytes.length > DIRECT_DRAFT_BYTES)) fail('DIRECT_NOTE_DRAFT_LIMIT', 'The complete direct note exceeds the bounded review size.');
  return manifest;
}
