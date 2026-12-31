import { randomUUID } from 'node:crypto';
import { fail } from '../core/errors.mjs';
import { hashBytes } from '../storage/files.mjs';
import { logLinksChanged, proposeLogLinks } from '../processing/log-links.mjs';
import { submitDirectRun } from './direct-run.mjs';
import { REVIEW_PAGE_BYTES } from './review.mjs';

async function boundedProposal(store, input) {
  const result = await proposeLogLinks(store, input);
  if (result.preview.changes.lines.length > 4096 || Buffer.byteLength(JSON.stringify(result.preview)) > REVIEW_PAGE_BYTES)
    fail('CONTROL_RESPONSE_LIMIT', 'The complete log link change list must fit one preview.');
  return result;
}

export async function previewLogLinks(store, input) {
  return (await boundedProposal(store, input)).preview;
}

export function applyLogLinks(store, input, options) {
  const { projectId, requestId, proposal, year, target, archiveFolder, direction } = input;
  const logLinks = { proposal, year, target, archiveFolder, direction };
  const requestHash = hashBytes(JSON.stringify(['cuefluent-log-links-request', 1, projectId, logLinks]));
  return submitDirectRun(store, { projectId, requestId, scope: { kind: 'direct', requestHash, logLinks },
    changed: () => fail('DIRECT_NOTE_REQUEST_CHANGED', 'Reuse a requestId only for the same log link preview.'),
    build: async project => {
      const { preview, draft } = await boundedProposal(store, input);
      if (preview.proposal !== proposal || preview.saving !== project.saving || draft.binding.root !== project.destination.path) logLinksChanged();
      if (!preview.changes.lines.length) fail('LOG_LINKS_EMPTY', 'No writer links need this change.');
      return { runId: requestId, outcome: 'drafted', drafts: [{ ...draft, id: randomUUID() }] };
    } }, options);
}
