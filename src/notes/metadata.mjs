import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isAlias, isMap, isScalar, isSeq, Pair, parseDocument, Scalar, visit as visitYaml } from 'yaml';
import { fail } from '../core/errors.mjs';
import { SEMVER_VERSION_PATTERN } from '../core/version.mjs';
import { decodeNote, noteNewline, NOTE_PROFILE as P } from './profile.mjs';
import { parseMarkdown } from './markdown.mjs';

const idPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const hashPattern = /^sha256:[a-f0-9]{64}$/;
const marker = /<!--[\t \r\n]*cuefluent(?=[\t \r\n]|-->|$)/giu;
const block = /^(?:\uFEFF)?[ \t\r\n]*?( {0,3}<!-- cuefluent[ \t]*(?:\r\n|\r|\n)([\s\S]*?)(?:\r\n|\r|\n) {0,3}-->[ \t]*(?:(?:\r\n|\r|\n)|$))/;
const plain = value => value !== null && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const keyAllowed = key => /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(key) && !['__proto__', 'constructor', 'prototype'].includes(key);
const text = (value, max = 256) => typeof value === 'string' && value.length > 0 && value.length <= max && value.trim() === value && !/\p{Cc}/u.test(value);
const requireValue = condition => { if (!condition) fail('NOTE_METADATA_INVALID', 'Invalid note metadata; preserve the existing bytes.'); };

export function isNoteTimestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return false;
  if (!calendarDate(value.slice(0, 10)) || +value.slice(11, 13) > 23 || +value.slice(14, 16) > 59 || +value.slice(17, 19) > 59) return false;
  const offset = /[+-](\d{2}):(\d{2})$/.exec(value);
  return (!offset || (+offset[1] <= 23 && +offset[2] <= 59)) && Number.isFinite(Date.parse(value));
}
function calendarDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
function timezone(value) {
  if (!text(value, 128) || /^[+-]/.test(value)) return false;
  try { new Intl.DateTimeFormat('en', { timeZone: value }); return true; } catch { return false; }
}

/** Clone only bounded inert data, rejecting accessors, aliases and unsafe keys. */
function dataValue(input, canonical = false, capacityCode = 'NOTE_METADATA_INVALID') {
  let nodes = 0;
  const capacity = condition => { if (!condition) fail(capacityCode, 'The metadata exceeds its supported structural capacity. Preserve the input and existing note.'); };
  function visit(value, depth) {
    capacity(++nodes <= P.metadataNodes && depth <= P.metadataDepth);
    if (value === null || typeof value === 'boolean') return value;
    if (typeof value === 'number') { requireValue(Number.isFinite(value)); return value; }
    if (typeof value === 'string') {
      capacity(value.length <= P.metadataString);
      requireValue(!/(?![\t\n\r])[\p{Cc}\p{Cs}]/u.test(value) && !/<!--|-->|--!>/.test(value));
      if (canonical) requireValue(!/[\uFFFE\uFFFF]/u.test(value));
      return value;
    }
    requireValue(Array.isArray(value) ? Object.getPrototypeOf(value) === Array.prototype : plain(value));
    const descriptors = Object.getOwnPropertyDescriptors(value), keys = Reflect.ownKeys(descriptors);
    if (Array.isArray(value)) {
      capacity(value.length <= P.metadataItems); requireValue(keys.length === value.length + 1);
      return Object.freeze(Array.from({ length: value.length }, (_, index) => {
        const descriptor = descriptors[index]; requireValue(descriptor && descriptor.enumerable && Object.hasOwn(descriptor, 'value'));
        return visit(descriptor.value, depth + 1);
      }));
    }
    capacity(keys.length <= P.metadataItems); requireValue(keys.every(key => typeof key === 'string' && keyAllowed(key)));
    return Object.freeze(Object.fromEntries((canonical ? keys.sort() : keys).map(key => {
      const descriptor = descriptors[key]; requireValue(descriptor.enumerable && Object.hasOwn(descriptor, 'value'));
      visit(key, depth + 1); return [key, visit(descriptor.value, depth + 1)];
    })));
  }
  requireValue(plain(input)); return visit(input, 0);
}

/** Provenance describes a source; it never grants access to that source. */
export function noteSourceIdentity(source) {
  return sourceIdentity(dataValue(source));
}
function sourceIdentity(source) {
  requireValue(plain(source));
  let identity;
  if (source.type === 'session') {
    requireValue(['claude', 'codex'].includes(source.client) && typeof source.session_id === 'string' && idPattern.test(source.session_id) && typeof source.unit_id === 'string' && idPattern.test(source.unit_id) && typeof source.revision === 'string' && /^[a-f0-9]{64}$/.test(source.revision));
    identity = ['session', source.client, source.session_id, source.unit_id, source.revision];
    if (Object.hasOwn(source, 'raw_ref')) requireValue(text(source.raw_ref, 2048));
  } else {
    requireValue(source.type === 'document' && text(source.ref, 2048));
    if (Object.hasOwn(source, 'locator')) requireValue(text(source.locator, P.metadataString));
    if (Object.hasOwn(source, 'version')) requireValue(text(source.version));
    identity = ['document', source.ref, source.locator ?? null, source.version ?? null, source.source_hash ?? null];
  }
  if (Object.hasOwn(source, 'source_hash')) requireValue(typeof source.source_hash === 'string' && hashPattern.test(source.source_hash));
  return JSON.stringify(identity);
}

/** A submitted source has only these fields. Each is part of the document
 * identity, so two submissions with one identity are the same descriptor. */
export const SUBMITTED_SOURCE_FIELDS = Object.freeze(['type', 'ref', 'locator', 'version']);
export const SOURCE_LOCATOR_TARGET = 120;
export const SOURCE_LOCATOR_LENGTH = 512;
// Rooted, home, drive, UNC and file: forms name a place on one machine. The
// forms are checked on every platform: notes travel between them.
const localReference = /^(?:[\\/~]|[A-Za-z]:|file:)/i;
/** Whether a source ref names a place on one machine instead of a portable reference. */
export const isLocalSourceReference = ref => typeof ref === 'string' && localReference.test(ref);

// Schema 1 bounds every collection, including unknown extension fields. Keep
// the first list in its original location. Only the storage layer sees pages:
// review, identity checks and repair indexes all use one ordered source list.
const SOURCE_PAGES = 'cuefluent_source_pages_v1';
// A document descriptor costs at least a mapping, two keys and two values.
// This is a ceiling for indexes and comparisons, not a promise of capacity.
export const SOURCE_SLOTS = Math.floor(P.metadataNodes / 5);

function unpackSources(value) {
  if (!Object.hasOwn(value, SOURCE_PAGES)) return value;
  const { [SOURCE_PAGES]: pages, ...metadata } = value;
  requireValue(Array.isArray(value.sources) && value.sources.length === P.metadataItems);
  requireValue(Array.isArray(pages) && pages.length > 0);
  pages.forEach((page, index) => requireValue(Array.isArray(page) && page.length > 0 &&
    (index === pages.length - 1 || page.length === P.metadataItems)));
  return Object.freeze({ ...metadata, sources: Object.freeze(value.sources.concat(...pages)) });
}

/** Encode a logical header assembled from already inspected data. */
export function packSources(value) {
  if (!value.sources || value.sources.length <= P.metadataItems) return value;
  requireValue(!Object.hasOwn(value, SOURCE_PAGES));
  const pages = [];
  for (let i = P.metadataItems; i < value.sources.length; i += P.metadataItems) pages.push(value.sources.slice(i, i + P.metadataItems));
  return { ...value, sources: value.sources.slice(0, P.metadataItems), [SOURCE_PAGES]: pages };
}

/** Modify the same YAML nodes across page boundaries so retained entries keep
 * their comments, scalar spelling and collection style. */
export function editSourceNodes(document, edit) {
  const first = document.get('sources', true) ?? document.createNode([]);
  const more = document.get(SOURCE_PAGES, true) ?? document.createNode([]);
  const lists = [first, ...more.items];
  const items = edit(lists.flatMap(list => list.items));
  if (!items.length) { document.delete('sources'); document.delete(SOURCE_PAGES); return; }
  const packed = packSources({ sources: items });
  first.items = packed.sources;
  if (!document.has('sources')) document.set('sources', first);
  if (!packed[SOURCE_PAGES]) { document.delete(SOURCE_PAGES); return; }
  more.items = packed[SOURCE_PAGES].map((page, index) => {
    const list = more.items[index] ?? document.createNode([]);
    list.items = page;
    return list;
  });
  if (!document.has(SOURCE_PAGES)) document.set(SOURCE_PAGES, more);
}

/** The supplied sources a note does not already cite, in submission order. */
function sourceAdditions(existing, supplied) {
  const identities = new Set(existing.map(sourceIdentity)), additions = [];
  for (const source of supplied) {
    const identity = sourceIdentity(source);
    if (identities.has(identity)) continue;
    identities.add(identity); additions.push(source);
  }
  return additions;
}

/** Shared writer/validator policy: every earlier source stays exactly as it
 * was, in order, followed only by newly submitted document sources. */
export function isSourceAppend(previous, current) {
  try {
    if (!Array.isArray(previous) || !Array.isArray(current) || current.length < previous.length ||
        current.length > SOURCE_SLOTS || current.length - previous.length > P.metadataItems) return false;
    for (let index = 0; index < previous.length; index++) if (!isDeepStrictEqual(previous[index], current[index])) return false;
    const added = current.slice(previous.length);
    return validateDocumentSources(added).length === added.length;
  } catch { return false; }
}

const checkedSources = new WeakSet();
/** Assistant-provided provenance is bounded descriptive document data, never
 * native session authority or replacement of writer-owned note metadata. Stored
 * metadata keeps the wider schema-1 source shape; only submissions are closed. */
export function validateDocumentSources(input) {
  if (checkedSources.has(input)) return input;
  const result = documentSources(input, SOURCE_LOCATOR_LENGTH);
  checkedSources.add(result);
  return result;
}

/** Repair intake can check the descriptor shape before it reads the note.
 * Only planSources can decide whether a longer locator is already there.
 * Never cache these descriptors as validated additions. */
export function validateReplacementSource(input) {
  return documentSources([input], P.metadataString)[0];
}

function documentSources(input, locatorLimit) {
  if (Array.isArray(input) && input.length > P.metadataItems) fail('NOTE_SOURCE_LIMIT', 'Too many supplied sources. Preserve the input and use the supported source bound.');
  // A locator over its limit is that refusal at any length, so it is read here,
  // as plain data, before the structural bound on every metadata string applies.
  if (Array.isArray(input)) for (let index = 0; index < input.length; index++) {
    const source = Object.getOwnPropertyDescriptor(input, index)?.value;
    const locator = plain(source) ? Object.getOwnPropertyDescriptor(source, 'locator')?.value : undefined;
    if (typeof locator === 'string' && locator.length > locatorLimit) {
      fail('NOTE_SOURCE_LOCATOR', locatorLimit === SOURCE_LOCATOR_LENGTH
        ? `A new or edited source locator is limited to ${locatorLimit} UTF-16 code units. Give a concise position within the source.`
        : `A path correction can preserve an existing locator of up to ${locatorLimit} UTF-16 code units. Repeat the selected document's exact locator and version.`);
    }
  }
  try {
    const sources = dataValue({ sources: input }, true).sources;
    requireValue(Array.isArray(sources));
    for (const source of sources) {
      requireValue(plain(source) && source.type === 'document');
      if (!Object.keys(source).every(key => SUBMITTED_SOURCE_FIELDS.includes(key))) fail('NOTE_SOURCE_FIELD', 'A supplied source accepts only type, ref, locator and version. Leave out hashes, session identities and every other field.');
      requireValue(text(source.ref, 2048));
      if (localReference.test(source.ref)) fail('NOTE_SOURCE_REFERENCE', 'A source ref must be a portable reference or a truthful descriptive label, not a local path or file URL.');
    }
    return Object.freeze(sourceAdditions([], sources));
  } catch (error) {
    if (error.code === 'NOTE_METADATA_INVALID') fail('NOTE_SOURCE_ARGUMENT', 'Invalid supplied source descriptor. Use bounded document fields without control characters, surrounding whitespace or comment delimiters.');
    throw error;
  }
}

/** Stable JSON for already-validated source data. Preserve signed zero as well
 * as object-key independence for request identity and exact metadata previews. */
export function serializeSources(value) {
  if (Object.is(value, -0)) return '-0';
  if (Array.isArray(value)) return `[${value.map(serializeSources).join(',')}]`;
  if (plain(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${serializeSources(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

/** Validate the stored shape before joining source pages and checking identities. */
export function validateMetadata(input, capacityCode = 'NOTE_METADATA_INVALID') {
  const value = unpackSources(dataValue(input, false, capacityCode));
  requireValue(value.schema_version === 1 && typeof value.id === 'string' && idPattern.test(value.id));
  const optional = (record, key, check) => { if (Object.hasOwn(record, key)) requireValue(check(record[key])); };
  optional(value, 'type', item => typeof item === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(item));
  optional(value, 'created', isNoteTimestamp); optional(value, 'updated', isNoteTimestamp);
  if (value.created && value.updated) requireValue(Date.parse(value.updated) >= Date.parse(value.created));
  if (Object.hasOwn(value, 'context')) {
    requireValue(plain(value.context)); optional(value.context, 'project', item => typeof item === 'string' && idPattern.test(item));
    for (const key of ['topics', 'entities']) optional(value.context, key, list => Array.isArray(list) && list.every(item => text(item)) && new Set(list).size === list.length);
  }
  if (Object.hasOwn(value, 'sources')) {
    requireValue(Array.isArray(value.sources)); const identities = value.sources.map(sourceIdentity);
    requireValue(new Set(identities).size === identities.length);
  }
  if (Object.hasOwn(value, 'series')) {
    requireValue(plain(value.series) && typeof value.series.id === 'string' && idPattern.test(value.series.id));
    optional(value.series, 'label', item => text(item));
  }
  optional(value, 'sprint', item => text(item, 128));
  if (Object.hasOwn(value, 'period')) requireValue(plain(value.period) && calendarDate(value.period.start) && calendarDate(value.period.end) && value.period.start <= value.period.end && timezone(value.period.timezone));
  if (Object.hasOwn(value, 'generation')) {
    requireValue(plain(value.generation)); optional(value.generation, 'skill_version', item => typeof item === 'string' && SEMVER_VERSION_PATTERN.test(item));
    optional(value.generation, 'content_hash', item => typeof item === 'string' && hashPattern.test(item));
  }
  return value;
}

function decimal(value) {
  if (/^[+-]?0[xo]/i.test(value)) {
    const sign = value.startsWith('-') ? -1n : 1n; return decimal(String(sign * BigInt(value.replace(/^[+-]/, ''))));
  }
  const parts = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(value);
  requireValue(parts); const digits = (parts[2] + (parts[3] ?? '')).replace(/^0+/, '');
  if (!digits) return parts[1] === '-' ? '-0' : '0';
  const significant = digits.replace(/0+$/, '');
  return `${parts[1] === '-' ? '-' : ''}${significant}e${BigInt(parts[4] ?? 0) - BigInt((parts[3] ?? '').length) + BigInt(digits.length - significant.length)}`;
}

function parseYaml(payload) {
  requireValue(Buffer.byteLength(payload) <= P.metadataBytes);
  const document = parseDocument(payload.replace(/\r\n?/g, '\n'), { version: '1.2', schema: 'core', uniqueKeys: true, strict: true, prettyErrors: false });
  requireValue(!document.errors.length && !document.warnings.length && isMap(document.contents) && !document.directives?.yaml.explicit && !document.directives?.docStart && !document.directives?.docEnd);
  const queue = [[document.contents, 0]]; let nodes = 0;
  while (queue.length) {
    const [node, depth] = queue.pop(); requireValue(++nodes <= P.metadataNodes && depth <= P.metadataDepth);
    if (node === null) continue;
    requireValue(!isAlias(node) && !node.anchor && !node.tag);
    if (isMap(node)) {
      requireValue(node.items.length <= P.metadataItems);
      for (const pair of node.items) { requireValue(isScalar(pair.key) && typeof pair.key.value === 'string' && keyAllowed(pair.key.value)); queue.push([pair.key, depth + 1], [pair.value, depth + 1]); }
    } else if (isSeq(node)) {
      requireValue(node.items.length <= P.metadataItems); for (const item of node.items) queue.push([item, depth + 1]);
    } else {
      requireValue(isScalar(node));
      if (typeof node.value === 'number') requireValue(Number.isFinite(node.value) && decimal(node.source) === decimal(Object.is(node.value, -0) ? '-0' : String(node.value)));
    }
  }
  const value = dataValue(document.toJS({ maxAliasCount: 0 }));
  if (value.schema_version === 1) for (const key of ['created', 'updated']) {
    if (document.has(key)) requireValue([Scalar.QUOTE_SINGLE, Scalar.QUOTE_DOUBLE].includes(document.get(key, true)?.type));
  }
  return { value, document };
}

/** Mask actual block code and paired inline code; raw HTML comments remain raw. */
export function lineStarts(source) {
  const starts = [0];
  for (const match of source.matchAll(/\r\n|\r|\n/g)) starts.push(match.index + match[0].length);
  return starts;
}
function activeMarkers(source, tokens) {
  const starts = lineStarts(source);
  const ranges = [];
  for (const token of tokens) if (['fence', 'code_block'].includes(token.type) && token.map) ranges.push([starts[token.map[0]], starts[token.map[1]] ?? source.length]);
  let masked = source.split('');
  for (const [from, to] of ranges) for (let i = from; i < to; i++) if (!/[\r\n]/.test(masked[i])) masked[i] = ' ';
  // Only parser-confirmed inline code can hide a marker. Backticks inside
  // HTML/YAML, link destinations and reference titles are not code delimiters.
  for (const token of tokens) {
    if (token.type !== 'inline' || !token.map) continue;
    const from = starts[token.map[0]], to = starts[token.map[1]] ?? source.length;
    const raw = source.slice(from, to); let cursor = 0;
    const code = [];
    const visit = items => { for (const item of items) { if (item.type === 'code_inline') code.push(item); if (item.children) visit(item.children); } };
    visit(token.children ?? []);
    for (const item of code) {
      const delimiter = item.markup; let opening = cursor, found = false;
      while ((opening = raw.indexOf(delimiter, opening)) !== -1) {
        if (raw[opening - 1] === '`' || raw[opening + delimiter.length] === '`') { opening += delimiter.length; continue; }
        let close = opening + delimiter.length;
        while ((close = raw.indexOf(delimiter, close)) !== -1) {
          if (raw[close - 1] !== '`' && raw[close + delimiter.length] !== '`') break;
          close += delimiter.length;
        }
        if (close === -1) break;
        let content = raw.slice(opening + delimiter.length, close).replace(/\r\n|\r|\n/g, ' ');
        if (/^ .* $/.test(content) && /[^ ]/.test(content)) content = content.slice(1, -1);
        if (content === item.content) {
          for (let n = from + opening; n < from + close + delimiter.length; n++) if (!/[\r\n]/.test(masked[n])) masked[n] = ' ';
          cursor = close + delimiter.length; found = true; break;
        }
        opening = close + delimiter.length;
      }
      if (!found) break; // Unlocated code is conservatively left inspectable.
    }
  }
  const text = masked.join('');
  const matches = [...text.matchAll(marker)].filter(match => {
    let slashes = 0; for (let i = match.index - 1; source[i] === '\\'; i--) slashes++;
    return slashes % 2 === 0;
  });
  let htmlCount = 0;
  const visit = items => { for (const token of items) { if (['html_block', 'html_inline'].includes(token.type)) htmlCount += [...token.content.matchAll(marker)].length; if (token.children) visit(token.children); } };
  visit(tokens);
  return { matches, count: Math.max(matches.length, htmlCount) };
}

export function inspectMetadata(input, syntax) {
  const source = decodeNote(input), absent = { status: 'absent', value: null, raw: null, start: null, end: null, diagnostics: [] };
  if (!/cuefluent/i.test(source) || !source.includes('<!--')) return Object.freeze(absent);
  const { tokens } = syntax ?? parseMarkdown(source), active = activeMarkers(source, tokens);
  if (!active.count) return Object.freeze(absent);
  const invalid = reason => Object.freeze({ ...absent, status: 'invalid', diagnostics: [reason] });
  if (Buffer.byteLength(source) > P.metadataSourceBytes) return invalid('metadata-input-limit');
  const matched = block.exec(source);
  if (active.count !== 1 || !matched) return invalid(active.count > 1 ? 'metadata-duplicate' : 'metadata-placement-or-syntax');
  const raw = matched[1], start = matched[0].length - raw.length, end = matched[0].length;
  if (Buffer.byteLength(raw) > P.metadataBytes || /<!--|-->|--!>/.test(matched[2])) return invalid('metadata-size-or-delimiter');
  try {
    const { value } = parseYaml(matched[2]);
    requireValue(Number.isSafeInteger(value.schema_version) && value.schema_version >= 1);
    if (value.schema_version !== 1) return Object.freeze({ status: 'unsupported', value: null, raw, start, end, diagnostics: ['metadata-version'] });
    return Object.freeze({ status: 'supported', value: validateMetadata(value), raw, start, end, diagnostics: [] });
  } catch { return invalid('metadata-invalid'); }
}

function withoutMetadata(source, inspection) {
  return inspection.raw === null ? source : source.slice(inspection.end);
}
/** Visible authored content, retaining any prefix and exact newline style.
 * A supplied inspection belongs to these exact input bytes. */
export function noteContent(input, inspection = inspectMetadata(input)) {
  const source = decodeNote(input);
  if (inspection.status === 'invalid') fail('NOTE_METADATA_INVALID', 'Malformed metadata cannot be hidden in a review.');
  return (inspection.raw === null ? '' : source.slice(0, inspection.start)) + withoutMetadata(source, inspection);
}
function quoted(value) { const scalar = new Scalar(value); scalar.type = Scalar.QUOTE_DOUBLE; return scalar; }
function quoteSourceStrings(node) {
  visitYaml(node, { Scalar(_key, value) { if (typeof value.value === 'string') value.type = Scalar.QUOTE_DOUBLE; } });
  return node;
}
const KEY_SPELLINGS = [Scalar.PLAIN, Scalar.QUOTE_DOUBLE, Scalar.QUOTE_SINGLE];
/** Make the source entry `node` hold exactly `descriptor` in its own layout. Its
 * collection style, its key order and the spelling of its keys stay; a value
 * that stays keeps its spelling and comments; a value that changes is
 * double-quoted, as every new source string is so that YAML 1.1 and 1.2 readers
 * agree on it, and keeps the comments of the one it replaces; a new key is
 * spelled like the entry's first key; and a key the descriptor lacks goes with
 * its value. A comment that went with a dropped key is lost, which the caller
 * refuses. */
function restyleSourceNode(node, descriptor) {
  const remaining = new Map(Object.entries(descriptor));
  const first = node.items.find(pair => isScalar(pair.key))?.key, keyType = KEY_SPELLINGS.includes(first?.type) ? first.type : Scalar.PLAIN;
  node.items = node.items.filter(pair => isScalar(pair.key) && remaining.has(pair.key.value));
  for (const pair of node.items) {
    const value = remaining.get(pair.key.value); remaining.delete(pair.key.value);
    if (isScalar(pair.value) && pair.value.value === value) continue;
    const scalar = quoted(value);
    if (isScalar(pair.value)) for (const key of ['comment', 'commentBefore', 'spaceBefore']) if (pair.value[key] !== undefined) scalar[key] = pair.value[key];
    pair.value = scalar;
  }
  for (const [key, value] of remaining) { const name = new Scalar(key); name.type = keyType; node.items.push(new Pair(name, quoted(value))); }
  return node;
}

/** The one YAML formatter. `any` keeps each collection in its own style. */
const payloadText = (document, collectionStyle) => document.toString({ lineWidth: 0, collectionStyle, flowCollectionPadding: false, doubleQuotedAsJSON: true });

function renderMetadata(document, expandedMetadata, newline, preserveLayoutOnOverflow = false, sourceUpdate = false) {
  requireValue(typeof expandedMetadata === 'boolean');
  const expected = validateMetadata(document.toJS({ maxAliasCount: 0 }), sourceUpdate ? 'NOTE_SOURCE_LIMIT' : 'NOTE_METADATA_INVALID'), candidate = document.clone();
  // Flow style must spell out blank sequence items and escape multiline strings.
  // Preserve comments even when they need additional lines in compact output.
  if (!expandedMetadata) visitYaml(candidate, { Scalar(_key, node) {
    if (node.value === null) node.source = undefined;
    if (typeof node.value !== 'string') return;
    // Some libyaml readers reject plain colons in flow collections, even in time ranges.
    const plainStyle = node.type === Scalar.PLAIN || node.type === undefined;
    if (/[\r\n]/.test(node.value) || (plainStyle && node.value.includes(':'))) node.type = Scalar.QUOTE_DOUBLE;
  } });
  const serialize = (value, collectionStyle) => {
    return `<!-- cuefluent\n${payloadText(value, collectionStyle)}-->\n`.replace(/\n/g, newline);
  };
  let raw = serialize(candidate, expandedMetadata ? 'block' : 'flow');
  // Escaping or indentation can exceed the fixed metadata limit in either
  // format. A formatting preference must not prevent an otherwise valid edit.
  if (preserveLayoutOnOverflow && Buffer.byteLength(raw) > P.metadataBytes) raw = serialize(document, 'any');
  if (sourceUpdate && Buffer.byteLength(raw) > P.metadataBytes) fail('NOTE_SOURCE_LIMIT', 'The resulting source metadata exceeds its byte limit. Preserve the note and supplied sources: a save never truncates metadata to fit. Only a metadata repair the user asks for can consolidate or remove selected sources.');
  const rendered = inspectMetadata(raw);
  requireValue(rendered.status === 'supported' && isDeepStrictEqual(rendered.value, expected));
  return raw;
}

const wrapper = /^( {0,3}<!-- cuefluent[ \t]*(?:\r\n|\r|\n))([\s\S]*?)((?:\r\n|\r|\n) {0,3}-->[ \t]*(?:\r\n|\r|\n)?)$/;
function yamlComments(document) {
  const found = [], note = node => { for (const key of ['commentBefore', 'comment']) if (typeof node?.[key] === 'string') found.push(node[key]); };
  note(document); visitYaml(document, { Node(_key, node) { note(node); } });
  return found.sort();
}
/** Rewrite a supported header after `edit` removed or replaced nodes of its
 * parsed document. The wrapper lines, key order, each collection's own style and
 * the style of every untouched scalar stay as they are; the project's formatting
 * preference plays no part. `edit` receives the document and a factory for a
 * source node holding a descriptor: given the entry it replaces, the node is
 * that entry restyled to the descriptor.
 * `edit` returns the value the header must then hold. A result that does not
 * read back as exactly that value, loses a YAML comment or outgrows the header
 * limit is refused instead of being written in another layout. */
export function editMetadata(raw, edit) {
  const parts = wrapper.exec(raw); requireValue(parts);
  const { document } = parseYaml(parts[2]), comments = yamlComments(document);
  const expected = validateMetadata(edit(document, (descriptor, replaced) => restyleSourceNode(replaced, descriptor)));
  const refuse = () => fail('NOTE_REPAIR_LAYOUT', 'The header cannot hold this repair in its existing layout. Preserve the note unchanged.');
  if (!isDeepStrictEqual(yamlComments(document), comments)) refuse();
  // When a removal shifts entries between pages, YAML would silently render
  // a block mapping in flow style if its new parent is a flow sequence.
  const lists = [document.get('sources', true), ...(document.get(SOURCE_PAGES, true)?.items ?? [])];
  if (lists.some(list => list?.flow && list.items.some(item => !item.flow))) refuse();
  const payload = payloadText(document, 'any').replace(/\n$/, '');
  const next = parts[1] + payload.replace(/\n/g, noteNewline(raw)) + parts[3], rendered = inspectMetadata(next);
  if (Buffer.byteLength(next) > P.metadataBytes || rendered.status !== 'supported' || rendered.raw !== next || !isDeepStrictEqual(rendered.value, expected)) refuse();
  return next;
}

/** Existing metadata owns identity/descriptions. Agent-supplied replacements do
 * not overwrite it; explicit document sources append without losing information. */
export function preserveMetadata(originalInput, proposedInput, { usefulChange, updated, skillVersion, expandedMetadata = false, sources = [] } = {}) {
  const original = decodeNote(originalInput), proposed = decodeNote(proposedInput);
  const before = inspectMetadata(original), after = inspectMetadata(proposed);
  const supplied = validateDocumentSources(sources);
  if (supplied.length && before.status !== 'supported') {
    if (before.status === 'invalid') fail('NOTE_METADATA_INVALID', 'Malformed metadata cannot be repaired by a note update.');
    fail('NOTE_SOURCES_UNSUPPORTED', 'New sources require existing supported Cuefluent metadata. Preserve this note without enriching or replacing its metadata.');
  }
  const additions = supplied.length ? sourceAdditions(before.value.sources ?? [], supplied) : [];
  const sourcesChanged = additions.length > 0;
  if (sourcesChanged && usefulChange === false) fail('NOTE_SOURCE_ARGUMENT', 'New source metadata is a change; do not declare a source addition unchanged.');
  const unchanged = () => ({ bytes: Buffer.from(original), changed: false, diagnostics: before.diagnostics });
  if (!sourcesChanged && (original === proposed || usefulChange === false)) return unchanged();
  if (before.status === 'invalid' || after.status === 'invalid') fail('NOTE_METADATA_INVALID', 'Malformed metadata cannot be repaired by a note update.');
  const oldBody = withoutMetadata(original, before), newBody = withoutMetadata(proposed, after);
  if (oldBody === newBody && !sourcesChanged) return unchanged();
  const prefix = before.raw === null ? '' : original.slice(0, before.start);
  let raw = before.raw ?? '';
  if (before.status === 'supported') {
    const matched = block.exec(raw), { document } = parseYaml(matched[2]);
    if (sourcesChanged) {
      const sequence = document.get(SOURCE_PAGES, true)?.items.at(-1) ?? document.get('sources', true);
      const nodes = additions.map(source => quoteSourceStrings(document.createNode(source)));
      // Only an append within this sequence would move its trailing comment
      // past new sources. A full page keeps its own comment in place.
      if (sequence?.comment && sequence.items.length < P.metadataItems) { nodes[0].commentBefore = sequence.comment; sequence.comment = null; }
      editSourceNodes(document, items => items.concat(nodes));
    }
    if (updated !== undefined) {
      requireValue(isNoteTimestamp(updated));
      const current = document.get('updated', true);
      if (isScalar(current)) current.value = updated;
      else document.set('updated', quoted(updated));
    }
    if (skillVersion !== undefined) {
      requireValue(typeof skillVersion === 'string' && SEMVER_VERSION_PATTERN.test(skillVersion));
      if (!document.has('generation')) document.set('generation', document.createNode({}));
      const current = document.getIn(['generation', 'skill_version'], true);
      if (isScalar(current)) current.value = skillVersion;
      else document.setIn(['generation', 'skill_version'], skillVersion);
    }
    raw = renderMetadata(document, expandedMetadata, noteNewline(raw), true, sourcesChanged);
  }
  const bytes = Buffer.from(prefix + raw + newBody);
  return { bytes, changed: !bytes.equals(Buffer.from(original)), diagnostics: before.diagnostics };
}

export function createGeneratedNote(bodyInput, { id = randomUUID(), now, skillVersion, metadata = {}, expandedMetadata = false } = {}) {
  const body = decodeNote(bodyInput);
  metadata = dataValue(metadata);
  requireValue(inspectMetadata(body).status === 'absent' && isNoteTimestamp(now));
  const value = validateMetadata({ ...metadata, schema_version: 1, id, created: now, updated: now, generation: { ...metadata.generation, skill_version: skillVersion } }, metadata.sources?.length ? 'NOTE_SOURCE_LIMIT' : 'NOTE_METADATA_INVALID');
  const document = parseDocument(''); document.contents = document.createNode(packSources(value));
  document.set('created', quoted(now)); document.set('updated', quoted(now));
  if (document.has('sources')) quoteSourceStrings(document.get('sources', true));
  if (document.has(SOURCE_PAGES)) quoteSourceStrings(document.get(SOURCE_PAGES, true));
  const result = Buffer.from(renderMetadata(document, expandedMetadata, noteNewline(body), false, Boolean(value.sources?.length)) + body);
  requireValue(inspectMetadata(result).status === 'supported'); return result;
}
