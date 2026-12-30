import { randomUUID } from 'node:crypto';
import { CONTROL_LIMITS, fields } from '../client/control-server.mjs';
import { fail } from '../core/errors.mjs';
import { hashBytes } from '../storage/files.mjs';
import { inspectMetadata, NOTE_PROFILE, SOURCE_LOCATOR_LENGTH, reviewNoteContent, validateDocumentSources } from '../notes/index.mjs';
import { analyzeLibraryNote } from '../notes/library-analysis.mjs';
import { inspectLibraryScenario } from '../notes/library-report.mjs';
import { compareTerms } from '../notes/consolidation-terms.mjs';
import { compareReferences } from '../notes/consolidation-references.mjs';
import { DIRECT_NOTE_BYTES, manifestFor } from './direct-draft.mjs';
import { LIBRARY_REVIEW_SCHEMA, inspectLibrary, libraryArguments, relative } from './library-review.mjs';
import { REVIEW_PAGE_BYTES } from './review.mjs';

const VERSION = 1;
const MAX_QUESTIONS = 256, MAX_EVIDENCE = 256;
const CURSOR = '^([a-f0-9]{64}):([a-f0-9]{64}):([0-9]):(0|[1-9][0-9]{0,7})$';
const CURSOR_LENGTH = 140;
const REQUEST_HEADROOM = 1024;
const priorities = ['required', 'control', 'miss', 'retire'];
const invalid = () => fail('LIBRARY_REVIEW_ARGUMENT', 'Use one reviewed destination, selected evidence and bounded consolidation inputs.');
const changed = () => fail('LIBRARY_REVIEW_CHANGED', 'Restart the library comparison with the current inventory and complete proposal.');
const object = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });
const string = maxLength => ({ type: 'string', minLength: 1, maxLength });
const position = { type: 'integer', minimum: 1, maximum: NOTE_PROFILE.sections, description: 'One-based H2 position within this note.' };

export function consolidationSchema(candidate) {
  const target = LIBRARY_REVIEW_SCHEMA.properties.targets.items, heading = string(1024);
  return object({
    ...LIBRARY_REVIEW_SCHEMA.properties,
    decisions: { ...LIBRARY_REVIEW_SCHEMA.properties.decisions, minItems: 1 },
    candidate: object(candidate, ['target', 'content', 'summary']),
    questions: { type: 'array', maxItems: MAX_QUESTIONS, items: object({
      query: string(512), priority: { type: 'string', enum: priorities },
      expected: object({ target, section: position, heading }), fact: string(1024),
    }, ['query', 'priority']) },
    evidence: { type: 'array', maxItems: MAX_EVIDENCE, items: object({
      section: position, target, originalSection: position, heading, claim: string(2048), required: { type: 'boolean' }, locator: string(SOURCE_LOCATOR_LENGTH),
    }, ['section', 'target', 'originalSection', 'heading', 'claim', 'required']) },
    cursor: { type: 'string', maxLength: CURSOR_LENGTH, pattern: CURSOR },
  }, ['projectId', 'snapshot', 'decisions', 'candidate']);
}

function line(value, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)) invalid();
  return value;
}
function ordinal(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > NOTE_PROFILE.sections) invalid();
  return value;
}
function items(list, limit, parse) {
  if (!Array.isArray(list) || list.length > limit || Reflect.ownKeys(list).length !== list.length + 1) invalid();
  return Array.from({ length: list.length }, (_, i) => {
    const item = Object.getOwnPropertyDescriptor(list, i);
    if (!item?.enumerable || !Object.hasOwn(item, 'value')) invalid();
    return parse(item.value);
  });
}
function question(value) {
  const row = fields(value, ['query', 'priority'], ['expected', 'fact'], invalid);
  const priority = row.priority;
  if (!priorities.includes(priority) || ('expected' in row) !== ['required', 'control'].includes(priority)) invalid();
  const result = { query: line(row.query, 512), priority };
  if ('expected' in row) {
    const { target, section, heading } = fields(row.expected, ['target', 'section', 'heading'], [], invalid);
    result.expected = { target: relative(target), section: ordinal(section), heading: line(heading, 1024) };
  }
  if ('fact' in row) result.fact = line(row.fact, 1024);
  return result;
}
function evidenceItem(value) {
  const row = fields(value, ['section', 'target', 'originalSection', 'heading', 'claim', 'required'], ['locator'], invalid);
  if (typeof row.required !== 'boolean') invalid();
  return { section: ordinal(row.section), target: relative(row.target), originalSection: ordinal(row.originalSection),
    heading: line(row.heading, 1024), claim: line(row.claim, 2048), required: row.required,
    ...('locator' in row ? { locator: line(row.locator, SOURCE_LOCATOR_LENGTH) } : {}) };
}
function candidateFor(value) {
  const row = fields(value, ['target', 'content', 'summary'], ['expectedHash', 'sources'], invalid);
  if (typeof row.content !== 'string' || !row.content.trim() || !row.content.isWellFormed()) invalid();
  if (Buffer.byteLength(row.content) > DIRECT_NOTE_BYTES) fail('DIRECT_NOTE_CONTENT_LIMIT', 'The proposed content exceeds the direct note size limit.');
  if ('expectedHash' in row && (typeof row.expectedHash !== 'string' || !/^[a-f0-9]{64}$/.test(row.expectedHash))) invalid();
  return { target: relative(row.target), content: row.content, summary: line(row.summary, 1024),
    ...('expectedHash' in row ? { expectedHash: row.expectedHash } : {}),
    ...('sources' in row ? { sources: submittedSources(row.sources) } : {}) };
}

function submittedSources(sources) {
  // The writer deduplicates additions. Bind even repeated entries of the
  // inspected submission so changing one invalidates the continuation.
  const validated = validateDocumentSources(sources);
  if (validated.length === sources.length) return validated;
  return items(sources, NOTE_PROFILE.metadataItems, item => validateDocumentSources([item])[0]);
}

function cursorFor(proposal, revision, part, offset) {
  const position = ':' + revision + ':' + part + ':' + offset;
  return hashBytes(proposal + position) + position;
}

function parse(input) {
  const args = fields(input, ['projectId', 'snapshot', 'decisions', 'candidate'],
    [...Object.keys(LIBRARY_REVIEW_SCHEMA.properties), 'questions', 'evidence'], invalid);
  const { candidate: submitted, cursor, questions: lookups, evidence: mappings, ...context } = args;
  const review = libraryArguments(context);
  const candidate = candidateFor(submitted);
  const contributors = new Set();
  for (const decision of review.decisions) {
    if (decision.action === 'archive-candidate') invalid();
    if (decision.action !== 'consolidate') continue;
    if (decision.destination !== candidate.target) invalid();
    contributors.add(decision.target);
  }
  if (!contributors.size) invalid();
  const questions = 'questions' in args ? items(lookups, MAX_QUESTIONS, question) : [];
  const evidence = 'evidence' in args ? items(mappings, MAX_EVIDENCE, evidenceItem) : [];
  const identity = JSON.stringify([VERSION, review, candidate, questions, evidence]);
  // Reserve space for the continuation and ordinary MCP framing on page one.
  if (Buffer.byteLength(identity) > CONTROL_LIMITS.requestBytes - REQUEST_HEADROOM)
    fail('CONTROL_REQUEST_LIMIT', 'Leave room for the continuation when selecting comparison inputs.');
  const proposal = hashBytes(identity);
  let part = 0, offset = 0, revision;
  if ('cursor' in args) {
    const match = new RegExp(CURSOR).exec(line(cursor, CURSOR_LENGTH));
    if (!match) invalid();
    revision = match[2]; part = Number(match[3]); offset = Number(match[4]);
    if (cursor !== cursorFor(proposal, revision, part, offset)) changed();
  }
  return { review, candidate, questions, evidence, contributors, proposal, part, offset, revision };
}

// Bound each comparison independently before pagination. Stop at the last
// complete record, so even a partial report is valid, recoverable JSON.
function records() {
  const rows = [];
  let remaining = 8 * 1024 * 1024 - 2;
  return {
    emit(row) {
      const text = JSON.stringify(row);
      remaining -= Buffer.byteLength(text) + Number(rows.length !== 0);
      if (remaining < 0) return false;
      rows.push(text);
      return true;
    },
    bytes: () => Buffer.from('[' + rows.join(',') + ']'),
  };
}

const json = value => Buffer.from(JSON.stringify(value));
const continuation = byte => (byte & 0xc0) === 0x80;

// Parts are independent JSON documents. Account for JSON escaping in the
// enclosing response too, and never split a UTF-8 code point across pages.
function page(summary, parts, { part: index, offset: start, revision: expected }) {
  const revision = hashBytes(json([summary, parts.map(([name, bytes]) => [name, hashBytes(bytes)])]));
  if (expected && expected !== revision) changed();
  const result = { ...summary, parts: [], next: null };
  if (index >= parts.length) invalid();
  for (; index < parts.length; index++, start = 0) {
    const [part, bytes] = parts[index], totalBytes = bytes.length;
    if (start >= totalBytes || continuation(bytes[start])) invalid();
    const chunk = { part, start, end: start, totalBytes, content: '' };
    const previous = result.next;
    result.parts.push(chunk);
    function fit(end) {
      while (end > start && continuation(bytes[end])) end--;
      chunk.end = end;
      chunk.content = bytes.toString('utf8', start, end);
      result.next = end < totalBytes ? cursorFor(summary.proposal, revision, index, end) :
        index + 1 < parts.length ? cursorFor(summary.proposal, revision, index + 1, 0) : null;
      return json(result).length <= REVIEW_PAGE_BYTES;
    }
    let low = start, high = Math.min(totalBytes, start + REVIEW_PAGE_BYTES);
    if (fit(high)) {
      if (chunk.end === totalBytes) continue;
      return result;
    }
    while (low + 1 < high) {
      const mid = Math.floor((low + high) / 2);
      if (fit(mid)) low = mid;
      else high = mid;
    }
    fit(low);
    if (chunk.end === start) {
      result.parts.pop();
      result.next = previous;
      if (!result.parts.length) fail('CONTROL_RESPONSE_LIMIT', 'The comparison exceeds a bounded result.');
    }
    return result;
  }
  return result;
}

function authorize({ files, forecast }, { candidate, questions, evidence }) {
  const selected = new Set(files.filter(file => file.selected && !file.analysis.log).map(file => file.name));
  const existing = files.find(file => file.name === candidate.target);
  if (forecast.unknownDestinations || (existing && !selected.has(existing.name))) invalid();
  if (candidate.expectedHash !== existing?.hash)
    fail('DIRECT_NOTE_CONFLICT', 'Match the exact inspected destination hash for an edit and omit it for a new summary.');
  for (const { expected } of questions) {
    if (expected && expected.target !== candidate.target && !selected.has(expected.target)) invalid();
  }
  for (const { target } of evidence) if (!selected.has(target)) invalid();
  if (inspectMetadata(candidate.content).status !== 'absent') invalid();
  return existing;
}

function scenarios({ original, retained, removed, newSummaries }, existing, draft, authoredBytes, unchanged) {
  const prior = existing?.analysis.health;
  const overlay = view => ({
    files: view.files + Number(!existing),
    sections: view.sections + draft.sections - (prior?.sections ?? 0),
    bytes: view.bytes + draft.bytes - (prior?.bytes ?? 0),
  });
  return { basis: 'inspected-files', before: original, coexistence: overlay(original), projected: overlay(retained),
    removed, newSummaries, onDiskIfSaved: unchanged ? 'unchanged' : existing ? 'edit' : 'create',
    authoredBytes, estimatedDraftBytes: draft.bytes };
}

/** No submission, review reservation or write. The workspace only validates
 * a temporary in-memory draft. Never expose its generated identity or reuse
 * this comparison as a save revision. */
export async function previewConsolidation(store, input, options = {}) {
  const args = parse(input);
  if (!store) return { state: 'unconfigured', message: 'Set up a note destination first.' };
  const { review, candidate, questions, evidence, contributors, proposal } = args;
  const { project, single, scan, snapshot, verifySettings } = await inspectLibrary(store, review, { ...options, revalidate: true });
  if (single) invalid();
  const inspected = inspectLibraryScenario(scan, review.scope, review.decisions, single);
  const { files, leaving, coverage, forecast } = inspected;
  const existing = authorize(inspected, args);
  const { drafts } = await manifestFor(project, { ...candidate, requestId: randomUUID() }, options);
  // The writer discards byte-identical edits. Use the original inspected
  // bytes for their comparison, without manufacturing a fresh header.
  const original = existing && scan.files.find(file => file.name === candidate.target).bytes;
  const bytes = drafts[0]?.bytes ?? original;
  const header = inspectMetadata(bytes);
  const retained = original ? inspectMetadata(original).value?.sources?.length ?? 0 : 0;
  const additions = header.value?.sources?.slice(retained) ?? [];
  const analysis = analyzeLibraryNote(bytes);
  const context = { files, leaving, contributors, coverage, scope: review.scope,
    candidate: { name: candidate.target, kind: 'note', selected: true, status: 'read', analysis } };
  const termRows = records(), referenceRows = records();
  const terms = compareTerms({ ...context, questions, emit: termRows.emit });
  const references = compareReferences({ ...context, archive: scan.archive, evidence, emit: referenceRows.emit });
  const scenario = scenarios(forecast, existing, analysis.health, Buffer.byteLength(candidate.content), !drafts.length);
  const needsReview = terms.needsReview || references.needsReview || !questions.length || !evidence.length ||
    analysis.gaps.length || Object.values(coverage).some(group => group.state !== 'complete');
  const summary = { state: 'previewed', projectId: project.id, proposal, snapshot,
    status: references.blocked ? 'blocked' : needsReview ? 'needs-review' : 'complete',
    desktopSearch: 'unchecked', generatedMetadata: 'pending', coverage, candidateGaps: analysis.gaps,
    scenario, terms, references };
  const result = page(summary, [
    ['candidate', json(candidate)], ['visible', json(reviewNoteContent(bytes, header))], ['additions', json(additions)],
    ['questions', json(questions)], ['evidence', json(evidence)],
    ['terms', termRows.bytes()], ['references', referenceRows.bytes()],
  ], args);
  if (!await scan.verifyInventory()) changed();
  await verifySettings();
  return result;
}
