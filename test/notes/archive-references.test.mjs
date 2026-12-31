import assert from 'node:assert/strict';
import test from 'node:test';
import { appendLogEntry, createAnnualLog } from '../../src/logs/index.mjs';
import { compareReferences } from '../../src/notes/consolidation-references.mjs';
import { analyzeLibraryNote, resolveLibraryReference } from '../../src/notes/library-analysis.mjs';
import { buildLibraryGraph } from '../../src/notes/library-graph.mjs';
import { buildLibraryReport } from '../../src/notes/library-report.mjs';
import { createGeneratedNote } from '../../src/notes/metadata.mjs';
import { NOTE_PROFILE } from '../../src/notes/profile.mjs';

const archive = new Map([
  ['old/team/Release #1.md', { kind: 'archive', index: 0, status: 'read', analysis: analyzeLibraryNote(
    '# Restricted\n## Sign off\n<!-- aliases: oldcode -->\nPrivate. [Return](../../notes/guide.md)\n## Sign off\nLater.\n') }],
  ['old/team/gone.md', { kind: 'archive', index: 1, status: 'missing' }],
  ['old/team/unsafe.md', { kind: 'archive', index: 2, status: 'unavailable' }],
]);
const target = 'old/team/Release%20%231.md';
const file = (name, text, refs = []) => ({
  name, selected: true, kind: 'note',
  analysis: analyzeLibraryNote(createGeneratedNote('# Guide\n## Status\n' + text + '\n', {
    id: 'example', now: '2026-11-01T11:11:11Z', skillVersion: '0.27.0',
    metadata: { sources: refs.map(ref => ({ type: 'document', ref })) },
  })),
});

test('only direct sibling links and citations match exact approved paths after one decode', () => {
  const resolve = (value, kind = 'link') => resolveLibraryReference('guides/team/guide.md', { kind, value }, archive);
  const match = { kind: 'archive', archiveIndex: 0, check: { status: 'resolved' } };
  const path = '../../../' + target;
  assert.deepEqual(resolve(path + '#sign-off-%31'), match);
  assert.deepEqual(resolve(path, 'source'), match);
  assert.deepEqual(resolve(path + '#sign-off', 'source'), match);
  assert.deepEqual(resolve(path), match);
  assert.deepEqual(resolve(path + '#sign-off-%2531').check, { status: 'unresolved', reason: 'missing-heading' });
  assert.deepEqual(resolve(path + '#oldcode').check, { status: 'unresolved', reason: 'missing-heading' });
  for (const kind of ['image', 'hint']) assert.equal(resolve(path, kind).kind, 'unresolved');
  for (const value of ['../' + path, './' + path, 'x/../' + path, '../../%2e%2e/' + target, '../../.././' + target,
    '../../../x/../' + target, '../../../x/%2e%2e/' + target, path.replace('old/', 'old%2f'), path.replace('old/', 'old%5c'),
    path.replace('old/', 'old//'), path.replace('team/', 'Team/'), path.replace('%23', '%2523'),
    path + '?query', path + '#%zz', '../../../other.md'])
    assert.deepEqual(resolve(value), { kind: 'unresolved' }, value);
  assert.deepEqual(resolve('../../' + target), { kind: 'note', target: 'old/team/Release #1.md', fragment: null });
});

test('only annual log links with an exact writer boundary can match an approved sibling through /./', () => {
  const href = '../../old/./team/Release%20%231.md';
  const resolve = (value, from = 'logs/2026.md', kind = 'link') => resolveLibraryReference(from, { kind, value }, archive);
  assert.deepEqual(resolve(href), { kind: 'archive', archiveIndex: 0, check: { status: 'resolved' } });
  assert.deepEqual(resolve(href + '#sign-off'), resolve(href));
  assert.deepEqual(resolve(href + '#sign-off-%31'), resolve(href));
  assert.deepEqual(resolve(href + '#missing').check, { status: 'unresolved', reason: 'missing-heading' });
  assert.equal(resolveLibraryReference('logs/2026.md', { kind: 'link', value: href }).kind, 'unresolved');
  assert.equal(resolve(href, 'guides/2026.md').kind, 'unresolved');
  assert.equal(resolve(href, 'logs/2026.md', 'source').kind, 'unresolved');
  for (const value of [href.replace('/./', '/%2e/'), href.replace('team/', 'team/./'), href.replace('team/', 'team/../team/'),
    href.replace('old/', 'other/'), href.replace('old/', '%6Fld/'), href + '#%zz', href + '?query#sign-off'])
    assert.equal(resolve(value).kind, 'unresolved', value);
});

test('inventory verifies selected references without adding archive peers, following links or checking private rows', () => {
  const guide = file('guide.md', '[ok](../' + target + '#sign-off) [wrong](../' + target + '#other) ' +
    '[gone](../old/team/gone.md) [unsafe](../old/team/unsafe.md)', ['../' + target]);
  const privateNote = { ...file('private.md', '[old](../' + target + ')'), selected: false };
  const log = { ...file('logs/log.md', '[old](../../' + target + ')'), kind: 'log', selected: false };
  const hiddenLog = file('history.md', '[old](../' + target + ')');
  hiddenLog.analysis.log = true;
  const files = [guide, privateNote, log, hiddenLog];
  const plain = buildLibraryGraph(files);
  assert.equal(plain.totals.outgoing.archived, undefined);
  assert.equal(plain.totals.logArchived, undefined);
  assert.equal(plain.totals.logUnchecked, undefined);
  assert.equal(plain.totals.unresolvedReferences, 8);
  const { byName, totals } = buildLibraryGraph(files, new Set(['guide.md']), archive);
  assert.deepEqual([...byName.keys()], ['guide.md', 'history.md']);
  assert.equal(totals.outgoing.archived, 2);
  assert.equal(totals.outgoing.resolved, 2);
  assert.equal(totals.outgoing.sources, 1);
  assert.equal(totals.affectedReferences, 0);
  assert.equal(totals.unresolvedReferences, 5);
  assert.equal(totals.outgoing.unchecked, 1);
  assert.equal(totals.logUnresolved, 1);
  const row = byName.get('guide.md');
  assert.equal(row.outgoing.archived, 2);
  assert.deepEqual(row.details.filter(item => item.kind === 'outgoing').map(item => [item.reference, item.archiveIndex]),
    [['source', 0], ['link', 0]]);
  assert.deepEqual(row.details.filter(item => item.kind === 'unresolved').map(item => [item.reason, item.archiveIndex]),
    [['missing-heading', 0], ['missing-target', 1]]);
  assert.deepEqual(row.details.filter(item => item.kind === 'unchecked').map(item => [item.reason, item.archiveIndex]),
    [['unavailable', 2]]);
  assert.doesNotMatch(JSON.stringify(row), /Release|Restricted|team|Private|oldcode|relatedLine/);

  const withLogs = buildLibraryGraph(files, new Set(['guide.md']), archive, 'complete');
  assert.equal(withLogs.totals.logArchived, 1);
  assert.equal(withLogs.totals.logUnchecked, 0);
  assert.equal(withLogs.totals.logUnresolved, 0);
  assert.equal(withLogs.totals.unresolvedReferences, 4);
  assert.deepEqual(withLogs.byName, byName);
  assert.deepEqual(withLogs.totals.outgoing, totals.outgoing);
});

test('protected log links use the explicit archive without revealing entries or adding active dependencies', () => {
  const options = { year: 2026, seriesId: 'series', timezone: 'UTC' };
  const bytes = createAnnualLog({ ...options, noteId: 'annual',
    createdAt: '2026-01-01T00:00:00Z', skillVersion: '0.30.0' });
  const saved = appendLogEntry(bytes, { eventId: '12345678-1234-4123-8123-123456789012', projectId: 'synthetic',
    savedAt: '2026-01-02T00:00:00Z', action: 'created', target: 'team/Release #1.md', summary: 'Private entry' }, options);
  const relocated = saved.bytes.toString().replace('](../team/', '](../../old/./team/');
  const log = { name: 'logs/2026.md', kind: 'log', selected: false, status: 'read', bytes: Buffer.from(relocated +
    '\n## Personal entries\n\n[active](../guide.md) [jump](../../' + target + '#sign-off-1)\n' +
    '[bad](../../' + target + '#missing) [gone](../../old/team/gone.md) [unchecked](../../old/team/unsafe.md)\n' +
    '[outside](../../unapproved/Release%20%231.md) [extra ascent](../../../' + target + ')\n') };
  const guide = { name: 'guide.md', kind: 'note', selected: true, status: 'read', bytes: Buffer.from('# Guide\n## Evidence\nReady.\n') };
  function report(state, approved) {
    const logs = state !== 'out-of-scope', coverage = state => ({ state, reasons: [] });
    return buildLibraryReport({
      files: ['complete', 'partial'].includes(state) ? [guide, log] : [guide], archive: approved,
      coverage: { selection: coverage('complete'), dependencies: coverage('complete'), logs: coverage(state),
        ...(approved ? { archive: coverage('partial') } : {}) }, blockedNames: [], directoryNames: [],
    }, { logs }, [], false);
  }
  const unapproved = report('complete');
  assert.equal(unapproved.relations.logUnresolved, 7);
  assert.equal(unapproved.relations.logArchived, undefined);
  for (const state of ['complete', 'partial']) {
    const result = report(state, archive);
    assert.equal(result.uncheckedDependencies, state === 'partial');
    const { relations } = result;
    assert.equal(relations.logArchived, 2);
    assert.equal(relations.logUnchecked, 1);
    assert.equal(relations.logUnresolved, 4);
    assert.equal(relations.unresolvedReferences, 4);
    assert.equal(relations.logReferences, 1);
    assert.equal(relations.incoming.logs, 1);
    assert.equal(relations.outgoing.archived, 0);
    assert.equal(relations.outgoing.unchecked, 0);
    assert.equal(relations.outgoing.resolved, 0);
    assert.equal(relations.possibleIncoming.occurrences, 0);
    assert.equal(result.notes.length, 1);
    assert.deepEqual(result.notes[0].relations.details, []);
    assert.doesNotMatch(JSON.stringify(result), /archiveIndex|logs\/|annual|Personal entries|Private entry|Release|Restricted|unapproved|sign-off/);
  }
  for (const state of ['unavailable', 'out-of-scope']) {
    const { relations } = report(state, archive);
    assert.equal(relations.logArchived, null);
    assert.equal(relations.logUnchecked, null);
    assert.equal(relations.logUnresolved, null);
  }
});

test('a graph limit leaves counts partial and never counts unvisited protected links', () => {
  const log = { ...file('logs/annual.md', '[old](../../' + target + ')'), kind: 'log', selected: false };
  const many = file('other.md', 'Many references.');
  many.analysis.references = Array(NOTE_PROFILE.corpusNodes).fill({ kind: 'link', value: 'https://example.com' });
  for (const [files, expected] of [[[log, many], 1], [[many, log], 0]]) {
    const graph = buildLibraryGraph(files, new Set(), archive, 'complete');
    assert.equal(graph.partial, true);
    assert.equal(graph.totals.logArchived, expected);
    assert.equal(graph.totals.logUnresolved, 0);
    assert.equal(graph.totals.outgoing.archived, 0);
  }
});

test('preview counts verified archive occurrences separately and keeps missing and unchecked findings distinct', () => {
  const original = file('guide.md', '[before](../' + target + '#wrong)', ['../' + target]);
  const candidate = file('guide.md', '[after](../' + target + '#sign-off) [gone](../old/team/gone.md) ' +
    '[unsafe](../old/team/unsafe.md) [unknown](../old/team/other.md)', ['../' + target]);
  const rows = [];
  const result = compareReferences({ files: [original], candidate, archive, emit: row => rows.push(row) });
  assert.equal(result.needsReview, true);
  assert.equal(result.outgoing.before.archived, 1);
  assert.equal(result.outgoing.after.archived, 2);
  assert.equal(result.outgoing.after.resolved, 2);
  assert.equal(result.outgoing.after.unresolved, 2);
  assert.equal(result.outgoing.after.unchecked, 1);
  assert.equal(result.outgoing.fixed, 1);
  assert.equal(result.incoming.after.resolved, 0);
  const fixed = rows.find(row => row.change === 'fixed');
  assert.equal(fixed.before.reason, 'missing-heading');
  assert.equal(fixed.after.archiveIndex, 0);
  assert.deepEqual(rows.filter(row => row.change === 'added').map(({ after }) => [after.archiveIndex, after.reason]),
    [[1, 'missing-target'], [2, 'unavailable'], [undefined, 'unverified']]);
  assert.doesNotMatch(JSON.stringify(rows), /Release|Restricted|team|Private|oldcode|relatedLine/);
});
