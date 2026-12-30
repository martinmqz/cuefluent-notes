import { librarySectionForFragment, resolveLibraryReference } from './library-analysis.mjs';
import { NOTE_PROFILE } from './profile.mjs';

const log = file => file.kind === 'log' || file.analysis?.log;
const selected = file => file?.kind === 'note' && file.selected && !log(file);
const usable = file => ['supported', 'absent'].includes(file?.analysis?.health.status) &&
  !file.analysis.gaps.includes('note-invalid');
const counts = archive => ({ resolved: 0, unresolved: 0, unchecked: 0, external: 0, hints: 0, sources: 0,
  ...(archive ? { archived: 0 } : {}) });
const changes = archive => ({ before: counts(archive), after: counts(archive), added: 0, removed: 0, unchanged: 0,
  broken: 0, fixed: 0, preexisting: 0, retargeted: 0 });

// Findings carry positions, never a raw href, attachment name, source value or
// locator. The original reference may point outside the authorized inventory.
function inspect(reference, resolved, target, area) {
  if (reference.kind === 'hint') return { status: 'hints' };
  if (resolved.kind === 'external') {
    const label = reference.kind === 'source' && !/^(?:https?:\/\/|mailto:)/i.test(reference.value);
    return { status: 'external', reason: label ? 'description' : 'url' };
  }
  if (resolved.kind === 'unresolved') return { status: 'unresolved', reason: 'unverified' };
  if (!target) {
    if (area && area.state !== 'complete') return { status: 'unchecked', reason: 'scope' };
    return { status: 'unresolved', reason: 'missing-target' };
  }
  if (resolved.kind === 'attachment') {
    if (target.status !== 'present' || resolved.fragment) return { status: 'unchecked', reason: 'attachment' };
    return { status: 'resolved' };
  }
  if (!usable(target)) return { status: 'unchecked', reason: 'unavailable' };
  // A file citation without a fragment addresses the whole document. A
  // reader opening a link without a fragment lands on the first section.
  if (!resolved.fragment && reference.kind === 'source') return { status: 'resolved', wholeDocument: true };
  const section = librarySectionForFragment(target.analysis, resolved.fragment);
  if (resolved.fragment && !section) return { status: 'unresolved', reason: 'missing-heading' };
  return section ? { status: 'resolved', section } : { status: 'unchecked', reason: 'unavailable' };
}

function detail({ reference, resolved, target, check }, leaving) {
  const { status, reason, section } = check;
  return { status, ...(reason ? { reason } : {}),
    ...(reference.kind === 'source' ? { sourceIndex: reference.sourceIndex } : { line: reference.line }),
    ...(resolved.kind === 'archive' ? { archiveIndex: resolved.archiveIndex } : {}),
    ...(selected(target) ? { target: target.name, ...(leaving?.has(target.name) ? { excluded: true } : {}),
      ...(section ? { relatedLine: section.line } : {}) } : {}) };
}

function classify(before, after, answerChanged) {
  if (!before) return 'added';
  if (!after) return 'removed';
  if (before.check.status === 'unresolved' && after.check.status === 'resolved') return 'fixed';
  if (before.check.status === 'resolved' && after.check.status === 'unresolved') return 'broken';
  if (before.check.status === 'unresolved' && after.check.status === 'unresolved') return 'preexisting';
  if (answerChanged || before.reference.value !== after.reference.value || before.check.section?.heading !== after.check.section?.heading ||
      before.check.section?.topic !== after.check.section?.topic)
    return 'retargeted';
  return 'unchanged';
}

// Reordering a paragraph must not turn retained links into removals. Pair
// exact occurrences first, then unambiguous corrections to the same path
// (for example a repaired fragment or a new relative prefix).
function* pairs(previous, proposed) {
  const keys = [
    value => value,
    value => value.split('#', 1)[0].replace(/^(?:\.\.?\/)+/, ''),
  ];
  const used = new Set();
  for (const key of keys) {
    const index = items => {
      const groups = new Map();
      for (const item of items) {
        if (used.has(item)) continue;
        const name = key(item.reference.value);
        if (!name) continue;
        const id = item.reference.kind + ':' + name;
        if (!groups.has(id)) groups.set(id, []);
        groups.get(id).push(item);
      }
      return groups;
    };
    const original = index(previous);
    for (const [name, next] of index(proposed)) {
      const prior = original.get(name);
      if (!prior || (key !== keys[0] && (prior.length !== 1 || next.length !== 1))) continue;
      for (let i = 0; i < Math.min(prior.length, next.length); i++) {
        used.add(prior[i]); used.add(next[i]);
        yield [prior[i], next[i]];
      }
    }
  }
  for (const item of previous) if (!used.has(item)) yield [item, null];
  for (const item of proposed) if (!used.has(item)) yield [null, item];
}

/** Compare only the draft's references and edges into its destination. The
 * projected search filter leaves every original available for resolution. */
export function compareReferences({ files, candidate, leaving = new Set(), evidence = [], coverage, scope = {}, archive, emit,
  limit = NOTE_PROFILE.corpusNodes }) {
  const current = new Map(files.map(file => [file.name, file]));
  const previous = current.get(candidate.name);
  const targets = scope.targets && new Set(scope.targets);
  const filtered = scope.topic || scope.id || scope.from || scope.to;
  const affected = new Set();
  const result = { blocked: false, needsReview: false, partial: false, incoming: changes(), outgoing: changes(archive),
    affectedTargets: 0, affectedReferences: 0, internalReferences: 0,
    logReferences: ['out-of-scope', 'unavailable'].includes(coverage?.logs?.state) ? null : 0,
    evidence: { verified: 0, missing: 0, unchecked: 0 } };
  const incomplete = () => ({ ...result, needsReview: true, partial: true });
  let remaining = Math.min(limit, NOTE_PROFILE.corpusNodes), units = NOTE_PROFILE.bodyBytes;
  const charge = (name, value) => --remaining >= 0 && (units -= Buffer.byteLength(name) + Buffer.byteLength(value)) >= 0;

  // Evidence maps need not introduce any new hyperlinks. Only section
  // locations can be checked here. Free-form locators need a human reading.
  for (const [index, item] of evidence.entries()) {
    if (!charge(item.target, item.heading)) return incomplete();
    const source = current.get(item.target);
    const original = source?.analysis?.sections[item.originalSection - 1];
    let sectionStatus = 'verified';
    if (!source || !candidate.analysis.sections[item.section - 1]) sectionStatus = 'missing';
    else if (!selected(source) || !usable(source)) sectionStatus = 'unchecked';
    else if (original?.heading !== item.heading) sectionStatus = 'missing';
    else if (source === previous) {
      const next = original.anchors.length ? librarySectionForFragment(candidate.analysis, original.anchors[0])
        : candidate.analysis.sections[item.originalSection - 1];
      if (next?.heading !== item.heading) sectionStatus = 'missing';
      else if (next.topic !== original.topic || !original.fingerprint || next.fingerprint !== original.fingerprint)
        sectionStatus = 'unchecked';
    }
    const manual = Object.hasOwn(item, 'locator');
    const status = manual && sectionStatus === 'verified' ? 'unchecked' : sectionStatus;
    result.evidence[status]++;
    if (status !== 'verified') {
      result.needsReview = true;
      if (item.required && status === 'missing') result.blocked = true;
    }
    if (emit({ kind: 'evidence', index, status, ...(manual ? { sectionStatus, locator: 'manual' } : {}) }) === false)
      return incomplete();
  }

  function countEdge(from, item) {
    if (item.check.status !== 'resolved' || item.resolved.kind !== 'note') return;
    if (log(from) && selected(item.target)) result.logReferences++;
    if (!leaving.has(item.target.name)) return;
    if (leaving.has(from.name)) result.internalReferences++;
    else {
      affected.add(item.target.name);
      result.affectedTargets = affected.size;
      result.affectedReferences++;
    }
  }
  function record(direction, from, before, after) {
    // A duplicate slug can still resolve after an edit yet now lead to a
    // different answer. Never use a changed line number as proof of a move.
    const prior = before?.check.section, next = after?.check.section;
    const wholeDocument = before?.check.wholeDocument && after?.check.wholeDocument;
    const compareAnswers = wholeDocument ? before.target !== after.target : prior && next && prior !== next;
    const oldAnswer = wholeDocument ? before.target.analysis.documentAnswer : prior?.answer;
    const newAnswer = wholeDocument ? after.target.analysis.documentAnswer : next?.answer;
    const answerChanged = compareAnswers && oldAnswer && newAnswer ? oldAnswer !== newAnswer : null;
    const total = result[direction], change = classify(before, after, answerChanged);
    total[change]++;
    for (const [item, count] of [[before, total.before], [after, total.after]]) {
      if (!item) continue;
      count[item.check.status]++;
      if (item.reference.kind === 'source') count.sources++;
      if (item.resolved.kind === 'archive' && item.check.status === 'resolved') count.archived++;
    }
    if (after) countEdge(from, after);
    if (['removed', 'retargeted'].includes(change) || (compareAnswers && answerChanged === null) ||
        ['unresolved', 'unchecked'].includes(after?.check.status)) result.needsReview = true;
    // Dependency-only notes and logs contribute counts, never names,
    // positions, or other detail that could identify the peer.
    if (!selected(from) || before?.restricted || after?.restricted) return true;
    return emit({ kind: 'reference', direction, change, reference: (after ?? before).reference.kind,
      ...(compareAnswers ? { answerChanged } : {}),
      ...(direction === 'incoming' ? { from: from.name } : {}),
      ...(before ? { before: detail(before) } : {}), ...(after ? { after: detail(after, leaving) } : {}) }) !== false;
  }

  function edge(reference, resolved, proposed) {
    if (resolved.kind === 'archive') return { reference, resolved, check: resolved.check };
    const name = resolved.target, destination = name === candidate.name;
    const target = proposed && destination ? candidate : current.get(name);
    // A supplied link to a guessed dependency or log must not test whether
    // that path or heading exists, even through a difference in counts.
    if (name && !destination && (/^logs\//i.test(name) || (targets && !targets.has(name)) ||
        (scope.folder && !name.startsWith(scope.folder + '/')) ||
        (resolved.kind === 'note' && (target || filtered) && !selected(target)))) {
      return { reference, resolved, restricted: true, check: { status: 'unchecked' } };
    }
    // The caller has independently established destination absence on create.
    const area = destination ? null : coverage?.selection ?? coverage?.dependencies;
    return { reference, resolved, target, check: inspect(reference, resolved, target, area) };
  }
  const old = [], draft = [];
  for (const file of [previous, candidate]) {
    if (!file) continue;
    if (file.analysis.gaps.includes('reference-limit')) result.needsReview = result.partial = true;
    for (const reference of file.analysis.references) {
      if (!charge(file.name, reference.value)) return incomplete();
      const item = edge(reference, resolveLibraryReference(file.name, reference, selected(file) ? archive : undefined), file === candidate);
      (file === candidate ? draft : old).push(item);
    }
  }
  for (const [before, after] of pairs(old, draft)) {
    if (!record('outgoing', candidate, before, after)) return incomplete();
  }
  for (const file of files) {
    if (file === previous || !file.analysis || (log(file) && result.logReferences === null)) continue;
    if (file.analysis.gaps.includes('reference-limit')) result.needsReview = result.partial = true;
    for (const reference of file.analysis.references) {
      if (!charge(file.name, reference.value)) return incomplete();
      const resolved = resolveLibraryReference(file.name, reference);
      if (resolved.kind !== 'note') continue;
      const after = edge(reference, resolved, true);
      if (resolved.target === candidate.name) {
        if (!record('incoming', file, edge(reference, resolved, false), after)) return incomplete();
      } else countEdge(file, after);
    }
  }
  return result;
}
