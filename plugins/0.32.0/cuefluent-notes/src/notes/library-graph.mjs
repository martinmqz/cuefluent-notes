import { NOTE_PROFILE } from './profile.mjs';
import { librarySectionForFragment, resolveLibraryReference } from './library-analysis.mjs';

const incoming = () => ({ occurrences: 0, retained: 0, internal: 0, departing: 0, logs: 0, sources: 0, unresolved: 0 });
const possibleIncoming = () => ({ occurrences: 0, sources: 0, logs: 0, ambiguous: 0 });
const outgoing = archive => ({ resolved: 0, attachments: 0, sources: 0, unresolved: 0, hints: 0, ambiguous: 0, external: 0,
  ...(archive ? { archived: 0, unchecked: 0 } : {}) });
const counts = archive => ({ incoming: incoming(), possibleIncoming: possibleIncoming(), outgoing: outgoing(archive),
  duplicateIds: 0, sharedIds: 0, sharedAliases: 0, repeatedSections: 0, sharedAttachments: 0 });
const basename = name => name.slice(name.lastIndexOf('/') + 1).normalize('NFC').toLowerCase();
const readable = file => file?.analysis && file.analysis.health.status !== 'unreadable';
// An inspected but invalid file still has an inventory row. Its spelling
// alone cannot verify a destination or supply a peer's identity.
const valid = file => readable(file) && ['absent', 'supported'].includes(file.analysis.health.status)
  && !file.analysis.gaps.includes('note-invalid');
const location = reference => reference.sourceIndex !== undefined ? { sourceIndex: reference.sourceIndex }
  : reference.line !== undefined ? { line: reference.line } : {};
const priorities = new Map([['repeated-section', 0], ['unresolved', 1], ['unchecked', 1],
  ['possible-incoming', 3], ['incoming', 4], ['outgoing', 4]]);
const priority = item => priorities.get(item.kind) ?? 2;

// Samples locate evidence, never replay a raw reference. Keep the most useful
// ones even when a page of links precedes a conflict or broken reference.
function detail(row, item) {
  const at = row.details.findIndex(previous => priority(item) < priority(previous));
  if ((at === -1 && row.details.length === 12) || Object.values(item).some(value => typeof value === 'string' && value.length > 512)
      || Buffer.byteLength(JSON.stringify(item)) > 512) {
    row.omitted++;
    return;
  }
  row.details.splice(at === -1 ? row.details.length : at, 0, item);
  if (row.details.length > 12) { row.details.pop(); row.omitted++; }
}

function group(index, key, item) {
  const values = index.get(key);
  if (values) values.push(item);
  else index.set(key, [item]);
}

// Aggregate once per filename. A missing path can suggest several notes but
// must never create an edge, multiply the report total or expand into pairs.
function possibleReference(bucket, totals, file, reference, disclose) {
  const ambiguous = bucket.matches > 1;
  for (const count of [bucket.possibleIncoming, totals.possibleIncoming]) {
    count.occurrences++;
    if (reference.kind === 'source') count.sources++;
    if (file.kind === 'log') count.logs++;
    if (ambiguous) count.ambiguous++;
  }
  if (disclose) detail(bucket, { kind: 'possible-incoming', reason: ambiguous ? 'ambiguous' : 'basename',
    target: file.name, reference: reference.kind,
    ...(reference.sourceIndex !== undefined ? { sourceIndex: reference.sourceIndex } : { relatedLine: reference.line }) });
}

// Find one visible counterpart per occurrence without enumerating all pairs.
// A repeated section in one note matters too. Aliases repeated only within
// one note are already reported by the ordinary metadata check.
function collisions(visible, totals, index, field, kind) {
  for (const members of index.values()) {
    if (members.length < 2) continue;
    const sections = field === 'repeatedSections', attachments = field === 'sharedAttachments';
    if (!sections && members.every(member => member.name === members[0].name)) continue;
    const first = members.find(member => visible.has(member.name));
    if (!first) continue;
    const second = members.find(member => member.name !== first.name && visible.has(member.name));
    const local = sections && !second ? members.find(member => member !== first && member.name === first.name) : null;
    if (attachments) totals.sharedAttachments++;
    for (const member of members) {
      const row = visible.get(member.name);
      if (!row) continue;
      row[field]++;
      if (!attachments) totals[field]++;
      let peer = member.name === first.name ? second : first;
      if (!peer && sections) peer = member === first ? local : first;
      detail(row, { kind, ...member.position, ...(peer ? { target: peer.name, ...(peer.position.line ? { relatedLine: peer.position.line } : {}) } : {}) });
    }
  }
}

/** Cross-note facts for one authorized scan. Inputs outside the selection may
 * establish incoming dependencies, but never contribute paths, lines, titles
 * or text to the returned rows. No resolver opens files or follows a URL. */
export function buildLibraryGraph(files, leaving = new Set(), archive, logCoverage = 'out-of-scope') {
  const byName = new Map(), visible = new Map(), targets = new Map(), basenames = new Map();
  const totals = { ...counts(archive), affectedTargets: 0, affectedReferences: 0, internalReferences: 0,
    logReferences: 0, logUnresolved: 0, ...(archive ? { logArchived: 0, logUnchecked: 0 } : {}), unresolvedReferences: 0 };
  // The report marks every coverage area partial on graph overflow. Size
  // the bounded passes up front so early links get the same coverage.
  let graphNodes = 0;
  for (const file of files) {
    if (readable(file)) graphNodes += file.analysis.references.length;
    if (file.kind === 'note' && file.selected && readable(file)) byName.set(file.name, { ...counts(archive), details: [], omitted: 0 });
    if (file.kind !== 'attachment' && !valid(file)) {
      // Preserve invalid or unreadable paths. An explicitly requested
      // missing path has only a scan placeholder and can still be stale.
      if (file.status !== 'missing') targets.set(file.name, null);
      continue;
    }
    targets.set(file.name, file);
    if (file.kind === 'note') {
      graphNodes += file.analysis.sections.length + file.analysis.health.aliases.length + file.analysis.ids.length;
      if (file.selected) visible.set(file.name, byName.get(file.name));
      if (file.analysis.log) continue;
      const key = basename(file.name);
      if (!basenames.has(key)) basenames.set(key, { matches: 0, rows: [], possibleIncoming: possibleIncoming(), details: [], omitted: 0 });
      const bucket = basenames.get(key);
      bucket.matches++;
      if (file.selected) bucket.rows.push(byName.get(file.name));
    }
  }

  const attachments = new Map(), assetIndexes = new Map(), sections = new Map(), aliases = new Map(), identities = new Map(), ids = new Map();
  const logArchive = logCoverage === 'complete' || logCoverage === 'partial' ? archive : undefined;
  const logsComplete = logCoverage === 'complete' && graphNodes <= NOTE_PROFILE.corpusNodes;
  let remaining = NOTE_PROFILE.corpusNodes;
  for (const file of files) {
    if (!readable(file)) continue;
    const { name, analysis } = file, row = byName.get(name), log = file.kind === 'log', owned = new Set();
    const approved = row && !analysis.log ? archive : undefined;
    for (const reference of analysis.references) {
      if (--remaining < 0) break;
      const resolved = resolveLibraryReference(name, reference, log && reference.kind === 'link' ? logArchive : approved);
      if (resolved.kind === 'archive') {
        const { archiveIndex, check } = resolved;
        if (check.status === 'unresolved') totals.unresolvedReferences++;
        // Protected links supply aggregate evidence only. They have no
        // selected row and never disclose a log location or archive index.
        if (log) {
          if (check.status === 'resolved') totals.logArchived++;
          else if (check.status === 'unchecked') totals.logUnchecked++;
          else totals.logUnresolved++;
          continue;
        }
        const position = { reference: reference.kind, ...location(reference), archiveIndex };
        if (check.status === 'resolved') {
          row.outgoing.resolved++;
          row.outgoing.archived++;
          if (reference.kind === 'source') row.outgoing.sources++;
          detail(row, { kind: 'outgoing', ...position });
        } else {
          row.outgoing[check.status]++;
          detail(row, { kind: check.status, ...position, reason: check.reason });
        }
        continue;
      }
      if (resolved.kind === 'external') {
        if (row) row.outgoing.external++;
        continue;
      }
      const target = targets.get(resolved.target), destination = byName.get(resolved.target);
      const attachment = resolved.kind === 'attachment' && target?.kind === 'attachment' && target.status === 'present';
      // Number assets only as the selection encounters them. An attachment's
      // path and the number of unrelated files are outside the report.
      if (attachment && row && !assetIndexes.has(target.name)) assetIndexes.set(target.name, assetIndexes.size);
      const position = attachment && row ? { ...location(reference), attachmentIndex: assetIndexes.get(target.name) } : location(reference);
      // A PDF page or SVG fragment cannot be verified without opening the
      // asset. Its owner still needs the underlying file during restoration.
      if (attachment && !owned.has(target.name)) {
        group(attachments, target.name, { name, position });
        owned.add(target.name);
      }
      const note = resolved.kind === 'note' && readable(target);
      const section = note && resolved.fragment ? librarySectionForFragment(target.analysis, resolved.fragment) : null;
      if ((!attachment && !note) || (resolved.fragment && !section)) {
        // Only a complete protected inventory can establish that a path
        // inside logs/ is missing. The citing file's header cannot do that.
        const bucket = resolved.kind === 'note' && !targets.has(resolved.target) && (logsComplete || !/^logs\//i.test(resolved.target))
          ? basenames.get(basename(resolved.target)) : null;
        const matches = bucket?.matches ?? 0;
        const reason = reference.kind === 'hint' ? 'hint' : note || attachment ? 'fragment' : matches > 1 ? 'ambiguous' : matches ? 'basename' : 'unverified';
        if (bucket?.rows.length)
          possibleReference(bucket, totals, file, reference, visible.has(name) && !analysis.log);
        totals.unresolvedReferences++;
        if (log) totals.logUnresolved++;
        if (destination) destination.incoming.unresolved++;
        if (row) {
          row.outgoing.unresolved++;
          if (reason === 'hint' || reason === 'basename') row.outgoing.hints++;
          if (reason === 'ambiguous') row.outgoing.ambiguous++;
          detail(row, { kind: 'unresolved', reference: reference.kind, ...position, reason });
        }
        continue;
      }

      const source = reference.kind === 'source';
      if (row) {
        row.outgoing.resolved++;
        if (source) row.outgoing.sources++;
        if (attachment) row.outgoing.attachments++;
        if (attachment || destination) detail(row, { kind: 'outgoing', reference: reference.kind, ...position,
          ...(destination ? { target: target.name } : {}), ...(section ? { relatedLine: section.line } : {}) });
      }
      if (!destination) continue;
      const incoming = destination.incoming;
      incoming.occurrences++;
      if (source) incoming.sources++;
      if (log) { incoming.logs++; totals.logReferences++; }
      if (!leaving.has(name)) {
        incoming.retained++;
        if (leaving.has(target.name)) {
          if (incoming.retained === 1) totals.affectedTargets++;
          totals.affectedReferences++;
        }
      } else if (leaving.has(target.name)) { incoming.internal++; totals.internalReferences++; }
      else incoming.departing++;
      if (visible.has(name)) detail(destination, { kind: 'incoming', reference: reference.kind, target: name,
        ...(section ? { line: section.line } : {}), ...(reference.line ? { relatedLine: reference.line } : {}) });
    }
    if (log || !valid(file)) continue;
    if (analysis.health.id) group(identities, analysis.health.id, { name, position: {} });
    for (const { fingerprint, line } of analysis.sections) {
      if (--remaining < 0) break;
      if (fingerprint) group(sections, fingerprint, { name, position: { line } });
    }
    for (const { key, alias, line } of analysis.health.aliases) {
      if (--remaining < 0) break;
      group(aliases, key, { name, position: { alias, line } });
    }
    const seen = new Set();
    for (const id of analysis.ids) {
      if (--remaining < 0) break;
      const key = id.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      group(ids, key, { name, position: { id } });
    }
  }
  for (const bucket of basenames.values()) {
    if (!bucket.possibleIncoming.occurrences) continue;
    for (const row of bucket.rows) {
      row.possibleIncoming = { ...bucket.possibleIncoming };
      for (const item of bucket.details) detail(row, item);
      row.omitted += bucket.omitted;
    }
  }
  collisions(visible, totals, identities, 'duplicateIds', 'duplicate-id');
  collisions(visible, totals, ids, 'sharedIds', 'shared-id');
  collisions(visible, totals, aliases, 'sharedAliases', 'shared-alias');
  collisions(visible, totals, sections, 'repeatedSections', 'repeated-section');
  collisions(visible, totals, attachments, 'sharedAttachments', 'shared-attachment');
  for (const row of byName.values()) {
    for (const direction of ['incoming', 'outgoing']) {
      for (const [key, value] of Object.entries(row[direction])) totals[direction][key] += value;
    }
    while (Buffer.byteLength(JSON.stringify(row.details)) > 2048) { row.details.pop(); row.omitted++; }
  }
  return { byName, totals, partial: remaining < 0 };
}
