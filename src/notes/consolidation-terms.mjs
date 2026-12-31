import { normalizedText } from './markdown.mjs';
import { NOTE_PROFILE } from './profile.mjs';

// Each inspected section has one lifetime. An edit replaces the old section
// during coexistence; a separate source only leaves the projected view.
const views = {
  original: ['before'],
  source: ['before', 'coexistence'],
  candidate: ['coexistence', 'projected'],
  retained: ['before', 'coexistence', 'projected'],
};
const counts = (initial = 0) => ({ before: initial, coexistence: initial, projected: initial });
const usable = file => file.kind === 'note' && file.analysis && !file.analysis.log;
const samePath = (a, b) => a?.topic === b.topic && a?.heading === b.heading;

export function *sectionTerms({ heading, topic, aliases }) {
  yield { field: 'heading', literal: heading, value: heading };
  if (topic) {
    const path = topic + ' / ' + heading;
    yield { field: 'path', literal: path, value: path };
  }
  for (const { literal, value } of aliases) yield { field: 'alias', literal, value };
}

function termBudget(limit = NOTE_PROFILE.corpusNodes) {
  let remaining = Math.min(limit, NOTE_PROFILE.corpusNodes), bytes = NOTE_PROFILE.bodyBytes;
  return item => --remaining >= 0 && (bytes -= Buffer.byteLength(item.literal)) >= 0;
}

// Both comparisons count restricted sections only for terms that already
// occur in visible originals. A guessed key must give the same result with
// or without a hidden match, even when a filtered scan finds no peers.
export function restrictedOwners(files, scope, coverage, hasOriginal, charge = termBudget()) {
  const restricted = files.filter(file => !file.selected && usable(file));
  const limited = scope.folder || scope.targets || scope.topic || scope.id || scope.from || scope.to || restricted.length;
  const counts = new Map();
  for (const file of restricted) {
    for (const data of file.analysis.sections) {
      const seen = new Set();
      for (const item of sectionTerms(data)) {
        if (!charge(item)) return { partial: true, count: () => null };
        const key = normalizedText(item.value);
        if (!key || seen.has(key) || !hasOriginal(key)) continue;
        seen.add(key);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
  }
  function count(key) {
    if ((coverage && coverage.dependencies.state !== 'complete') || (limited && !hasOriginal(key))) return null;
    return counts.get(key) ?? 0;
  }
  return { partial: false, count };
}

function sectionRecord(owner) {
  const { id, target, section, life, data, prior } = owner;
  return { kind: 'section', id, target, section, views: views[life], topic: data.topic, heading: data.heading,
    answerChanged: prior?.answer && data.answer ? prior.answer !== data.answer : null };
}

// Pair in-place occurrences first. Never choose which of several owners
// contributed a spelling, or reuse one proposed occurrence for two transfers.
function changes(members) {
  const spellings = new Map(), original = new Map();
  for (const { owner, matches } of members) {
    const same = owner.life === 'candidate' && samePath(owner.prior, owner.data);
    for (const item of matches) {
      if (owner.life === 'retained') { item.change = 'retained'; continue; }
      const key = item.field + ':' + item.literal;
      // Original sections are indexed before their replacements. Check the
      // full path and ordinal, even when the alias remains in the same file.
      const position = owner.section + ':' + key;
      if (owner.life === 'original') {
        if (!original.has(position)) original.set(position, []);
        original.get(position).push(item);
      }
      const prior = same && original.get(position)?.pop();
      if (prior) { prior.change = item.change = 'retained'; continue; }
      if (!spellings.has(key)) spellings.set(key, { previous: [], proposed: [] });
      const spelling = spellings.get(key);
      (owner.life === 'candidate' ? spelling.proposed : spelling.previous).push(item);
    }
  }
  for (const { previous, proposed } of spellings.values()) {
    const unmatched = previous.filter(item => !item.change);
    if (!unmatched.length) {
      for (const item of proposed) item.change = 'added';
    } else if (!proposed.length) {
      for (const item of unmatched) item.change = 'missing';
    } else if (unmatched.length === 1 && proposed.length === 1) {
      unmatched[0].change = proposed[0].change = 'moved';
    } else {
      const unpaired = { original: unmatched.length, proposed: proposed.length };
      for (const item of unmatched) { item.change = 'ambiguous'; item.unpaired = unpaired; }
      for (const item of proposed) { item.change = 'ambiguous'; item.unpaired = unpaired; }
    }
  }
}

function questionRecord(question, term, literal, first, last, missingAlias, ambiguousAlias) {
  const { priority, expected, fact } = question;
  const { owners, competitors, coexistenceConflict } = term;
  const unchecked = competitors === 'unchecked';
  const unique = owners.projected === 1 && last;
  const intended = unchecked ? null : Boolean(unique && expected && expected.target === last.target &&
    expected.section === last.section && expected.heading === last.data.heading);
  // Only compare unambiguous selected answers. Counts from restricted
  // matches never identify which document or section could answer a query.
  const comparable = !unchecked && owners.before === 1 && first && unique;
  const ownerChanged = comparable ? first.target !== last.target ||
    first.section !== last.section || !samePath(first.data, last.data) : null;
  const answerChanged = comparable && first.data.answer && last.data.answer
    ? first.data.answer !== last.data.answer : null;
  // A planned move to a new summary may preserve an answer. Controls should
  // stay put. Changing ownership inside an edit deserves explicit attention.
  const review = priority === 'miss' ? owners.projected !== 0 :
    priority === 'retire' || !intended || missingAlias || (literal.before && !literal.projected) ||
    (owners.before > 0 && answerChanged !== false) ||
    (priority === 'control' && ownerChanged !== false) || (first?.life === 'original' && ownerChanged === true);
  return { kind: 'question', ...question, term: term.id, literal, owners, competitors, coexistenceConflict,
    intended, ownerChanged, answerChanged, missingAlias, ambiguousAlias, ...(fact ? { factCheck: 'manual' } : {}),
    needsReview: review || unchecked || ambiguousAlias || Boolean(coexistenceConflict || fact), rank: null };
}

function compareGroup(group, totals, emit) {
  const { members, questions, key, id, other: otherOwners } = group;
  const owners = counts(otherOwners ?? 0);
  const literal = new Map();
  let first, last, missingAlias = false, ambiguousAlias = false;
  changes(members);
  for (const { owner, matches } of members) {
    const phases = views[owner.life];
    for (const phase of phases) owners[phase]++;
    if (phases.includes('before')) first = owner;
    if (phases.includes('projected')) last = owner;
    if (questions.length) for (const item of matches) {
      let exact = literal.get(item.literal);
      if (!exact) literal.set(item.literal, exact = counts(false));
      for (const phase of phases) exact[phase] = true;
    }
  }
  const origin = owners.before > 1 ? 'pre-existing' : 'new';
  const term = { kind: 'term', id, key, owners, otherOwners,
    competitors: otherOwners === null ? 'unchecked' : 'checked',
    conflict: owners.projected > 1 ? origin : null,
    coexistenceConflict: owners.coexistence > 1 ? origin : null };
  if (term.conflict) { totals.conflicts++; totals.needsReview = true; }
  if (term.coexistenceConflict) { totals.coexistenceConflicts++; totals.needsReview = true; }
  if (otherOwners === null) { totals.uncheckedCompetitors++; totals.needsReview = true; }
  if (emit(term) === false) return false;

  for (const { owner, matches } of members) {
    if (!owner.emitted) {
      if (emit(sectionRecord(owner)) === false) return false;
      owner.emitted = true;
    }
    for (const { field, literal, change, unpaired } of matches) {
      if (unpaired) totals.needsReview = true;
      if (field === 'alias') {
        // Count original occurrences once, plus genuinely added spellings.
        if (owner.life !== 'candidate' || change === 'added') totals[change + 'Aliases']++;
        if (change === 'missing') missingAlias = true;
        if (change === 'ambiguous') ambiguousAlias = true;
        if (missingAlias || (owner.life === 'original' && change === 'moved')) totals.needsReview = true;
      }
      if (emit({ kind: 'occurrence', term: id, owner: owner.id, field, literal, change,
        ...(unpaired ? { unpaired } : {}) }) === false) return false;
    }
  }

  for (const question of questions) {
    const record = questionRecord(question, term, literal.get(question.query) ?? counts(false), first, last, missingAlias, ambiguousAlias);
    if (record.needsReview) { totals.questionsForReview++; totals.needsReview = true; }
    if (emit(record) === false) return false;
  }
  return true;
}

/** Report static exact-key exposure, never search results. Only contributor,
 * destination and protected question keys can open a group. Other inspected
 * notes supply competitors without multiplying pairs or exposing prose. */
export function compareTerms({ files, candidate, leaving, contributors = leaving, questions = [], scope = {}, coverage,
  emit, limit = NOTE_PROFILE.corpusNodes }) {
  const totals = { needsReview: false, partial: false, missingAliases: 0, movedAliases: 0, retainedAliases: 0,
    addedAliases: 0, ambiguousAliases: 0, conflicts: 0, coexistenceConflicts: 0,
    uncheckedCompetitors: 0, questionsForReview: 0 };
  const incomplete = () => ({ ...totals, partial: true, needsReview: true });
  const groups = new Map();
  function group(key) {
    if (!groups.has(key)) groups.set(key, { id: groups.size + 1, key, members: [], questions: [], other: 0 });
    return groups.get(key);
  }
  for (const [index, question] of questions.entries())
    group(normalizedText(question.query)).questions.push({ index, ...question });
  const charge = termBudget(limit);
  let nextId = 1;
  const edit = files.find(file => file.name === candidate.name);
  function index(file, affected) {
    const draft = file === candidate;
    const life = draft ? 'candidate' : file === edit ? 'original' : leaving.has(file.name) ? 'source' : 'retained';
    for (const [offset, data] of file.analysis.sections.entries()) {
      const owner = { target: file.name, section: offset + 1, life, data, prior: draft ? edit?.analysis.sections[offset] : null };
      for (const item of sectionTerms(data)) {
        // A long parent can expand across thousands of heading paths.
        if (!charge(item)) return false;
        const key = normalizedText(item.value);
        if (!key) continue;
        const entry = affected ? group(key) : groups.get(key);
        if (!entry) continue;
        if (!draft) entry.hasOriginal = true;
        if (!owner.id) owner.id = nextId++;
        if (entry.members.at(-1)?.owner !== owner) entry.members.push({ owner, matches: [] });
        entry.members.at(-1).matches.push(item);
      }
    }
    return true;
  }
  const affected = file => file === edit || contributors.has(file.name);
  const notes = files.filter(usable);
  for (const file of notes) if (file.selected && affected(file) && !index(file, true)) return incomplete();
  if (!index(candidate, true)) return incomplete();
  // The contributor and draft comparisons have priority. Competitors get
  // only the remaining budget, and exhausting it cannot erase that work.
  const peers = notes.filter(file => file.selected && !affected(file));
  const others = peers.every(file => index(file, false))
    ? restrictedOwners(notes, scope, coverage, key => groups.get(key)?.hasOriginal, charge) : null;
  if (!others || others.partial) totals.partial = totals.needsReview = true;
  for (const entry of groups.values()) {
    entry.other = totals.partial ? null : others.count(entry.key);
    if (!compareGroup(entry, totals, emit)) return incomplete();
  }
  return totals;
}
