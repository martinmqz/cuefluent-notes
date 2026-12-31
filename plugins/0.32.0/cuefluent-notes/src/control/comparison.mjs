import { CONTROL_LIMITS } from '../client/control-server.mjs';
import { fail } from '../core/errors.mjs';
import { NOTE_PROFILE } from '../notes/profile.mjs';
import { hashBytes } from '../storage/files.mjs';
import { inspectLibrary } from './library-review.mjs';
import { REVIEW_PAGE_BYTES } from './review.mjs';

const CURSOR = '^([a-f0-9]{64}):([a-f0-9]{64}):([0-9]):(0|[1-9][0-9]{0,7})$';
const CURSOR_LENGTH = 140;
const REQUEST_HEADROOM = 1024;
export const comparisonCursor = { type: 'string', maxLength: CURSOR_LENGTH, pattern: CURSOR };
export const invalid = () => fail('LIBRARY_REVIEW_ARGUMENT', 'Use the exact review scope and bounded comparison inputs.');
const changed = () => fail('LIBRARY_REVIEW_CHANGED', 'Restart the library comparison with the current inventory and complete proposal.');
export const object = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });
export const string = maxLength => ({ type: 'string', minLength: 1, maxLength });
export const position = { type: 'integer', minimum: 1, maximum: NOTE_PROFILE.sections, description: 'One-based H2 position within this note.' };

export function line(value, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)) invalid();
  return value;
}
export function ordinal(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > NOTE_PROFILE.sections) invalid();
  return value;
}
export function items(list, limit, parse) {
  if (!Array.isArray(list) || list.length > limit || Reflect.ownKeys(list).length !== list.length + 1) invalid();
  return Array.from({ length: list.length }, (_, i) => {
    const item = Object.getOwnPropertyDescriptor(list, i);
    if (!item?.enumerable || !Object.hasOwn(item, 'value')) invalid();
    return parse(item.value);
  });
}

function cursorFor(proposal, revision, part, offset) {
  const position = ':' + revision + ':' + part + ':' + offset;
  return hashBytes(proposal + position) + position;
}

// Bind all validated inputs before inspecting the inventory, including their
// order. The revision below also binds each page to the complete output.
export function comparisonPosition(args, inputs) {
  const identity = JSON.stringify(inputs);
  // Reserve space for the continuation and ordinary MCP framing on page one.
  if (Buffer.byteLength(identity) > CONTROL_LIMITS.requestBytes - REQUEST_HEADROOM)
    fail('CONTROL_REQUEST_LIMIT', 'Leave room for the continuation when selecting comparison inputs.');
  const proposal = hashBytes(identity);
  let part = 0, offset = 0, revision;
  if ('cursor' in args) {
    const match = new RegExp(CURSOR).exec(line(args.cursor, CURSOR_LENGTH));
    if (!match) invalid();
    revision = match[2]; part = Number(match[3]); offset = Number(match[4]);
    if (args.cursor !== cursorFor(proposal, revision, part, offset)) changed();
  }
  return { proposal, part, offset, revision };
}

export const json = value => Buffer.from(JSON.stringify(value));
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

// Neither comparison reserves a run. Reinspect the authorized scope on every
// page and reject concurrent changes before releasing any of its contents.
export async function previewComparison(store, args, options, build) {
  if (!store) return { state: 'unconfigured', message: 'Set up a note destination first.' };
  const { project, single, scan, snapshot, verifySettings } = await inspectLibrary(store, args.review, { ...options, revalidate: true });
  if (single) invalid();
  const { summary, parts } = await build(scan, project);
  const result = page({ state: 'previewed', projectId: project.id, proposal: args.proposal, snapshot,
    desktopSearch: 'unchecked', ...summary }, parts, args);
  if (!await scan.verifyInventory()) changed();
  await verifySettings();
  return result;
}
