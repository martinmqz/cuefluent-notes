import { fail } from '../core/errors.mjs';
import { restrictedOwners, sectionTerms } from './consolidation-terms.mjs';
import { inspectDestinations, inspectLibraryGraph, inspectLibraryScenario } from './library-report.mjs';
import { normalizedText } from './markdown.mjs';
import { NOTE_PROFILE } from './profile.mjs';

const invalid = () => fail('LIBRARY_REVIEW_ARGUMENT', 'Match the selected notes, topics and section headings in the current inventory.');
const overflow = () => fail('CONTROL_RESPONSE_LIMIT', 'Compare fewer subjects or a smaller selection.');
const partLimit = 8 * 1024 * 1024;
const location = ({ target, section }) => ({ target, section });

// Bound expansion as we go. A long document title, target or shared term
// can occur thousands of times. Never return a truncated plan as complete.
function part(name, rows) {
  const chunks = [];
  let size = 2;
  for (const row of rows) {
    const text = JSON.stringify(row);
    size += Buffer.byteLength(text) + Number(chunks.length > 0);
    if (size > partLimit) overflow();
    chunks.push(text);
  }
  return [name, Buffer.from('[' + chunks.join(',') + ']')];
}

function group(index, key, value) {
  if (!index.has(key)) index.set(key, []);
  index.get(key).push(value);
}

// A topic is a proposed subject. A guide is a file, so several subjects
// sharing one destination must produce a single preview with all evidence.
function guideMap(files, scope, scan, coverage, topics, selected) {
  const destinations = inspectDestinations(files, topics.map(t => t.destination), coverage, scope, scan);
  const guides = new Map(), subjects = new Map();
  for (const [destination, availability] of destinations) {
    if (availability === 'existing' && !selected.has(destination)) invalid();
    guides.set(destination, { destination, availability, names: [], decisions: [], questions: [], evidence: [] });
  }
  for (const { name, destination } of topics) {
    const guide = guides.get(destination);
    guide.names.push(name);
    subjects.set(name, guide);
  }
  return { guides, subjects };
}

// Use exact heading positions, including for repeated headings. Never
// silently relocate a decision to another section with the same title.
function mapRoutes(routes, selected, subjects, guides) {
  const assigned = new Map(), proposed = new Map(), duplicates = new Set(), headings = new Map();
  for (const [index, route] of routes.entries()) {
    const { target, section, heading, kind, topic, guideSection, guideHeading, query, fact } = route;
    const source = selected.get(target)?.analysis.sections[section - 1];
    const guide = subjects.get(topic);
    if (!source || source.heading !== heading || guides.has(target) || (topic !== undefined && !guide)) invalid();
    const previous = assigned.get(source);
    if (previous && (kind === 'no-change' || routes[previous[0]].kind === 'no-change')) invalid();
    const signature = JSON.stringify(route);
    if (duplicates.has(signature)) invalid();
    duplicates.add(signature);
    group(assigned, source, index);
    if (kind !== 'decision') continue;
    const { destination } = guide;
    const slot = JSON.stringify([destination, guideSection]);
    if (headings.has(slot) && headings.get(slot) !== guideHeading) invalid();
    headings.set(slot, guideHeading);
    const term = normalizedText(query);
    if (!term) invalid();
    // A lookup can compete with a planned heading even if the other
    // guide uses a different query. Count each destination section once.
    for (const key of [term, normalizedText(guideHeading)]) {
      if (!key) continue;
      if (!proposed.has(key)) proposed.set(key, new Map());
      proposed.get(key).set(slot, { target: destination, section: guideSection });
    }
    if (!guide.decisions.some(d => d.target === target)) {
      if (guide.decisions.length >= 128) invalid();
      guide.decisions.push({ target, action: 'consolidate', destination, retain: true });
    }
    // These inputs can be reused with preview_consolidation. A source may
    // contribute to other guides or still hold open work. Always retain it.
    const expected = { target: destination, section: guideSection, heading: guideHeading };
    guide.questions.push({ priority: 'required', query, expected });
    guide.evidence.push({ section: guideSection, target, originalSection: section, heading, claim: fact, required: true });
  }
  return { assigned, proposed };
}

function indexSections(selected, guides) {
  const terms = new Map(), answers = new Map(), hints = new Map(), guideAnswers = new Map();
  // The same term may repeat in thousands of sections of the same guide.
  // Never expand all pairs when computing suggestions for common terms.
  function suggest(index, key, target) {
    if (!key) return;
    if (!index.has(key)) index.set(key, new Set());
    index.get(key).add(target);
  }
  let remaining = NOTE_PROFILE.corpusNodes, bytes = partLimit;
  for (const guide of guides.values()) {
    for (const name of guide.names) suggest(hints, normalizedText(name), guide.destination);
  }
  for (const [target, file] of selected) {
    for (const [i, data] of file.analysis.sections.entries()) {
      remaining -= 1 + data.aliases.length;
      bytes -= Buffer.byteLength(data.topic) + Buffer.byteLength(target);
      if (remaining < 0 || bytes < 0) overflow();
      const owner = { target, section: i + 1 };
      if (data.answer) {
        group(answers, data.answer, owner);
        if (guides.has(target)) suggest(guideAnswers, data.answer, target);
      }
      const keys = new Set();
      for (const item of sectionTerms(data)) keys.add(normalizedText(item.value));
      if (data.topic && guides.has(target)) suggest(hints, normalizedText(data.topic), target);
      for (const key of keys) {
        if (!key) continue;
        group(terms, key, owner);
        if (guides.has(target)) suggest(hints, key, target);
      }
    }
  }
  return { terms, answers, hints, guideAnswers };
}

function routeDetails(routes, { selected, subjects, proposed, terms, others }, counts) {
  return routes.map(route => {
    if (route.kind !== 'decision') return route;
    const { destination } = subjects.get(route.topic);
    const { query, guideSection, guideHeading } = route;
    const title = selected.get(destination)?.analysis.sections[guideSection - 1]?.heading;
    const guideMatch = title === undefined ? 'proposed' : title === guideHeading ? 'existing' : 'changed';
    const key = normalizedText(query);
    const owners = terms.get(key) ?? [];
    const intended = o => o.target === destination && o.section === guideSection;
    const existingMatch = owners.some(intended);
    const competitors = owners.slice(0, 9).filter(o => !intended(o)).slice(0, 8);
    const omitted = owners.length - Number(existingMatch) - competitors.length;
    const otherOwners = others.count(key);
    const peers = [...proposed.get(key).values()].filter(o => !intended(o));
    const proposedConflict = peers.length > 0;
    if (otherOwners === null) counts.uncheckedCompetitors++;
    if (proposedConflict || competitors.length || otherOwners > 0) counts.competingQueries++;
    if (guideMatch === 'changed') counts.changedHeadings++;
    return { ...route, destination, guideMatch, proposedConflict, proposedPeers: peers.slice(0, 8),
      proposedOmitted: Math.max(0, peers.length - 8), existingMatch, competitors, omitted, otherOwners };
  });
}

function* sectionRows({ selected, routes, guides, assigned, hints, answers, guideAnswers }, counts) {
  for (const [target, file] of selected) {
    for (const [i, data] of file.analysis.sections.entries()) {
      const { heading, topic, aliases, line, answer } = data;
      const indexes = assigned.get(data) ?? [];
      const guide = guides.has(target);
      if (!guide && !indexes.length) counts.unmapped++;
      const repeated = answers.get(answer);
      const peer = repeated?.[0]?.target === target && repeated[0].section === i + 1 ? repeated[1] : repeated?.[0];
      const suggestions = new Set();
      if (!guide) {
        for (const term of [topic, heading, ...aliases.map(a => a.value)]) {
          for (const match of hints.get(normalizedText(term)) ?? []) suggestions.add(match);
        }
        for (const match of guideAnswers.get(answer) ?? []) suggestions.add(match);
      }
      const names = new Set(indexes.map(index => routes[index].topic).filter(Boolean));
      if (names.size > 1 || new Set(indexes.map(index => routes[index].kind)).size > 1) counts.mixedSections++;
      yield { target, section: i + 1, line, topic, heading, aliases: aliases.map(a => a.value),
        ...(peer ? { sameAnswer: location(peer) } : {}),
        ...(guide ? { guide: true } : { suggestions: [...suggestions], routes: indexes }) };
    }
  }
}

function* noteRows({ files, selected, guides, assigned, routes, graph, protectedNames }, counts) {
  for (const { name: target, analysis, selected: included } of files) {
    if (!included) continue;
    if (!selected.has(target)) {
      const role = protectedNames.has(target) || analysis.log ? 'protected' : 'unavailable';
      counts[role]++;
      yield { target, role };
      continue;
    }
    const links = graph.byName.get(target);
    const { outgoing, incoming, possibleIncoming, sharedAliases, duplicateIds } = links;
    const details = links.details.filter(d => ['unresolved', 'unchecked'].includes(d.kind));
    const evidence = { unresolved: outgoing.unresolved, unchecked: outgoing.unchecked ?? 0,
      incoming: incoming.occurrences, unresolvedIncoming: incoming.unresolved, possibleIncoming: possibleIncoming.occurrences,
      sharedAliases, duplicateIds, details, omitted: outgoing.unresolved + (outgoing.unchecked ?? 0) - details.length };
    counts.unresolved += evidence.unresolved;
    counts.unchecked += evidence.unchecked;
    counts.unresolvedIncoming += evidence.unresolvedIncoming;
    counts.possibleIncoming += evidence.possibleIncoming;
    if (sharedAliases || duplicateIds) counts.collidingNotes++;
    const role = guides.has(target) ? 'guide' : 'source';
    const placements = analysis.sections.map(s => assigned.get(s) ?? []);
    const entries = placements.flat().map(index => routes[index]);
    const names = new Set(entries.map(r => r.topic).filter(Boolean));
    const kinds = new Set(entries.map(r => r.kind));
    const mixed = names.size > 1 || kinds.size > 1 || (kinds.has('decision') && placements.some(list => !list.length));
    if (mixed) counts.mixedNotes++;
    // A semantic judgement has to be supplied for every section. Neither
    // identical wording nor a missing assignment is a no-change decision.
    const noChange = placements.length > 0 && placements.every(list => list.length === 1 && routes[list[0]].kind === 'no-change');
    if (noChange) counts.noChangeNotes++;
    yield { target, role, sections: placements.length, mixed, topics: [...names], noChange, evidence };
  }
}

/** A stateless index of an assistant-supplied map. Only the review scan can
 * authorize inputs. No filesystem access or original body text in the plan. */
export function buildTopicPlan(scan, scope, { topics = [], protect = [], routes = [] }) {
  const { files, coverage, selection, baseline, skipped } = inspectLibraryScenario(scan, scope, [], false);
  const protectedNames = new Set(protect);
  const selected = new Map();
  for (const file of files) {
    if (!file.selected) continue;
    if (!protectedNames.has(file.name) && !file.analysis.log && !file.analysis.gaps.length && file.analysis.sections.length)
      selected.set(file.name, file);
  }
  for (const name of protect) if (!files.some(f => f.name === name && f.selected)) invalid();
  const { guides, subjects } = guideMap(files, scope, scan, coverage, topics, selected);
  const { assigned, proposed } = mapRoutes(routes, selected, subjects, guides);
  // Carry protection into the stateless comparison with the other choices.
  for (const guide of guides.values()) {
    if (!guide.decisions.length) continue;
    for (const target of protect) guide.decisions.push({ target, action: 'protect' });
  }
  const peers = files.map(f => selected.has(f.name) ? f : { ...f, selected: false });
  const graph = inspectLibraryGraph(peers, new Set(), scan.archive, coverage);
  const index = indexSections(selected, guides);
  const others = proposed.size ? restrictedOwners(peers, scope, coverage,
    key => proposed.has(key) && index.terms.has(key)) : null;
  const context = { files, routes, protectedNames, selected, guides, subjects, assigned, proposed, graph, others, ...index };
  const counts = { protected: 0, unavailable: 0, mixedNotes: 0, mixedSections: 0, unmapped: 0, noChangeNotes: 0,
    decisions: 0, actions: 0, conflicts: 0, changedHeadings: 0, competingQueries: 0, uncheckedCompetitors: 0, collidingNotes: 0,
    unresolved: 0, unchecked: 0, unresolvedIncoming: 0, possibleIncoming: 0 };
  for (const { kind } of routes) {
    if (kind === 'decision') counts.decisions++;
    if (kind === 'action') counts.actions++;
    if (kind === 'conflict') counts.conflicts++;
  }
  const parts = [part('topics', guides.values()), part('notes', noteRows(context, counts)),
    part('sections', sectionRows(context, counts)), part('routes', routeDetails(routes, context, counts))];
  const active = [...guides.values()].filter(g => g.decisions.length);
  const unknown = active.some(g => g.availability === 'unknown');
  const added = active.filter(g => g.availability === 'new').length;
  const scenario = { basis: 'inspected-files', original: baseline, retained: baseline,
    projectedFiles: unknown ? null : baseline.files + added };
  const needsReview = !routes.length || graph.partial || unknown || counts.actions || counts.conflicts || counts.unmapped ||
    counts.unavailable || counts.competingQueries || counts.uncheckedCompetitors || counts.changedHeadings || counts.collidingNotes || counts.unresolved ||
    counts.unchecked || counts.unresolvedIncoming || counts.possibleIncoming ||
    Object.values(coverage).some(c => c.state !== 'complete');
  return { summary: { status: needsReview ? 'needs-review' : 'mapped', counts, coverage, selection, skipped, scenario,
    graphPartial: graph.partial, competitors: counts.uncheckedCompetitors ? 'unchecked' : 'checked',
    competitorsPartial: others?.partial ?? false }, parts };
}
