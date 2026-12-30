import { isDeepStrictEqual } from 'node:util';
import { isMap, Scalar } from 'yaml';
import { fail } from '../core/errors.mjs';
import { decodeNote, NOTE_PROFILE as P } from './profile.mjs';
import { SOURCE_LOCATOR_LENGTH, SOURCE_SLOTS, editMetadata, editSourceNodes, inspectMetadata, lineStarts, packSources, serializeSources, validateDocumentSources, validateMetadata, validateReplacementSource } from './metadata.mjs';
import { inlineText, matchAliasComment, normalizedText, parseAliasValues, parseMarkdown } from './markdown.mjs';
import { validateNote } from './validate.mjs';

/** Metadata repair changes a note's header and its alias comments, and nothing
 * else. Every operation is one of the typed forms below; none accepts note
 * content or a free-form metadata patch. The candidate is a pure function of the
 * original bytes and the operations, so a preview and the repair that follows it
 * construct the same bytes. */
export const REPAIR_LIMITS = Object.freeze({ operations: 256, aliasLength: 256, selectorLength: P.lineBytes, sources: SOURCE_SLOTS });
/** Header fields a repair may remove when each is named. */
export const REPAIR_FIELDS = Object.freeze(['type', 'context', 'series', 'sprint', 'period']);
export const REPAIR_HASH_FIELDS = Object.freeze(['source_hash', 'hash']);
export const REPAIR_OPERATIONS = Object.freeze({
  'remove-content-hash': [], 'strip-source-hashes': [], 'remove-session-sources': [],
  'remove-fields': ['fields'], 'remove-sources': ['sources'], 'replace-sources': ['sources', 'with'],
  'replace-alias': ['line', 'alias', 'with'], 'remove-alias': ['line', 'alias'],
});
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const argument = () => fail('REPAIR_ARGUMENT', 'Use only the advertised repair operations with valid values.');
const inapplicable = message => fail('REPAIR_OPERATION_INVALID', message);
const same = (left, right) => serializeSources(left) === serializeSources(right);
/** Whether `stripped` is the document source `item` without its hash keys. */
const withoutHashes = (item, stripped) => item.type === 'document' && REPAIR_HASH_FIELDS.some(key => Object.hasOwn(item, key)) &&
  same(Object.fromEntries(Object.entries(item).filter(([key]) => !REPAIR_HASH_FIELDS.includes(key))), stripped);

function list(value, max) {
  if (!Array.isArray(value) || !value.length || value.length > max || Object.keys(value).length !== value.length) argument();
  return value;
}
function aliasText(value, replacement = false) {
  if (typeof value !== 'string' || !value || value.length > (replacement ? REPAIR_LIMITS.aliasLength : REPAIR_LIMITS.selectorLength) || /[\r\n\p{Cs}]/u.test(value)) argument();
  // A stored alias reads back as it was given: no comma, markup or comment delimiter.
  if (replacement && (/[\p{Cc}\p{Zl}\p{Zp},]|<!--|-->|--!>/u.test(value) || inlineText(value).trim() !== value || !normalizedText(value))) argument();
  return value;
}

const checked = new WeakSet();
/** Closed, bounded and canonical: the same request always has the same form. */
export function validateRepairOperations(input) {
  if (checked.has(input)) return input;
  const result = list(input, REPAIR_LIMITS.operations).map(item => {
    if (!plain(item) || typeof item.op !== 'string' || !Object.hasOwn(REPAIR_OPERATIONS, item.op)) argument();
    const keys = REPAIR_OPERATIONS[item.op];
    if (Object.keys(item).length !== keys.length + 1 || keys.some(key => !Object.hasOwn(item, key))) argument();
    const operation = { op: item.op };
    if (keys.includes('fields')) {
      operation.fields = [...list(item.fields, REPAIR_FIELDS.length)];
      if (operation.fields.some(field => !REPAIR_FIELDS.includes(field)) || new Set(operation.fields).size !== operation.fields.length) argument();
    }
    if (keys.includes('sources')) {
      operation.sources = [...list(item.sources, REPAIR_LIMITS.sources)];
      if (operation.sources.some(index => !Number.isSafeInteger(index) || index < 0 || index >= REPAIR_LIMITS.sources) || new Set(operation.sources).size !== operation.sources.length) argument();
    }
    if (item.op === 'replace-sources') operation.with = validateReplacementSource(item.with);
    if (keys.includes('line')) {
      if (!Number.isSafeInteger(item.line) || item.line < 1) argument();
      operation.line = item.line; operation.alias = aliasText(item.alias);
      if (item.op === 'replace-alias') {
        operation.with = aliasText(item.with, true);
      }
    }
    return Object.freeze(operation);
  });
  Object.freeze(result); checked.add(result); return result;
}

/** The alias comment of each section, by the line of its H2 heading. */
function aliasComments(source, syntax) {
  const starts = lineStarts(source), found = []; let section = null;
  for (const token of (syntax ?? parseMarkdown(source)).tokens) {
    if (token.type === 'footnote_block_open') break;
    if (token.type === 'heading_open' && token.level === 0 && ['h1', 'h2'].includes(token.tag)) { section = token.tag === 'h2' ? token.map[0] + 1 : null; continue; }
    if (token.type !== 'html_block' || token.level !== 0 || !token.map || section === null) continue;
    const start = starts[token.map[0]], end = starts[token.map[1]] ?? source.length, parts = matchAliasComment(source.slice(start, end));
    if (parts) found.push({ line: section, start, end, parts });
  }
  return found;
}

function planSources(operations, sources) {
  const actions = new Map(); let hashes = false, sessions = false;
  const claim = (index, action) => {
    if (index >= sources.length) inapplicable('A source index is beyond the note\'s sources.');
    if (actions.has(index)) inapplicable('Two operations name the same source.');
    actions.set(index, action);
  };
  for (const operation of operations) {
    if (operation.op === 'strip-source-hashes') hashes = true;
    else if (operation.op === 'remove-session-sources') sessions = true;
    else if (operation.op === 'remove-sources') for (const index of operation.sources) claim(index, { remove: true });
    else if (operation.op === 'replace-sources') {
      const first = Math.min(...operation.sources);
      for (const index of operation.sources) claim(index, index === first ? { with: operation.with } : { remove: true });
      // A path change must preserve the inspected long locator even if the
      // caller omits it. A same-ref edit or an explicit merge can use a short one.
      const original = sources[first], replacement = operation.with;
      const longOriginal = operation.sources.length === 1 && original.type === 'document' && original.locator?.length > SOURCE_LOCATOR_LENGTH;
      if ((longOriginal && original.ref !== replacement.ref) || replacement.locator?.length > SOURCE_LOCATOR_LENGTH) {
        if (!longOriginal || original.locator !== replacement.locator || original.version !== replacement.version)
          fail('NOTE_SOURCE_LOCATOR', 'To move a reference with a long locator, select one document and repeat its exact locator and version.');
        actions.set(first, { refOnly: true, with: { ...original, ref: replacement.ref } });
      }
    }
  }
  // Each slot is a kept source, with the hash keys to drop from it, or a replacement.
  const slots = new Map();
  const moved = slot => slot.refOnly && slot.value.ref !== sources[slot.index].ref;
  sources.forEach((source, index) => {
    const action = actions.get(index);
    if (action?.remove) return;
    if (action?.refOnly && hashes && REPAIR_HASH_FIELDS.some(key => Object.hasOwn(source, key)))
      inapplicable('Remove the source hashes and correct this long-locator reference in separate repairs.');
    let slot;
    if (action) slot = { index, value: action.with, replacement: true, refOnly: action.refOnly };
    else if (sessions && source.type === 'session' && !Object.hasOwn(source, 'raw_ref')) return;
    else {
      const drop = hashes && source.type === 'document' ? REPAIR_HASH_FIELDS.filter(key => Object.hasOwn(source, key)) : [];
      slot = { index, drop, value: drop.length ? Object.fromEntries(Object.entries(source).filter(([key]) => !drop.includes(key))) : source };
    }
    // Compare the final descriptors in either order. Ordinary duplicates keep
    // the first slot, but a path correction may never merge two citations.
    const key = serializeSources(slot.value), previous = slots.get(key);
    if (!previous) slots.set(key, slot);
    else if (moved(previous) || moved(slot))
      fail('REPAIR_SOURCE_CONFLICT', 'The corrected path would merge two citations. Select which source to keep, replace or remove.');
  });
  return [...slots.values()];
}

function repairHeader(metadata, operations) {
  const value = metadata.value, expected = { ...value };
  const fields = operations.filter(item => item.op === 'remove-fields').flatMap(item => item.fields).filter(field => Object.hasOwn(value, field));
  const contentHash = operations.some(item => item.op === 'remove-content-hash') && value.generation?.content_hash !== undefined;
  for (const field of fields) delete expected[field];
  if (contentHash) {
    const { content_hash: _removed, ...rest } = value.generation;
    if (Object.keys(rest).length) expected.generation = rest; else delete expected.generation;
  }
  const sources = value.sources ?? [], slots = planSources(operations, sources);
  // An untouched source list stays exactly as it is, an empty one included.
  const resourced = slots.length !== sources.length || slots.some((slot, index) => slot.value !== sources[index]);
  if (resourced) { if (slots.length) expected.sources = slots.map(slot => slot.value); else delete expected.sources; }
  if (isDeepStrictEqual(expected, value)) return metadata.raw;
  const stored = packSources(expected);
  try { validateMetadata(stored, 'NOTE_REPAIR_LAYOUT'); }
  catch (error) {
    if (error.code !== 'NOTE_METADATA_INVALID') throw error;
    fail('REPAIR_SOURCE_CONFLICT', 'The remaining sources would share one identity with different details. Select which to keep, replace or remove.');
  }
  return editMetadata(metadata.raw, (document, sourceNode) => {
    for (const field of fields) document.delete(field);
    if (contentHash) { document.deleteIn(['generation', 'content_hash']); if (!Object.hasOwn(expected, 'generation')) document.delete('generation'); }
    if (resourced) editSourceNodes(document, items => slots.map(slot => {
      const item = items[slot.index];
      if (!slot.replacement) { for (const key of slot.drop) if (isMap(item)) item.delete(key); return item; }
      if (slot.refOnly) {
        const ref = item.get('ref', true);
        if (ref.value !== slot.value.ref) { ref.value = slot.value.ref; ref.type = Scalar.QUOTE_DOUBLE; }
        return item;
      }
      // A replacement takes the layout of the earliest entry it replaces.
      return sourceNode(slot.value, item);
    }));
    return stored;
  });
}

function repairAliases(source, operations, syntax) {
  const requested = operations.filter(item => item.op === 'replace-alias' || item.op === 'remove-alias');
  if (!requested.length) return [];
  const comments = aliasComments(source, syntax), edits = [];
  for (const line of new Set(requested.map(item => item.line))) {
    const comment = comments.find(item => item.line === line);
    if (!comment) inapplicable('No section with aliases has its heading on that line.');
    const [, open, text, close] = comment.parts, lead = /^[ \t]*/.exec(text)[0], trail = /[ \t]*$/.exec(text.slice(lead.length))[0];
    // Every selector names an alias of the note as it was inspected, never one
    // that another operation of the request writes, and each alias is named once.
    // Every spelling of a selected alias goes; a replacement takes the first.
    const inspected = parseAliasValues(text.slice(lead.length, text.length - trail.length)), chosen = new Map();
    for (const operation of requested.filter(item => item.line === line)) {
      const key = normalizedText(operation.alias), matches = inspected.flatMap((segment, index) => segment.key === key ? [index] : []);
      if (!matches.length) inapplicable('The section does not have that alias.');
      if (matches.some(index => chosen.has(index))) inapplicable('Two operations name one alias.');
      for (const index of matches) chosen.set(index, { operation, first: index === matches[0] });
    }
    const segments = inspected.flatMap((segment, index) => {
      const choice = chosen.get(index);
      if (!choice) return [segment];
      if (choice.operation.op === 'remove-alias' || !choice.first) return [];
      const [, before, after] = /^([ \t]*)[\s\S]*?([ \t]*)$/.exec(segment.raw), value = choice.operation.with;
      return [{ raw: before + value + after, value, key: normalizedText(value), replaced: true }];
    });
    // An alias the section keeps is not written a second time.
    for (const [index, segment] of segments.entries()) {
      if (segment.replaced && segments.some((other, position) => position !== index && other.key === segment.key)) inapplicable('The section already has the replacement alias; remove the other one instead.');
    }
    if (segments.length) { segments[0].raw = segments[0].raw.trimStart(); segments.at(-1).raw = segments.at(-1).raw.trimEnd(); }
    edits.push({ start: comment.start, end: comment.end, text: segments.length ? open + lead + segments.map(({ raw }) => raw).join(',') + trail + close : '' });
  }
  return edits;
}

/** Build the exact candidate for one note. `changed` is false when the
 * operations leave every byte as it is, which is how a repaired note answers
 * the same mechanical request again. */
export function constructRepair(input, operationsInput) {
  const operations = validateRepairOperations(operationsInput), source = decodeNote(input);
  const syntax = parseMarkdown(source), validation = validateNote(source, { syntax }), metadata = validation.metadata;
  if (!validation.valid || !metadata) fail('REPAIR_NOTE_BLOCKED', 'The note does not satisfy the note profile, so it is reported and left unchanged.');
  const header = operations.some(item => !['replace-alias', 'remove-alias'].includes(item.op));
  if (header && metadata.status === 'unsupported') fail('REPAIR_NOTE_BLOCKED', 'The metadata uses a schema version that is not interpreted here. It stays unchanged.');
  if (metadata.status === 'supported' && metadata.value.type === 'log') fail('REPAIR_NOTE_BLOCKED', 'Activity logs are outside metadata repair.');
  let candidate = source;
  for (const edit of repairAliases(source, operations, syntax).sort((left, right) => right.start - left.start)) candidate = candidate.slice(0, edit.start) + edit.text + candidate.slice(edit.end);
  if (metadata.status === 'supported') {
    const raw = repairHeader(metadata, operations);
    if (raw !== metadata.raw) candidate = candidate.slice(0, metadata.start) + raw + candidate.slice(metadata.end);
  } else if (operations.some(item => ['remove-sources', 'replace-sources'].includes(item.op))) inapplicable('The note has no sources to select.');
  if (candidate === source) return Object.freeze({ changed: false, bytes: Buffer.from(source) });
  const compared = checkRepairScope(source, candidate, parts(source, syntax, metadata));
  return Object.freeze({ changed: true, bytes: Buffer.from(candidate), description: describeParts(source, candidate, compared.before, compared.after) });
}

function parts(source, syntax = parseMarkdown(source), metadata = inspectMetadata(source, syntax)) {
  const base = metadata.raw === null ? 0 : metadata.end, body = source.slice(base);
  const comments = aliasComments(source, syntax).map(comment => ({ ...comment, start: comment.start - base, end: comment.end - base })); let text = '', cursor = 0;
  // Where each alias comment sits among the bytes that a repair may not touch.
  const offsets = comments.map(comment => { text += body.slice(cursor, comment.start); cursor = comment.end; return text.length; });
  return { metadata, prefix: metadata.raw === null ? '' : source.slice(0, metadata.start), protectedText: text + body.slice(cursor), offsets, comments, body };
}

/** The contract of a repair, checked on the two versions alone: every byte
 * outside the header and the alias comments is identical, an alias comment
 * stays at its section, identity and timestamps stay, no field is added, and a
 * source is one the note had, that source without its hashes, a long locator
 * with only its reference corrected, or a descriptor a new note could use. */
export function assertRepairScope(originalInput, candidateInput) { checkRepairScope(originalInput, candidateInput); }
function checkRepairScope(originalInput, candidateInput, inspectedBefore) {
  const violation = () => fail('REPAIR_SCOPE_VIOLATION', 'The candidate changes more than a metadata repair may change.');
  const original = decodeNote(originalInput), candidate = decodeNote(candidateInput), syntax = parseMarkdown(candidate), validation = validateNote(candidate, { syntax }), before = inspectedBefore ?? parts(original), after = parts(candidate, syntax, validation.metadata);
  if (!validation.valid || before.prefix !== after.prefix || before.protectedText !== after.protectedText) violation();
  if (after.offsets.some(offset => !before.offsets.includes(offset)) || new Set(after.offsets).size !== after.offsets.length) violation();
  if (before.metadata.status !== after.metadata.status) violation();
  if (before.metadata.status !== 'supported') { if (before.metadata.raw !== after.metadata.raw) violation(); return { before, after }; }
  const old = before.metadata.value, next = after.metadata.value;
  for (const key of Object.keys(next)) if (!Object.hasOwn(old, key)) violation();
  for (const key of Object.keys(old)) {
    if (key === 'sources' || key === 'generation') continue;
    if (Object.hasOwn(next, key) ? !isDeepStrictEqual(next[key], old[key]) : !REPAIR_FIELDS.includes(key)) violation();
  }
  const { content_hash: _hash, ...generation } = old.generation ?? {};
  if (!isDeepStrictEqual(next.generation ?? {}, generation) && !isDeepStrictEqual(next.generation, old.generation)) violation();
  const sources = old.sources ?? [];
  // A replacement consumes at least one existing slot. Only an ordinary
  // update may append a citation, including one that opens a new page.
  if ((next.sources?.length ?? 0) > sources.length) violation();
  let cursor = -1;
  for (const source of next.sources ?? []) {
    // Newly supplied descriptors may replace any selected slot. Historical-only
    // descriptors must still exist, in their original relative order: each takes
    // the earliest original after the one before it.
    try { validateDocumentSources([source]); continue; } catch { /* retained data */ }
    let refOnly = false;
    if (source.type === 'document' && source.locator?.length > SOURCE_LOCATOR_LENGTH) {
      try { validateDocumentSources([{ type: 'document', ref: source.ref }]); refOnly = true; }
      catch { /* an existing local ref may stay unchanged */ }
    }
    const at = sources.findIndex((item, index) => index > cursor && (same(item, source) || withoutHashes(item, source) ||
      (refOnly && same({ ...item, ref: source.ref }, source))));
    if (at < 0) violation();
    cursor = at;
  }
  return { before, after };
}

/** The original each candidate source is listed as in a change list: exact
 * matches are reserved first, then hash-stripped ones, so a replacement is never
 * listed as the original of a later kept source. The scope check matches in order. */
function matchSources(before, after) {
  // Exact descriptors are unique across all pages. Index them once instead
  // of reserializing every removed source for each surviving citation.
  const positions = new Map(before.map((source, index) => [serializeSources(source), index]));
  const matches = after.map(source => positions.get(serializeSources(source)));
  const used = new Set(matches);
  after.forEach((source, index) => {
    if (matches[index] !== undefined) return;
    const at = before.findIndex((item, position) => !used.has(position) && withoutHashes(item, source));
    if (at >= 0) { matches[index] = at; used.add(at); }
  });
  return matches;
}

/** What a repair changes, read from the two versions alone. It names every
 * header field and alias list that differs, with both values, so it cannot say
 * less or more than the candidate holds. */
export function describeRepair(originalInput, candidateInput) {
  const original = decodeNote(originalInput), candidate = decodeNote(candidateInput);
  return describeParts(original, candidate, parts(original), parts(candidate));
}
function describeParts(original, candidate, before, after) {
  const header = [], sources = { removed: [], stripped: [], added: [] }, aliases = [];
  if (before.metadata.status === 'supported' && after.metadata.status === 'supported') {
    const old = before.metadata.value, next = after.metadata.value;
    const field = (name, was, now) => { if (!isDeepStrictEqual(was, now)) header.push({ field: name, before: was ?? null, after: now ?? null }); };
    for (const key of new Set([...Object.keys(old), ...Object.keys(next)])) {
      if (key === 'sources') continue;
      if (key === 'generation') for (const inner of new Set([...Object.keys(old.generation ?? {}), ...Object.keys(next.generation ?? {})])) field(`generation.${inner}`, old.generation?.[inner], next.generation?.[inner]);
      else field(key, old[key], next[key]);
    }
    const kept = new Set(), was = old.sources ?? [], matched = matchSources(was, next.sources ?? []);
    for (const [index, source] of (next.sources ?? []).entries()) {
      const at = matched[index];
      if (at === undefined) { sources.added.push({ index, source }); continue; }
      kept.add(at);
      if (!same(was[at], source)) sources.stripped.push({ index: at, fields: Object.fromEntries(REPAIR_HASH_FIELDS.filter(key => Object.hasOwn(was[at], key)).map(key => [key, was[at][key]])) });
    }
    was.forEach((source, index) => { if (!kept.has(index)) sources.removed.push({ index, source }); });
  }
  before.comments.forEach((comment, index) => {
    const now = after.comments[after.offsets.indexOf(before.offsets[index])];
    const previous = parseAliasValues(comment.parts[2]), current = now ? parseAliasValues(now.parts[2]) : [];
    const was = previous.map(({ value }) => value), next = current.map(({ value }) => value);
    const beforeMarkup = previous.map(({ raw }) => raw.trim()), afterMarkup = current.map(({ raw }) => raw.trim());
    const showMarkup = !isDeepStrictEqual(beforeMarkup, afterMarkup) && (!isDeepStrictEqual(beforeMarkup, was) || !isDeepStrictEqual(afterMarkup, next));
    if (!isDeepStrictEqual(was, next) || showMarkup) aliases.push({ line: comment.line, before: was, after: next, ...(showMarkup ? { beforeMarkup, afterMarkup } : {}) });
  });
  const listed = Object.fromEntries(Object.entries(sources).filter(([, items]) => items.length));
  return { bytes: { before: Buffer.byteLength(original), after: Buffer.byteLength(candidate) }, ...(header.length ? { header } : {}),
    ...(Object.keys(listed).length ? { sources: listed } : {}), ...(aliases.length ? { aliases } : {}) };
}

/** The change list as text, so that a bounded page can carry any part of it.
 * Values keep their stored form, signed zero included. */
export const serializeRepair = description => `${serializeSources(description)}\n`;

/** One line for a draft descriptor and a result: what kind of change, never a value. */
export function summarizeRepair(description) {
  const said = [], plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
  if (description.header?.length) said.push(`${description.header.map(item => item.field).join(', ')} removed`);
  const { removed = [], stripped = [], added = [] } = description.sources ?? {};
  if (stripped.length) said.push(`hashes removed from ${plural(stripped.length, 'source')}`);
  if (removed.length) said.push(`${plural(removed.length, 'source')} removed`);
  if (added.length) said.push(`${plural(added.length, 'source')} supplied`);
  if (description.aliases?.length) said.push(`aliases changed in ${plural(description.aliases.length, 'section')}`);
  return `Metadata repair: ${said.join('; ')} (${description.bytes.before} to ${description.bytes.after} bytes).`.slice(0, 1024);
}
