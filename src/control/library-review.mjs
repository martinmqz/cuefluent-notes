import { fail } from '../core/errors.mjs';
import { isMarkdownPath } from '../core/note-path.mjs';
import { fields, CONTROL_LIMITS } from '../client/control-server.mjs';
import { hashBytes } from '../storage/files.mjs';
import { assertRelativeName } from '../storage/paths.mjs';
import { readSettings } from '../storage/store.mjs';
import { excludedInspectionFolder, targetKey } from '../processing/workspace.mjs';
import { buildLibraryReport } from '../notes/library-report.mjs';
import { inspectArchive } from '../processing/library-archive.mjs';
import { LIBRARY_SCAN_LIMITS, scanLibrary } from './library-scan.mjs';
import { REVIEW_PAGE_BYTES } from './review.mjs';

const name = { type: 'string', minLength: 1, maxLength: 32768 };
const archive = {
  type: 'object', required: ['folder', 'targets'], additionalProperties: false,
  description: 'Only with permission, verify references against these exact archived Markdown files. Directory destinations only.',
  properties: {
    folder: { ...name, description: 'Sibling archive folder relative to the notes directory’s parent. May include subfolders.' },
    targets: { type: 'array', minItems: 1, maxItems: 128, items: name, description: 'Exact Markdown names relative to that archive folder, in index order.' },
  },
};
const date = { type: 'string', pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' };
const actions = ['keep', 'consolidate', 'archive-candidate', 'review'];
const previewActions = [...actions.filter(action => action !== 'archive-candidate'), 'protect'];
const decision = { type: 'object', required: ['target', 'action'], additionalProperties: false, properties: {
  target: name, action: { type: 'string', enum: actions },
  destination: { ...name, description: 'Required for consolidate. Exact relative Markdown name of the proposed summary. Reuse it to count one shared summary.' },
  retain: { type: 'boolean', description: 'For consolidate, true retains the original for other content.' },
} };
export const LIBRARY_REVIEW_SCHEMA = {
  type: 'object', required: ['projectId'], additionalProperties: false,
  properties: {
    projectId: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$' },
    folder: { ...name, description: 'One relative folder and its descendants. Omit when providing targets.' },
    targets: { type: 'array', minItems: 1, maxItems: 128, items: name, description: 'Exact relative Markdown paths within the configured destination.' },
    topic: { type: 'string', minLength: 1, maxLength: 256, description: 'Case-insensitive visible text or alias filter within the read scope.' },
    id: { type: 'string', minLength: 1, maxLength: 128, description: 'Exact work ID or metadata ID filter.' },
    from: { ...date, description: 'First UTC update date, inclusive.' },
    to: { ...date, description: 'Last UTC update date, inclusive.' },
    dependencies: { type: 'boolean', description: 'Also inspect other ordinary notes across this destination for dependencies. Requires permission.' },
    logs: { type: 'boolean', description: 'Separately inspect protected logs for references. Requires permission.' },
    archive,
    snapshot: { type: 'string', maxLength: 129, pattern: '^[a-f0-9]{64}:[a-f0-9]{64}$', description: 'The inventory snapshot, required when modeling decisions.' },
    decisions: { type: 'array', maxItems: 128, items: decision, description: 'Complete hypothetical selection. Omitted notes stay. No decisions are saved or applied.' },
    cursor: { type: 'string', maxLength: 134, pattern: '^[a-f0-9]{64}:[a-f0-9]{64}:[1-9][0-9]{0,3}$' },
  },
};
const choices = LIBRARY_REVIEW_SCHEMA.properties.decisions;
export const MAX_PROTECTED = LIBRARY_REVIEW_SCHEMA.properties.targets.maxItems;
export const PREVIEW_DECISIONS = {
  type: 'array', minItems: 1, maxItems: choices.maxItems + MAX_PROTECTED,
  description: `Up to ${choices.maxItems} ordinary choices and ${MAX_PROTECTED} protect choices. Preserve all protect choices from a topic plan.`,
  items: { ...decision, properties: { ...decision.properties, action: { type: 'string', enum: previewActions } } },
};
const invalid = () => fail('LIBRARY_REVIEW_ARGUMENT', 'Use an exact library scope and choices for the inspected inventory.');
const changed = () => fail('LIBRARY_REVIEW_CHANGED', 'Restart the review with the current inventory.');
const digest = value => hashBytes(JSON.stringify(value));
const size = value => Buffer.byteLength(JSON.stringify(value));
const nodes = value => value === null || typeof value !== 'object' ? 1 : Object.values(value).reduce((n, item) => n + nodes(item), 1);

function text(value, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)) invalid();
  return value;
}
export function relative(value, folder = false) {
  assertRelativeName(text(value, name.maxLength));
  const parts = value.split('/');
  if ((!folder && !isMarkdownPath(value)) || targetKey(parts[0]) === 'logs' || parts.some(excludedInspectionFolder) ||
      parts.length > LIBRARY_SCAN_LIMITS.depth + Number(!folder)) invalid();
  return value;
}
function list(value, { minItems = 0, maxItems }, parse) {
  if (!Array.isArray(value) || value.length < minItems || value.length > maxItems ||
      Reflect.ownKeys(value).length !== value.length + 1) invalid();
  const seen = new Set(), result = [];
  for (let i = 0; i < value.length; i++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, i);
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) invalid();
    const item = parse(descriptor.value), key = targetKey(item.target ?? item);
    if (seen.has(key)) invalid();
    seen.add(key); result.push(item);
  }
  return result;
}
function choice(input, allowed) {
  const item = fields(input, decision.required, ['destination', 'retain'], invalid);
  const target = relative(item.target);
  if (!allowed.includes(item.action)) invalid();
  if (item.action !== 'consolidate') {
    if ('destination' in item || 'retain' in item) invalid();
    return { target, action: item.action };
  }
  if ('retain' in item && typeof item.retain !== 'boolean') invalid();
  const destination = relative(item.destination);
  if (targetKey(target) === targetKey(destination)) invalid();
  return { target, action: item.action, destination, retain: item.retain ?? false };
}

function archiveScope(input) {
  const fieldsInScope = fields(input, archive.required, [], invalid);
  const folder = relative(fieldsInScope.folder, true);
  const targets = list(fieldsInScope.targets, archive.properties.targets, value => {
    const target = relative(value);
    const full = relative(folder + '/' + target);
    if (full.split('/').some(part => targetKey(part) === 'logs')) invalid();
    return target;
  });
  return { folder, targets };
}

/** Copy only advertised inert fields. The connector and the CLI share this
 * boundary, including when no private store is configured. */
export function libraryArguments(input, { consolidation = false } = {}) {
  const { properties, required } = LIBRARY_REVIEW_SCHEMA;
  const args = fields(input, required, Object.keys(properties), invalid);
  for (const [key, rule] of Object.entries(properties)) {
    if (!(key in args)) continue;
    const value = args[key];
    if (rule.type === 'boolean' && typeof value !== 'boolean') invalid();
    if (rule.type === 'string') {
      text(value, rule.maxLength ?? 128);
      if (rule.pattern && !new RegExp(rule.pattern).test(value)) invalid();
    }
  }
  if ('targets' in args && 'folder' in args) invalid();
  if (args.folder) relative(args.folder, true);
  for (const value of [args.from, args.to]) {
    if (value && (!Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value)) invalid();
  }
  if (args.from && args.to && args.from > args.to) invalid();
  if ('decisions' in args && !args.snapshot) invalid();
  const targets = 'targets' in args ? list(args.targets, properties.targets, relative) : undefined;
  const rules = consolidation ? PREVIEW_DECISIONS : choices;
  const allowed = consolidation ? previewActions : actions;
  const decisions = 'decisions' in args
    ? list(args.decisions, rules, value => choice(value, allowed)) : [];
  if (consolidation) {
    const protectedCount = decisions.filter(d => d.action === 'protect').length;
    if (protectedCount > MAX_PROTECTED || decisions.length - protectedCount > choices.maxItems) invalid();
  }
  const { projectId, cursor, snapshot, folder, topic, id, from, to, dependencies = false, logs = false } = args;
  const scope = { projectId, folder, targets, topic, id, from, to, dependencies, logs };
  if ('archive' in args) scope.archive = archiveScope(args.archive);
  return { scope, decisions, cursor, snapshot };
}

/** Both response representations, including escaped text, must fit the
 * connector. No state or file contents are retained for subsequent pages. */
function page(report, snapshot, identity, start) {
  const { notes, ...summary } = report;
  const result = { ...summary, snapshot, notes: [], next: null };
  if (start && start >= notes.length) invalid();
  let bytes = size(result), count = nodes(result);
  for (let i = start; i < notes.length; i++) {
    const next = i + 1 < notes.length ? `${identity}:${i + 1}` : null;
    bytes += size(notes[i]) + Number(i !== start);
    count += nodes(notes[i]);
    if (bytes + size(next) - size(null) > REVIEW_PAGE_BYTES || count > CONTROL_LIMITS.nodes * 0.8) break;
    result.notes.push(notes[i]); result.next = next;
  }
  if ((!result.notes.length && start < notes.length) || size(result) > REVIEW_PAGE_BYTES || nodes(result) > CONTROL_LIMITS.nodes * 0.8)
    fail('CONTROL_RESPONSE_LIMIT', 'A library review entry does not fit a bounded result.');
  return result;
}

/** Both read-only comparisons must use the exact same authorization boundary
 * and inventory. Check settings once more before returning any result. */
export async function inspectLibrary(store, { scope, decisions, cursor, snapshot: expected }, { skillVersion, limits, revalidate = false } = {}) {
  const before = await readSettings(store);
  const project = before.value.projects.find(item => item.id === scope.projectId);
  if (!project) fail('PROJECT_UNCONFIGURED', 'The project is not configured.');
  // Reject drift in the permitted read boundary before opening even the
  // first directory. File drift is checked separately against the new scan.
  const boundary = digest([skillVersion, before.hash, scope]);
  const selection = digest([boundary, decisions]);
  const [priorSelection, priorInventory, offset] = cursor?.split(':') ?? [];
  if ((expected && !expected.startsWith(boundary + ':')) || (cursor && priorSelection !== selection)) changed();
  const single = project.destination.kind === 'file';
  if (single && (scope.folder || scope.dependencies || scope.logs || scope.archive)) invalid();
  const scan = await scanLibrary(project, { ...scope, skillVersion, limits, revalidate: revalidate || !!scope.archive });
  if (scope.archive) {
    const result = await inspectArchive(project, scope.archive, store, before.value, scan.remaining);
    scan.archive = result.targets;
    scan.coverage.archive = result.coverage;
    scan.fingerprint = digest([scan.fingerprint, result.fingerprint]);
    const verifyNotes = scan.verifyInventory;
    scan.verifyInventory = async () => await verifyNotes() && await result.verify();
  }
  const snapshot = boundary + ':' + scan.fingerprint;
  if ((expected && expected !== snapshot) || (cursor && priorInventory !== scan.fingerprint)) changed();
  async function verifySettings() {
    if ((await readSettings(store)).hash !== before.hash) changed();
  }
  return { project, single, scan, snapshot, selection, offset: Number(offset ?? 0), verifySettings };
}

export async function reviewLibrary(store, input, options) {
  const args = libraryArguments(input);
  if (!store) return { state: 'unconfigured', message: 'Set up a note destination first.' };
  const { single, scan, snapshot, selection, offset, verifySettings } = await inspectLibrary(store, args, options);
  const report = buildLibraryReport(scan, args.scope, args.decisions, single);
  if (scan.archive && !await scan.verifyInventory()) changed();
  await verifySettings();
  return page(report, snapshot, selection + ':' + scan.fingerprint, offset);
}
