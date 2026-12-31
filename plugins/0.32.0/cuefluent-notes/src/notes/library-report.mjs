import { fail } from '../core/errors.mjs';
import { analyzeLibraryNote } from './library-analysis.mjs';
import { buildLibraryGraph } from './library-graph.mjs';

const invalid = () => fail('LIBRARY_REVIEW_ARGUMENT', 'Use only reviewed ordinary notes and distinct retained summary destinations.');
const key = value => value.normalize('NFC').toLowerCase();
const count = () => ({ files: 0, sections: 0, bytes: 0 });
function add(total, { health }) {
  total.files++;
  total.sections += health.sections;
  total.bytes += health.bytes;
}
function gap(coverage, reason) {
  if (coverage.state === 'out-of-scope') return;
  if (!coverage.reasons.includes(reason)) coverage.reasons.push(reason);
  if (coverage.state === 'complete') coverage.state = 'partial';
}

// Folder and explicit paths bound filesystem access. Search and time filters
// operate only on the bytes already authorized, never on filesystem timestamps.
function matches(analysis, scope, selection) {
  if (!analysis || analysis.health.status === 'unreadable') return false;
  if (scope.topic && !key(analysis.searchText).includes(key(scope.topic))) return false;
  if (scope.id && ![analysis.health.id, ...analysis.ids].some(id => id && key(id) === key(scope.id))) return false;
  if (scope.from || scope.to) {
    if (!analysis.updated) { selection.undated++; return false; }
    const updated = new Date(analysis.updated).toISOString().slice(0, 10);
    if ((scope.from && updated < scope.from) || (scope.to && updated > scope.to)) return false;
  }
  return true;
}

function inventory(scan, scope) {
  const coverage = structuredClone(scan.coverage);
  const selection = { ...count(), undated: 0, healthy: 0, metadata: { supported: 0, absent: 0, unsupported: 0, invalid: 0 } };
  const baseline = count(), logs = count(), skipped = {};
  const files = scan.files.map(file => {
    const { name, status, kind } = file;
    if (kind === 'attachment') return { name, kind, status, selected: false };
    const analysis = status === 'read' ? analyzeLibraryNote(file.bytes) : null;
    const readable = analysis && analysis.health.status !== 'unreadable';
    const log = kind === 'log';
    for (const reason of analysis?.gaps ?? []) {
      if (file.selected) gap(coverage.selection, reason);
      gap(log ? coverage.logs : coverage.dependencies, reason);
    }
    if (readable) {
      add(baseline, analysis);
      if (log) add(logs, analysis);
    } else if (file.selected) {
      const reason = status === 'read' ? 'unreadable' : status;
      skipped[reason] = (skipped[reason] ?? 0) + 1;
    }
    const selected = file.selected && matches(analysis, scope, selection);
    if (selected) {
      add(selection, analysis);
      selection.metadata[analysis.health.status]++;
      if (!analysis.health.findings.length) selection.healthy++;
    }
    // Only the filter uses prose. Never pass a note body to the public report.
    if (analysis) delete analysis.searchText;
    return { name, kind, status, selected, analysis, hash: file.hash };
  });
  return { files, coverage, baseline, selection, logs, skipped };
}

// Topic maps can propose several homes for one source. Apply the same
// lexical and inventory checks as a one-destination comparison, without
// probing any paths outside the authorized inventory.
export function inspectDestinations(files, names, coverage, scope, scan) {
  const known = new Map(files.map(file => [key(file.name), file]));
  const destinations = new Map();
  for (const destination of names) {
    const canonical = key(destination), existing = known.get(canonical);
    if ((destinations.has(canonical) && destinations.get(canonical) !== destination) ||
        (existing && (existing.name !== destination || existing.kind !== 'note' || !existing.analysis ||
        existing.analysis.log || existing.analysis.gaps.length))) invalid();
    destinations.set(canonical, destination);
  }
  const blocked = new Set(Array.from(scan.blockedNames, key));
  const directories = new Map(Array.from(scan.directoryNames, name => [key(name), name]));
  const status = new Map();
  for (const [canonical, destination] of destinations) {
    if (directories.has(canonical) || blocked.has(canonical)) invalid();
    const parts = destination.split('/');
    while (parts.length > 1) {
      parts.pop();
      const parent = parts.join('/'), prefix = key(parent);
      if (known.has(prefix) || destinations.has(prefix) || blocked.has(prefix) ||
          (directories.has(prefix) && directories.get(prefix) !== parent)) invalid();
      directories.set(prefix, parent);
    }
    const inspected = coverage.dependencies.state === 'complete' ||
      (scope.folder && destination.startsWith(scope.folder + '/') && coverage.selection.state === 'complete');
    status.set(destination, known.has(canonical) ? 'existing' : inspected ? 'new' : 'unknown');
  }
  return status;
}

// A destination is counted once, even if many notes contribute. Protected
// notes, section-only contributions and in-place edits do not subtract files.
function scenario(files, decisions, baseline, single, coverage, scope, scan) {
  const known = new Map(files.map(file => [key(file.name), file]));
  const choices = new Map(), leaving = new Set(), names = [];
  for (const choice of decisions) {
    const { target, action, destination, retain } = choice;
    const source = known.get(key(target));
    if (!source?.selected || source.name !== target) invalid();
    choices.set(target, choice);
    if (action === 'keep' || action === 'review' || action === 'protect') continue;
    if (source.analysis.log || source.analysis.gaps.length) invalid();
    if (action === 'consolidate') {
      if (single) invalid();
      names.push(destination);
    }
    if (!retain) leaving.add(target);
  }
  const destinations = inspectDestinations(files, names, coverage, scope, scan);
  const retained = { ...baseline };
  for (const target of leaving) {
    if (destinations.has(target)) invalid();
    const { health } = known.get(key(target)).analysis;
    retained.files--; retained.sections -= health.sections; retained.bytes -= health.bytes;
  }
  const missing = [...destinations.values()].filter(status => status !== 'existing');
  // An uninspected path might already hold a summary. A choice never widens
  // the scan to discover it or silently treats that path as a new file.
  const uncertain = missing.filter(status => status === 'unknown').length;
  const projected = { files: uncertain ? null : retained.files + missing.length, sections: destinations.size ? null : retained.sections,
    bytes: destinations.size ? null : retained.bytes };
  return { choices, leaving, forecast: { basis: 'inspected-files', original: baseline, retained, removed: leaving.size,
    newSummaries: uncertain ? null : missing.length, unknownDestinations: uncertain, existingEdits: destinations.size - missing.length,
    ...(uncertain ? { filesIfUnknownDestinationsAreNew: retained.files + missing.length } : {}),
    proposedSummaryLinks: destinations.size ? null : 0, projected } };
}

function suggest(file, links, unchecked, destinations) {
  const { analysis, name } = file;
  const reasons = [...analysis.gaps];
  if (analysis.log) return { action: 'keep', reasons: ['protected-log'] };
  if (analysis.sections.length > 1) reasons.push('multiple-sections');
  if (links.duplicateIds) reasons.push('duplicate-identity');
  if (links.sharedAliases || links.sharedIds) reasons.push('search-overlap');
  if (links.outgoing.unresolved || links.incoming.unresolved) reasons.push('unresolved-reference');
  if (links.outgoing.unchecked) reasons.push('unchecked-archive');
  if (links.sharedAttachments) reasons.push('shared-attachment');
  if (links.incoming.occurrences) reasons.push('referenced');
  if (links.possibleIncoming.occurrences) reasons.push('possible-reference');
  if (unchecked) reasons.push('unchecked-dependencies');
  if (links.repeatedSections) {
    reasons.push('repeated-section');
    const pair = links.details.find(item => item.kind === 'repeated-section' && item.target < name && destinations.has(item.target));
    // Suggest only one direction for an exact repeat. Other content and
    // competing evidence always require a human reading of the originals.
    if (pair && !links.possibleIncoming.occurrences && file.hash && destinations.get(pair.target) === file.hash && !analysis.references.length &&
        analysis.sections.length === 1 && !analysis.gaps.length && !links.duplicateIds)
      return { action: 'consolidate', destination: pair.target, reasons };
  }
  if (reasons.length) return { action: 'review', reasons };
  return { action: 'keep', reasons: ['no-exact-repeat'] };
}

// Expose bounded, whole pieces of untrusted metadata with omission counts.
// A caller can inspect any selected original separately with read_note.
function sample(items, project = item => item) {
  const shown = [];
  let remaining = 2048;
  for (const item of items) {
    if (shown.length === 20) break;
    const value = project(item), bytes = Buffer.byteLength(JSON.stringify(value));
    if (bytes <= 512 && bytes <= remaining) { shown.push(value); remaining -= bytes; }
  }
  return { items: shown, omitted: items.length - shown.length };
}
function row(file, relations, choice, unchecked, destinations) {
  const { health, title, ids, sections, created, updated } = file.analysis;
  const omitTitle = title !== null && Buffer.byteLength(title) > 512;
  return { target: file.name, title: omitTitle ? null : title, ...(omitTitle ? { titleOmitted: true } : {}),
    id: health.id, metadata: health.status, created, updated, bytes: health.bytes, sections: health.sections,
    sources: health.sources, headings: sample(sections, ({ heading, line }) => ({ heading, line })),
    ids: sample(ids), aliases: sample(health.aliases, ({ alias, line }) => ({ alias, line })),
    findings: health.findings.map(item => item.code), relations, suggestion: suggest(file, relations, unchecked, destinations),
    ...(choice ? { decision: choice } : {}) };
}

/** Keep the full bounded analyses private. A consolidation comparison needs
 * every occurrence, including entries outside the inventory display sample. */
export function inspectLibraryScenario(scan, scope, decisions, single) {
  const inspected = inventory(scan, scope);
  return { ...inspected, ...scenario(inspected.files, decisions, inspected.baseline, single, inspected.coverage, scope, scan) };
}

export function inspectLibraryGraph(files, leaving, archive, coverage) {
  const graph = buildLibraryGraph(files, leaving, archive, coverage.logs.state);
  if (graph.partial) for (const part of Object.values(coverage)) gap(part, 'graph-limit');
  return graph;
}

/** A report is a hypothetical search selection over inspected files, including
 * opted-in protected logs. It cannot establish actual desktop membership. */
export function buildLibraryReport(scan, scope, decisions, single) {
  const { files, coverage, selection, logs, skipped, choices, leaving, forecast } = inspectLibraryScenario(scan, scope, decisions, single);
  const graph = inspectLibraryGraph(files, leaving, scan.archive, coverage);
  // Archive targets supply outgoing evidence only. A gap there belongs to
  // the notes that cite it, regardless of incoming dependency coverage.
  const unchecked = [coverage.selection, coverage.dependencies, coverage.logs].some(part => part.state !== 'complete');
  const { projectId, folder, targets, topic, id, from, to } = scope;
  const selected = files.filter(file => file.selected);
  const destinations = new Map(selected.filter(file => !leaving.has(file.name) && !file.analysis.log &&
    !file.analysis.gaps.length && !graph.byName.get(file.name).duplicateIds).map(file => [file.name, file.hash]));
  if (['out-of-scope', 'unavailable'].includes(coverage.logs.state)) {
    graph.totals.logReferences = graph.totals.logUnresolved = null;
    if (scan.archive) graph.totals.logArchived = graph.totals.logUnchecked = null;
    for (const relations of [graph.totals, ...graph.byName.values()]) {
      relations.incoming.logs = relations.possibleIncoming.logs = null;
    }
  }
  return { state: 'reviewed', projectId,
    scope: { kind: single ? 'file' : targets ? 'targets' : folder ? 'folder' : 'directory',
      ...(folder ? { folder } : {}), ...(targets ? { requested: targets.length } : {}),
      ...(topic ? { topic } : {}), ...(id ? { id } : {}), ...(from ? { from } : {}), ...(to ? { to } : {}) },
    coverage, uncheckedDependencies: unchecked, selection, skipped, protectedLogs: scope.logs ? logs : null,
    relations: graph.totals, scenario: forecast,
    notes: selected.map(file => row(file, graph.byName.get(file.name), choices.get(file.name), unchecked, destinations)) };
}
