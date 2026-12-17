import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeLibraryNote } from '../../src/notes/library-analysis.mjs';
import { compareTerms } from '../../src/notes/consolidation-terms.mjs';

function note(name, markdown, selected = true) {
  const analysis = analyzeLibraryNote(markdown);
  assert.deepEqual(analysis.gaps, []);
  return { kind: 'note', name, selected, analysis };
}
function section(heading, aliases = [], text = 'Result.') {
  const comment = aliases.length ? '<!-- aliases: ' + aliases.join(', ') + ' -->\n\n' : '';
  return '## ' + heading + '\n\n' + comment + text + '\n\n';
}
const doc = (...sections) => '# Guide\n\n' + sections.join('');

function compare(files, candidate, options = {}) {
  const records = [];
  const totals = compareTerms({ files, candidate, leaving: new Set(['old.md']), emit: r => records.push(r), ...options });
  return { totals, records, rows: kind => records.filter(r => r.kind === kind) };
}

test('detects all 17 missing aliases beyond the inventory sample even when a heading still answers one', () => {
  const aliases = Array.from({ length: 62 }, (_, i) => 'Term ' + (i + 1));
  const source = note('old.md', doc(section('Old', aliases)));
  const candidate = note('new.md', doc(section('Term 62', aliases.slice(0, 45))));
  const expected = { target: candidate.name, section: 1, heading: 'Term 62' };
  const { totals, rows } = compare([source], candidate, { questions: [{ query: 'Term 62', priority: 'required', expected }] });
  assert.equal(totals.needsReview, true);
  assert.equal(totals.partial, false);
  assert.equal(totals.movedAliases, 45);
  assert.equal(totals.missingAliases, 17);
  assert.deepEqual(new Set(rows('occurrence').filter(r => r.field === 'alias' && r.change === 'missing').map(r => r.literal)),
    new Set(aliases.slice(45)));
  const [question] = rows('question');
  assert.equal(question.intended, true);
  assert.equal(question.missingAlias, true);
  assert.equal(question.needsReview, true);
  assert.equal(question.literal.projected, true);
  assert.equal(question.rank, null);
  assert.equal(question.answerChanged, false);
  assert.deepEqual(question.owners, { before: 1, coexistence: 2, projected: 1 });
});

test('keeps duplicate spellings before suppression and counts each section once per normalized term', () => {
  const source = note('old.md', doc(section('Answer', ['Café test', 'Cafe-test', 'Café test'])));
  const candidate = note('new.md', doc(section('Cafe-Test', ['Café test'])));
  const { rows, totals } = compare([source], candidate);
  const term = rows('term').find(r => r.key === 'cafe test');
  assert.deepEqual(term.owners, { before: 1, coexistence: 2, projected: 1 });
  assert.deepEqual(rows('occurrence').filter(r => r.term === term.id && r.field === 'alias').map(r => [r.literal, r.change]),
    [['Café test', 'ambiguous'], ['Cafe-test', 'missing'], ['Café test', 'ambiguous'], ['Café test', 'ambiguous']]);
  assert.equal(totals.missingAliases, 1);
  assert.equal(totals.ambiguousAliases, 2);
  assert.equal(totals.conflicts, 0);
});

test('pairs each retained occurrence once even when an edit keeps fewer duplicates', () => {
  const original = note('keep.md', doc(section('Answer', ['Visible', 'Visible'])));
  const candidate = note('keep.md', doc(section('Answer', ['Visible'])));
  const { rows, totals } = compare([original], candidate);
  const changes = rows('occurrence').filter(r => r.field === 'alias').map(r => r.change);
  assert.deepEqual(changes.toSorted(), ['missing', 'retained', 'retained']);
  assert.equal(totals.missingAliases, 1);
  assert.equal(totals.retainedAliases, 1);
  assert.equal(totals.needsReview, true);
});

test('retains the active H1 for every H2 and shows a moved alias within an in-place edit', () => {
  const body = second => doc(section('First', second ? [] : ['Ticket']), section('Second', second ? ['Ticket'] : [])) +
    '# Next\n\n' + section('Third', ['Unchanged']);
  const original = note('keep.md', body(false)), candidate = note('keep.md', body(true));
  const { rows, totals } = compare([original], candidate);
  const paths = rows('occurrence').filter(r => r.field === 'path').map(r => r.literal);
  assert.deepEqual(new Set(paths), new Set(['Guide / First', 'Guide / Second', 'Next / Third']));
  assert.equal(totals.movedAliases, 1);
  assert.equal(totals.retainedAliases, 1);
  assert.equal(totals.needsReview, true);
  const moved = rows('occurrence').filter(r => r.literal === 'Ticket');
  assert.deepEqual(moved.map(r => rows('section').find(s => s.id === r.owner).section), [1, 2]);
  assert.deepEqual(moved.map(r => r.change), ['moved', 'moved']);
  assert.deepEqual(rows('term').find(r => r.key === 'ticket').owners, { before: 1, coexistence: 1, projected: 1 });
  assert.deepEqual(rows('section').filter(r => r.views.includes('projected')).map(r => r.answerChanged), [false, false, false]);
});

test('checks parent changes independently of the H2 and refuses to verify facts or infer a first answer', () => {
  const original = note('keep.md', doc(section('First', ['Code']), section('Second', ['Fact'])));
  const candidate = note('keep.md', '# New\n\n' + section('First', ['Code']) + doc(section('Second', ['Fact'])));
  const expected = { target: candidate.name, section: 1, heading: 'First' };
  const { rows } = compare([original], candidate, { questions: [
    { query: 'Code', priority: 'required', expected },
    { query: 'Fact', priority: 'control', expected: { ...expected, section: 2, heading: 'Second' }, fact: 'Result.' },
  ] });
  const [changed, manual] = rows('question');
  assert.equal(changed.ownerChanged, true);
  assert.equal(changed.answerChanged, false);
  assert.equal(changed.needsReview, true);
  assert.equal(manual.ownerChanged, false);
  assert.equal(manual.answerChanged, false);
  assert.equal(manual.needsReview, true);
  assert.equal(manual.factCheck, 'manual');
  const paths = rows('occurrence').filter(r => r.field === 'path').map(r => [r.literal, r.change]);
  assert.ok(paths.some(([path, change]) => path === 'Guide / First' && change === 'missing'));
  assert.ok(paths.some(([path, change]) => path === 'New / First' && change === 'added'));
});

test('requires review when the only conflict is temporary coexistence with the original answer', () => {
  const source = note('old.md', doc(section('Prior', ['ID-88'])));
  const candidate = note('new.md', doc(section('New', ['ID-88'])));
  const expected = { target: candidate.name, section: 1, heading: 'New' };
  const query = { query: 'ID-88', priority: 'required', expected };
  const { rows, totals } = compare([source], candidate, { questions: [query] });
  const term = rows('term').find(r => r.key === 'id 88');
  assert.equal(term.coexistenceConflict, 'new');
  assert.equal(term.conflict, null);
  assert.equal(totals.coexistenceConflicts, 1);
  assert.equal(totals.conflicts, 0);
  assert.equal(totals.needsReview, true);
  assert.equal(totals.questionsForReview, 1);
  const [question] = rows('question');
  assert.equal(question.coexistenceConflict, 'new');
  assert.equal(question.needsReview, true);
  assert.equal(question.answerChanged, false);
  assert.equal(question.intended, true);
});

test('shows ambiguous many-to-one transfers without assigning a single proposed occurrence twice', () => {
  const candidate = note('new.md', doc(section('New', ['ID-88'])));
  const expected = { target: candidate.name, section: 1, heading: 'New' };
  const query = { query: 'ID-88', priority: 'required', expected };
  const source = note('old.md', doc(section('Prior', ['ID-88'])));
  const other = note('other.md', doc(section('Other', ['ID-88'])));
  const many = compare([other, source], candidate, { leaving: new Set(['other.md', 'old.md']), questions: [query] });
  const aliases = many.rows('occurrence').filter(r => r.field === 'alias');
  assert.equal(aliases.length, 3);
  for (const row of aliases) {
    assert.equal(row.change, 'ambiguous');
    assert.deepEqual(row.unpaired, { original: 2, proposed: 1 });
  }
  assert.equal(many.totals.movedAliases, 0);
  assert.equal(many.totals.ambiguousAliases, 2);
  assert.equal(many.totals.needsReview, true);
  const [ambiguous] = many.rows('question');
  assert.equal(ambiguous.ambiguousAlias, true);
  assert.equal(ambiguous.coexistenceConflict, 'pre-existing');
  assert.equal(ambiguous.intended, true);
  assert.equal(ambiguous.answerChanged, null);
  assert.equal(ambiguous.ownerChanged, null);
  assert.equal(ambiguous.needsReview, true);
});

test('flags changed protected text, heading or ordinal drift and unexpected hits, ignoring body-only mentions', () => {
  const original = note('keep.md', doc(section('Status', ['Release-7'], 'Owner A. Pending.')));
  const candidate = note('keep.md', doc(section('Status', ['Release-7'], 'Owner B. Accepted. ID-42.')));
  const expected = { target: candidate.name, section: 1, heading: 'Status' };
  const { totals, rows } = compare([original], candidate, { questions: [
    { priority: 'control', query: 'Release-7', expected, fact: 'Owner A' },
    { priority: 'required', query: 'Status', expected: { ...expected, heading: 'Other' } },
    { priority: 'required', query: 'Guide / Status', expected: { ...expected, section: 2 } },
    { priority: 'miss', query: 'ID-42' }, { priority: 'miss', query: 'release 7' },
    { priority: 'retire', query: 'Legacy' },
  ] });
  const questions = new Map(rows('question').map(r => [r.query, r]));
  assert.equal(questions.get('release 7').index, 4);
  assert.equal(questions.get('Release-7').intended, true);
  assert.equal(questions.get('Release-7').answerChanged, true);
  assert.equal(questions.get('Release-7').fact, 'Owner A');
  assert.equal(questions.get('Status').intended, false);
  assert.equal(questions.get('Guide / Status').intended, false);
  assert.equal(questions.get('ID-42').needsReview, false);
  assert.equal(questions.get('release 7').needsReview, true);
  assert.equal(questions.get('Legacy').needsReview, true);
  assert.equal(totals.questionsForReview, 5);
  assert.equal(totals.needsReview, true);
});

test('shows competing headings, paths and aliases on retained mixed notes independent of input order', () => {
  const mixed = note('mixed.md', doc(section('Earlier', ['New answer', 'Guide / Next', 'Already'])));
  const peer = note('peer.md', doc(section('Already'), section('Unrelated')));
  const candidate = note('new.md', doc(section('New answer'), section('Next')));
  for (const files of [[mixed, peer], [peer, mixed]]) {
    const { rows, records, totals } = compare(files, candidate, { leaving: new Set(), contributors: new Set(['mixed.md']) });
    const terms = new Map(rows('term').map(r => [r.key, r]));
    assert.equal(terms.get('already').conflict, 'pre-existing');
    assert.equal(terms.get('new answer').conflict, 'new');
    assert.equal(terms.get('guide next').conflict, 'new');
    assert.deepEqual(terms.get('new answer').owners, { before: 1, coexistence: 2, projected: 2 });
    assert.equal(totals.conflicts, 3);
    assert.equal(totals.needsReview, true);
    assert.doesNotMatch(JSON.stringify(records), /unrelated/i);
  }
});

test('only counts restricted competitors for selected original terms and never indexes protected logs', () => {
  const hidden = note('restricted.md', doc(section('Private heading', ['UNIQUE-ID', 'Compete', 'Compete'])), false);
  const log = { ...note('logs/2025.md', doc(section('Secret entry', ['Compete']))), kind: 'log' };
  const original = note('keep.md', doc(section('Compete')));
  const candidate = note('keep.md', doc(section('Compete')));
  const { records, rows, totals } = compare([hidden, original, log], candidate, { questions: [{ priority: 'miss', query: 'unique id' }] });
  const term = rows('term').find(r => r.key === 'compete');
  assert.equal(term.otherOwners, 1);
  assert.equal(term.competitors, 'checked');
  assert.deepEqual(term.owners, { before: 2, coexistence: 2, projected: 2 });
  assert.equal(rows('question')[0].owners.projected, 0);
  assert.equal(rows('question')[0].needsReview, true);
  assert.equal(totals.conflicts, 1);
  assert.doesNotMatch(JSON.stringify({ records, totals }), /restricted|private|unique-id|secret|logs\//i);
});

test('candidate and query guesses return identical results with or without a restricted match', () => {
  const original = note('old.md', doc(section('Prior')));
  const candidate = note('new.md', doc(section('Guessed title', ['Guess-88'])));
  const expected = { target: candidate.name, section: 1, heading: 'Guessed title' };
  const options = { questions: [
    { priority: 'required', query: 'Guess-88', expected },
    { priority: 'miss', query: 'Query only' },
  ] };
  const hit = note('restricted.md', doc(section('Guessed title', ['Guess 88', 'Query-only'])), false);
  const miss = note('restricted.md', doc(section('Unrelated', ['Unknown', 'Other'])), false);
  const present = compare([original, hit], candidate, options);
  const absent = compare([original, miss], candidate, options);
  const empty = compare([original], candidate, { ...options, scope: { targets: ['old.md'], dependencies: true } });
  assert.deepEqual(empty.records, present.records);
  assert.deepEqual(empty.totals, present.totals);
  assert.deepEqual(present.records, absent.records);
  assert.deepEqual(present.totals, absent.totals);
  assert.equal(present.totals.needsReview, true);
  assert.equal(present.totals.uncheckedCompetitors, 4);
  assert.equal(present.totals.questionsForReview, 2);
  for (const term of present.rows('term').filter(r => r.competitors === 'unchecked')) assert.equal(term.otherOwners, null);
  for (const row of present.rows('question')) {
    assert.equal(row.competitors, 'unchecked');
    assert.equal(row.intended, null);
    assert.equal(row.needsReview, true);
  }
  assert.equal(compare([original], candidate, options).totals.needsReview, false);
});

test('dependency budget exhaustion drops partial counts and preserves all selected records', () => {
  const original = note('keep.md', doc(section('Answer', ['Allowed'])));
  const candidate = note('keep.md', doc(section('Answer', ['Allowed'])));
  const hidden = note('restricted.md', doc(section('Allowed', ['Hidden-only'])), false);
  const expected = { target: candidate.name, section: 1, heading: 'Answer' };
  const questions = [{ priority: 'control', query: 'Allowed', expected }];
  const selected = compare([original], candidate, { questions });
  // Six fields in the selected versions plus one restricted hit before the cap.
  const partial = compare([original, hidden], candidate, { questions, limit: 7 });
  const unrelated = note('other.md', doc(section('Other', ['Unrelated'])));
  const capped = compare([original, unrelated], candidate, { questions, limit: 7 });
  assert.deepEqual(capped.records, partial.records);
  assert.deepEqual(capped.totals, partial.totals);
  assert.equal(partial.totals.partial, true);
  assert.equal(partial.totals.needsReview, true);
  assert.equal(partial.totals.uncheckedCompetitors, 3);
  assert.equal(partial.totals.conflicts, 0);
  for (const kind of ['section', 'occurrence']) assert.deepEqual(partial.rows(kind), selected.rows(kind));
  for (const row of partial.rows('term')) {
    assert.equal(row.otherOwners, null);
    assert.equal(row.competitors, 'unchecked');
    assert.deepEqual(row.owners, { before: 1, coexistence: 1, projected: 1 });
  }
  assert.equal(partial.rows('question')[0].needsReview, true);
  assert.doesNotMatch(JSON.stringify(partial.records), /restricted|hidden-only/i);
});

test('reports one shared term with linear ownership data and stops at analysis or output bounds', () => {
  const count = 400;
  const mixed = note('mixed.md', doc(...Array.from({ length: count }, (_, i) => section('Entry ' + i, ['Shared']))));
  const candidate = note('new.md', doc(section('Shared')));
  const files = [mixed];
  const { totals, rows } = compare(files, candidate);
  assert.equal(totals.partial, false);
  assert.equal(rows('section').length, count + 1);
  assert.equal(rows('term').length, 2);
  assert.equal(rows('occurrence').length, count + 2);
  assert.equal(rows('term').find(r => r.key === 'shared').owners.projected, count + 1);
  const limited = compare(files, candidate, { limit: 1 });
  assert.equal(limited.totals.partial, true);
  assert.equal(limited.totals.needsReview, true);
  assert.deepEqual(limited.records, []);
  let emitted = 0;
  const stopped = compare(files, candidate, { emit() { emitted++; return false; } });
  assert.equal(emitted, 1);
  assert.equal(stopped.totals.partial, true);
  assert.equal(stopped.totals.needsReview, true);
});
