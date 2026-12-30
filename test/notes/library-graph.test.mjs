import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeLibraryNote } from '../../src/notes/library-analysis.mjs';
import { buildLibraryGraph } from '../../src/notes/library-graph.mjs';
import { createGeneratedNote } from '../../src/notes/metadata.mjs';
import { NOTE_PROFILE } from '../../src/notes/profile.mjs';

const content = text => `# Synthetic notes\n\n## Handoff\n\n${text}\n`;
const note = (name, text, selected = true) => ({ name, selected, kind: 'note', analysis: analyzeLibraryNote(text) });
const generated = (text, sources = []) => createGeneratedNote(content(text), {
  id: 'test-record', now: '2026-10-22T01:00:00Z', skillVersion: '0.25.1', metadata: { sources },
});

test('changing a proposal reclassifies retained, internal and log dependencies without changing the inventory', () => {
  const files = [
    note('archive/old one.md', content('[returns](../other.markdown)')),
    note('other.markdown', content('[first](archive/old%20one.md#handoff) and [again](archive/old%20one.md)')),
    note('history.md', generated('No visible link.', [{ type: 'document', ref: 'archive/old%20one.md#handoff' }])),
    { kind: 'log', name: 'logs/annual.md', selected: false, analysis: analyzeLibraryNote(content(
      '- [old](../archive/old%20one.md)\n- [old](../archive/old%20one.md)\n- [missing](../gone.md)'
    )) },
  ];
  const before = structuredClone(files);
  const both = buildLibraryGraph(files, new Set(['archive/old one.md', 'other.markdown']));
  assert.equal(both.partial, false);
  assert.equal(both.totals.affectedTargets, 1);
  assert.equal(both.totals.affectedReferences, 3);
  assert.equal(both.totals.internalReferences, 3);
  assert.equal(both.totals.logReferences, 2);
  assert.equal(both.totals.logUnresolved, 1);
  assert.deepEqual(both.byName.get('archive/old one.md').incoming,
    { occurrences: 5, retained: 3, internal: 2, departing: 0, logs: 2, sources: 1, unresolved: 0 });
  assert.deepEqual(both.byName.get('history.md').details, [
    { kind: 'outgoing', reference: 'source', sourceIndex: 0, target: 'archive/old one.md', relatedLine: 3 },
  ]);
  const one = buildLibraryGraph(files, new Set(['archive/old one.md']));
  assert.equal(one.totals.affectedReferences, 5);
  assert.equal(one.byName.get('other.markdown').incoming.departing, 1);
  assert.equal(one.totals.internalReferences, 0);
  const neither = buildLibraryGraph(files);
  assert.equal(neither.totals.affectedReferences, 0);
  assert.equal(neither.totals.incoming.retained, 6);
  assert.deepEqual(files, before);
});

test('missing anchors, bare hints and duplicate names never establish a dependency', () => {
  const files = [
    note('topics/a.md', content('See other.md and [same](same.md), [one](../one/same.md#absent), [two](../two/same.md#handoff), [web](https://example.com).')),
    note('one/same.md', content('First source.')), note('two/same.md', content('Second source.')),
    note('topics/other.md', content('Hint only.')),
  ];
  const { byName, totals } = buildLibraryGraph(files, new Set(['one/same.md', 'two/same.md', 'topics/other.md']));
  assert.equal(totals.affectedTargets, 1);
  assert.equal(totals.affectedReferences, 1);
  assert.equal(totals.unresolvedReferences, 3);
  assert.equal(byName.get('one/same.md').incoming.unresolved, 1);
  assert.equal(byName.get('topics/other.md').incoming.occurrences, 0);
  assert.equal(byName.get('two/same.md').incoming.occurrences, 1);
  assert.equal(byName.get('topics/other.md').possibleIncoming.occurrences, 0);
  assert.deepEqual(totals.possibleIncoming, { occurrences: 1, sources: 0, logs: 0, ambiguous: 1 });
  for (const target of ['one/same.md', 'two/same.md']) {
    const candidate = byName.get(target);
    assert.deepEqual(candidate.possibleIncoming, totals.possibleIncoming);
    assert.deepEqual(candidate.details.filter(item => item.kind === 'possible-incoming'),
      [{ kind: 'possible-incoming', reason: 'ambiguous', target: 'topics/a.md', reference: 'link', relatedLine: 5 }]);
  }
  const row = byName.get('topics/a.md');
  assert.equal(row.outgoing.external, 1);
  assert.equal(row.outgoing.ambiguous, 1);
  assert.equal(row.outgoing.hints, 1);
  assert.deepEqual(row.details.filter(item => item.kind === 'unresolved').map(item => [item.reason, item.line]),
    [['hint', 5], ['ambiguous', 5], ['fragment', 5]]);
});

test('filename comparisons consider only missing in-scope Markdown paths and never widen the selection', () => {
  const files = [
    note('current/Café.md', content('First.')),
    note('other/cafe\u0301.md', content('Second.'), false),
    note('guide.md', content('[old](missing/CAF%C3%89.md#section)')),
  ];
  const { byName, totals } = buildLibraryGraph(files);
  assert.deepEqual(totals.possibleIncoming, { occurrences: 1, sources: 0, logs: 0, ambiguous: 1 });
  assert.deepEqual(byName.get('current/Café.md').possibleIncoming, totals.possibleIncoming);
  assert.equal(byName.get('guide.md').outgoing.ambiguous, 1);
  assert.doesNotMatch(JSON.stringify([...byName]), /other|missing|CAF%/);
  files[0].selected = false;
  const hidden = buildLibraryGraph(files);
  assert.equal(hidden.totals.possibleIncoming.occurrences, 0);
  assert.equal(hidden.byName.get('guide.md').outgoing.ambiguous, 1);
});

test('unsafe paths, protected targets and existing but unverified files never suggest a namesake', () => {
  const { byName, totals } = buildLibraryGraph([
    note('guide.md', content([
      '[invalid](invalid/a.md)', '[unreadable](denied/a.md)', '[log](Logs/a.md)',
      '[external](https://example.com/a.md)', '[absolute](/a.md)', '[outside](../old/a.md)',
      '[malformed](%2f/a.md)', '![image](old/a.md)', 'a.md', '[query](old/a.md?foo)',
    ].join(' '))),
    note('invalid/a.md', 'No headings.'),
    { name: 'denied/a.md', selected: false, kind: 'note', status: 'unreadable', analysis: null },
    note('real/a.md', content('Real.')),
  ], new Set(), new Map());
  assert.equal(totals.possibleIncoming.occurrences, 0);
  assert.equal(byName.get('real/a.md').possibleIncoming.occurrences, 0);
  assert.equal(byName.get('invalid/a.md').incoming.unresolved, 1);
  assert.equal(totals.incoming.occurrences, 0);
});

test('a shared filename keeps exact occurrence totals and a bounded sample for every candidate', () => {
  const candidates = Array.from({ length: 80 }, (_, i) => note(`set${i}/history.md`, content(`Evidence ${i}.`)));
  const { byName, totals } = buildLibraryGraph([...candidates, note('guide.md', content('[read](old/history.md) '.repeat(40)))]);
  assert.deepEqual(totals.possibleIncoming, { occurrences: 40, sources: 0, logs: 0, ambiguous: 40 });
  assert.equal(totals.unresolvedReferences, 40);
  for (const { name } of candidates) {
    const row = byName.get(name);
    assert.deepEqual(row.possibleIncoming, totals.possibleIncoming);
    assert.equal(row.details.length + row.omitted, 40);
    assert.ok(row.details.length <= 12);
    assert.ok(Buffer.byteLength(JSON.stringify(row.details)) <= 2048);
  }
});

test('dependencies count without leaking private paths, hints, inaccessible targets or protected log details', () => {
  const files = [
    note('selected.md', content('[ref](private.md) [closed](private-denied.md) [unverified](private-missing.md) private-hint.md [abs](/private.md) ![image](private/map.png)')),
    note('private.md', content('Private-1234 alias. [public](selected.md) ![image](private/map.png)'), false),
    { name: 'private-denied.md', selected: true, kind: 'note', status: 'unreadable', analysis: null },
    { name: 'private/map.png', selected: false, kind: 'attachment', status: 'present' },
    { name: 'logs/private-log.md', kind: 'log', analysis: analyzeLibraryNote(content('[appears](../selected.md)')) },
  ];
  const { byName, totals } = buildLibraryGraph(files);
  assert.deepEqual([...byName.keys()], ['selected.md']);
  assert.equal(totals.outgoing.resolved, 2);
  assert.equal(totals.outgoing.unresolved, 4);
  assert.equal(totals.incoming.retained, 2);
  assert.equal(totals.incoming.logs, 1);
  assert.equal(totals.sharedAttachments, 1);
  assert.doesNotMatch(JSON.stringify([[...byName], totals]), /private/i);
});

test('invalid and unsupported targets stay unconfirmed even with a matching file or heading', () => {
  const files = [
    note('source.md', content('[unknown](unknown.md#handoff) [broken](broken.md) [invalid](invalid.md)')),
    note('unknown.md', '<!-- cuefluent\nschema_version: 19\n-->\n' + content('[link](source.md)')),
    note('broken.md', '<!-- cuefluent\nschema_version: 1\nid: [bad\n-->\n' + content('Broken.')),
    note('invalid.md', '[link](source.md)'),
  ];
  const { byName, totals } = buildLibraryGraph(files);
  assert.equal(byName.get('source.md').outgoing.resolved, 0);
  assert.equal(byName.get('source.md').outgoing.unresolved, 3);
  assert.equal(totals.incoming.unresolved, 3);
  assert.doesNotMatch(JSON.stringify(byName.get('source.md')), /unknown\.md|broken\.md|invalid\.md/);
});

test('only ordinary inspected attachments shared between distinct owners count as shared', () => {
  const files = [
    note('a.md', content('![diagram](map.png) ![same](map.png) [once](brief.pdf) [twice](brief.pdf) ![bad](private.png)')),
    note('b.md', content('![other](map.png)')),
    note('private.md', content('![private](map.png)'), false),
    ...['map.png', 'brief.pdf'].map(name => ({ name, kind: 'attachment', status: 'present' })),
    { name: 'private.png', kind: 'attachment', status: 'unreadable' },
  ];
  const { byName, totals } = buildLibraryGraph(files);
  assert.equal(totals.outgoing.attachments, 5);
  assert.equal(totals.sharedAttachments, 1);
  assert.equal(byName.get('a.md').sharedAttachments, 1);
  assert.equal(byName.get('b.md').sharedAttachments, 1);
  assert.equal(totals.outgoing.unresolved, 1);
  assert.equal(byName.get('a.md').details.find(item => item.kind === 'shared-attachment').target, 'b.md');
  assert.equal(byName.get('a.md').details.find(item => item.kind === 'shared-attachment').attachmentIndex,
    byName.get('b.md').details.find(item => item.kind === 'shared-attachment').attachmentIndex);
  assert.doesNotMatch(JSON.stringify([...byName]), /private|map\.png|brief\.pdf/);
});

test('an attachment fragment is unchecked but both owners still need the same file', () => {
  const { byName, totals } = buildLibraryGraph([
    note('a.md', content('[first](book.pdf#page=1)')),
    note('b.md', content('[whole](book.pdf)')),
    { kind: 'attachment', name: 'book.pdf', status: 'present' },
  ]);
  assert.equal(totals.sharedAttachments, 1);
  assert.equal(totals.outgoing.resolved, 1);
  assert.equal(totals.unresolvedReferences, 1);
  assert.equal(byName.get('a.md').details.find(item => item.kind === 'unresolved').reason, 'fragment');
});

test('stable IDs, work IDs, aliases and identical sections are independent of similar wording', () => {
  const item = '<!-- aliases: Café setup, TEST-124 -->\nMia verified on 2026-01-01.';
  const files = [
    note('a.md', generated(item)), note('b.md', generated(item)),
    note('c.md', content(item.replace('Mia', 'Jess').replace('Café', 'cafe'))),
    note('d.md', content(item.replace('01-01', '01-02'))),
  ];
  const { byName, totals } = buildLibraryGraph(files);
  assert.equal(totals.duplicateIds, 2);
  assert.equal(totals.repeatedSections, 2);
  assert.equal(totals.sharedAliases, 8);
  assert.equal(totals.sharedIds, 4);
  assert.equal(byName.get('a.md').details.find(item => item.kind === 'repeated-section').target, 'b.md');
  assert.equal(byName.get('c.md').repeatedSections, 0);
  assert.equal(byName.get('d.md').repeatedSections, 0);
});

test('many possible citations leave the repeated section peer and broken link visible', () => {
  const repeated = content('Consult [missing](missing.md).');
  const { byName } = buildLibraryGraph([
    note('a.md', repeated), note('history/b.md', repeated),
    ...Array.from({ length: 13 }, (_, i) => note(`guide-${i}.md`, content(`Step ${i} [old](b.md).`))),
  ]);
  const row = byName.get('history/b.md');
  assert.equal(row.repeatedSections, 1);
  assert.equal(row.outgoing.unresolved, 1);
  assert.equal(row.possibleIncoming.occurrences, 13);
  assert.equal(row.details[0].kind, 'repeated-section');
  assert.equal(row.details[0].target, 'a.md');
  assert.equal(row.details[1].kind, 'unresolved');
  assert.equal(row.details[1].line, 5);
  assert.equal(row.details[2].kind, 'possible-incoming');
  assert.equal(row.details.length + row.omitted, 15);
  assert.ok(row.details.length <= 12);
  assert.ok(Buffer.byteLength(JSON.stringify(row.details)) <= 2048);
});

test('sample limits preserve exact counts and prioritize evidence over repeated matching links', () => {
  const body = content('[read](b.md) '.repeat(60) + '[bad](missing.md)');
  const { byName, partial } = buildLibraryGraph([note('a.md', body), note('b.md', body)]);
  const row = byName.get('a.md');
  assert.equal(partial, false);
  assert.equal(row.outgoing.resolved, 60);
  assert.equal(row.outgoing.unresolved, 1);
  assert.ok(row.details.length <= 12);
  assert.ok(Buffer.byteLength(JSON.stringify(row.details)) <= 2048);
  assert.equal(row.details.length + row.omitted, 62);
  assert.deepEqual(row.details.slice(0, 2).map(item => item.kind), ['repeated-section', 'unresolved']);
});

test('a later graph limit prevents an early missing log path from suggesting a namesake', () => {
  const guide = note('guide.md', content('[old](logs/history.md)'));
  const history = note('meetings/history.md', content('Decision.'));
  const overflow = note('overflow.md', content('Many external links.'));
  overflow.analysis.references = Array(NOTE_PROFILE.corpusNodes).fill({ kind: 'link', value: 'https://example.com' });
  const graph = buildLibraryGraph([guide, history, overflow], new Set(), undefined, 'complete');
  assert.equal(graph.partial, true);
  assert.equal(graph.totals.possibleIncoming.occurrences, 0);
  assert.equal(graph.byName.get('guide.md').outgoing.unresolved, 1);
});

test('an exhausted graph budget is partial even with no individual detail omitted', () => {
  const repeated = note('overflow.md', content('Many outgoing URLs.'));
  repeated.analysis.references = Array(NOTE_PROFILE.corpusNodes + 1).fill({ kind: 'link', value: 'https://example.com' });
  const { byName, partial } = buildLibraryGraph([repeated]);
  assert.ok(partial);
  assert.equal(byName.get('overflow.md').omitted, 0);
  assert.equal(byName.get('overflow.md').outgoing.external, NOTE_PROFILE.corpusNodes);
});

test('large groups find peers without producing pairwise matches or naming dependency-only files', () => {
  const { analysis } = note('visible.md', content('Shared section.'));
  analysis.sections = Array.from({ length: 500 }, (_, line) => ({ line: line + 1, fingerprint: 'same' }));
  analysis.ids = Array(500).fill('INC-1234');
  analysis.health.aliases = Array(500).fill({ key: 'shared', alias: 'Shared', line: 1 });
  analysis.references = Array(500).fill({ kind: 'link', line: 1, value: 'unverified/match.md' });
  const files = Array.from({ length: 100 }, (_, i) => ({
    name: i === 99 ? 'visible.md' : 'other' + i + '/match.md', selected: i === 99, kind: 'note', analysis,
  }));
  const { byName, totals, partial } = buildLibraryGraph(files);
  assert.equal(partial, false);
  assert.equal(byName.size, 1);
  assert.equal(totals.repeatedSections, 500);
  assert.equal(totals.sharedAliases, 500);
  assert.equal(totals.sharedIds, 1);
  assert.equal(totals.outgoing.ambiguous, 500);
  assert.equal(totals.unresolvedReferences, 50_000);
  const row = byName.get('visible.md');
  assert.equal(row.details.length + row.omitted, 1501);
  assert.doesNotMatch(JSON.stringify(row), /other|match\.md/);
});
