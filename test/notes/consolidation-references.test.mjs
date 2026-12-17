import assert from 'node:assert/strict';
import test from 'node:test';
import { compareReferences } from '../../src/notes/consolidation-references.mjs';
import { analyzeLibraryNote } from '../../src/notes/library-analysis.mjs';
import { createGeneratedNote, preserveMetadata } from '../../src/notes/metadata.mjs';

const content = text => `# Topic\n\n## Report\n\n${text}\n`;
const file = (name, text, selected = true) => ({ name, kind: 'note', selected, analysis: analyzeLibraryNote(text) });
const source = ref => ({ type: 'document', ref });
const options = { now: '2026-11-01T11:11:11Z', id: 'synthetic', skillVersion: '0.27.0' };
const generated = (text, refs) => createGeneratedNote(content(text), { ...options, metadata: { sources: refs.map(source) } });
const claim = { section: 1, target: 'archive/a.md', originalSection: 1, heading: 'Report', claim: 'A verified.', required: true };
function compare(files, candidate, other = {}) {
  const records = [];
  const result = compareReferences({ files, candidate, emit: row => records.push(row), ...other });
  return { ...result, records };
}

test('visible links and header citations resolve independently from the final destination, including hidden originals', () => {
  const files = ['a', 'b', 'c'].map(key => file(`archive/${key}.md`, content('Result.\n\n## End — state\n\nPending.')));
  const links = files.map(({ name }) => `[R](../../${name}#report) [E](../../${name}#end-state)`).join(' ');
  const draft = prefix => file('guides/team/brief.md', generated(links, files.map(f => prefix + f.name)));
  const choices = { leaving: new Set(files.map(f => f.name)) };
  const before = structuredClone(files);
  const bad = compare(files, draft(''), choices);
  assert.equal(bad.outgoing.after.resolved, 6);
  assert.equal(bad.outgoing.after.unresolved, 3);
  assert.equal(bad.needsReview, true);
  const citations = bad.records.filter(item => item.reference === 'source');
  assert.deepEqual(citations.map(item => item.after.sourceIndex), [0, 1, 2]);
  assert.ok(citations.every(item => item.after.reason === 'missing-target'));
  const fixed = compare(files, draft('../../'), choices);
  assert.equal(fixed.outgoing.after.sources, 3);
  assert.equal(fixed.outgoing.after.resolved, 9);
  assert.equal(fixed.outgoing.after.unresolved, 0);
  assert.equal(fixed.affectedTargets, 3);
  assert.equal(fixed.affectedReferences, 9);
  assert.ok(fixed.records.every(item => item.after.excluded));
  assert.equal(fixed.needsReview, false);
  assert.deepEqual(files, before);
});

test('the 129th retained citation is checked and descriptive labels are distinguished from external links', () => {
  const original = generated('Example.', Array.from({ length: 128 }, (_, i) => `Private label ${i}`));
  const updated = preserveMetadata(original, content('[remote](https://site.invalid/secret)'), {
    ...options, updated: '2026-11-02T11:11:11Z', sources: [source('archive/a.md#report')],
  }).bytes;
  const { records, outgoing } = compare([file('archive/a.md', content('Done.'))], file('brief.md', updated));
  assert.equal(outgoing.after.sources, 129);
  assert.equal(outgoing.after.external, 129);
  assert.equal(records.filter(r => r.after.reason === 'description').length, 128);
  assert.equal(records.filter(r => r.after.reason === 'url').length, 1);
  assert.equal(records.find(r => r.after.sourceIndex === 128).after.relatedLine, 3);
  assert.doesNotMatch(JSON.stringify(records), /Private label|site\.invalid|secret/);
});

test('an edit distinguishes newly broken links, pre-existing failures, corrected anchors and unrelated failures', () => {
  const old = file('brief.md', content('Same.\n\n## Old name\n\nBefore.'));
  const draft = file('brief.md', content('Same.\n\n## New name\n\nAfter.'));
  const links = file('links.md', generated('[same](brief.md#report) [old](brief.md#old-name) [old](brief.md#old-name) ' +
    '[new](brief.md#new-name) [missing](brief.md#missing) [unrelated](other.md#wrong)', ['brief.md#old-name']));
  const result = compare([links, old], draft);
  assert.equal(result.incoming.broken, 3);
  assert.equal(result.incoming.fixed, 1);
  assert.equal(result.incoming.preexisting, 1);
  assert.equal(result.incoming.unchanged, 1);
  assert.equal(result.incoming.before.resolved, 4);
  assert.equal(result.incoming.after.resolved, 2);
  assert.equal(result.records.length, 6);
  assert.ok(result.records.every(item => item.from === 'links.md'));
  assert.ok(result.needsReview);
});

test('resolved links and citations can lead to different answers under unchanged headings', () => {
  const brief = (a, b, alias = '') => file('brief.md', content(
    `${alias}### Outcome\n\n${a}\n\n## Decision\n\n### Outcome\n\n${b}\n\n## Index\n\n[See](#report)`));
  const links = file('links.md', generated('[A](brief.md#outcome)', ['brief.md#outcome-1']));
  const old = brief('Approved.', 'Pending.');
  const result = compare([links, old], brief('Pending.', 'Approved.'));
  assert.equal(result.incoming.after.resolved, 2);
  assert.equal(result.incoming.retargeted, 2);
  assert.equal(result.outgoing.retargeted, 1);
  assert.ok(result.records.every(row => row.answerChanged));
  assert.equal(result.needsReview, true);
  const unchanged = compare([links, old], brief('Approved.', 'Pending.', '<!-- aliases: Status -->\n'));
  assert.equal(unchanged.incoming.unchanged, 2);
  assert.equal(unchanged.outgoing.unchanged, 1);
  assert.equal(unchanged.needsReview, false);
});

test('a whole-note citation follows decisions beyond the first section without changing ordinary link behavior', () => {
  const brief = decision => file('brief.md', content(`Overview.\n\n## Decision\n\n${decision}`));
  const old = brief('Approved.'), draft = brief('Rejected.');
  const links = file('links.md', generated('[Overview](brief.md)', ['brief.md', 'brief.md#report']));
  const result = compare([links, old], draft);
  assert.equal(result.needsReview, true);
  assert.equal(result.incoming.after.resolved, 3);
  assert.equal(result.incoming.retargeted, 1);
  assert.equal(result.incoming.unchanged, 2);
  const citation = result.records.find(row => row.after.sourceIndex === 0);
  assert.equal(citation.change, 'retargeted');
  assert.equal(citation.answerChanged, true);
  assert.equal(citation.after.relatedLine, undefined);
  assert.doesNotMatch(JSON.stringify(result), /Approved|Rejected|[a-f0-9]{64}/);

  const restricted = compare([{ ...links, selected: false }, old], draft);
  assert.equal(restricted.needsReview, true);
  assert.equal(restricted.incoming.retargeted, 1);
  assert.deepEqual(restricted.records, []);
});

test('a whole-note citation ignores writer metadata and hidden alias changes', () => {
  const links = file('links.md', generated('Evidence.', ['brief.md']));
  const original = generated('Approved.', ['Meeting notes']);
  const old = file('brief.md', original);
  for (const text of ['Approved.', '<!-- aliases: Decision -->\nApproved.']) {
    const updated = preserveMetadata(original, content(text), {
      ...options, updated: '2026-11-02T11:11:11Z', sources: [source('Verification record')],
    }).bytes;
    const result = compare([links, old], file('brief.md', updated));
    assert.equal(result.incoming.unchanged, 1);
    assert.equal(result.needsReview, false);
    assert.equal(result.records.find(row => row.direction === 'incoming').answerChanged, false);
  }
});

test('a link to an edited section whose visible answer cannot be compared needs review', () => {
  const brief = text => file('brief.md', content(`[${text}][ref]\n\n[ref]: https://example.invalid`));
  const links = file('links.md', content('[Brief](brief.md#report)'));
  const result = compare([links, brief('Read')], brief('Revised'));
  assert.equal(result.outgoing.unchanged, 1);
  assert.equal(result.incoming.after.resolved, 1);
  assert.equal(result.records.find(row => row.direction === 'incoming').answerChanged, null);
  assert.equal(result.needsReview, true);
});

test('a proposed new target can fix an inbound link, while unverified peers and logs contribute only counts', () => {
  const files = [
    file('archive/a.md', content('[B](b.md)')),
    file('archive/b.md', content('Verified.')),
    file('restricted.md', content('[Link](brief.md#report) [Source](archive/a.md)'), false),
    { ...file('logs/hidden.md', content('[Link](../brief.md#report) [Again](../brief.md#report)'), false), kind: 'log' },
  ];
  const draft = file('brief.md', content('[Peer](restricted.md#report) [A](archive/a.md)'));
  const result = compare(files, draft, { leaving: new Set(['archive/a.md', 'archive/b.md']) });
  assert.equal(result.incoming.fixed, 3);
  assert.equal(result.logReferences, 2);
  assert.equal(result.affectedReferences, 2);
  assert.equal(result.affectedTargets, 1);
  assert.equal(result.internalReferences, 1);
  assert.equal(result.records.length, 1);
  assert.equal(result.records[0].after.target, 'archive/a.md');
  assert.doesNotMatch(JSON.stringify(result), /restricted|hidden/);
});

test('guessed links reveal neither heading matches nor the presence of out-of-selection targets', () => {
  const draft = file('public/brief.md', generated(
    '[Peer](../restricted.md#report) [Log](../logs/hidden.md#report) [Self](brief.md#report)',
    ['../restricted.md#report', '../logs/hidden.md#report']));
  const restricted = text => [
    file('restricted.md', text, false),
    { ...file('logs/hidden.md', text, false), kind: 'log' },
  ];
  const present = restricted(content('Private body.'));
  const different = restricted('# Private\n\n## Other\n\nPrivate body.\n');
  for (const scope of [{ folder: 'public' }, { targets: ['public/brief.md'] }, { topic: 'public' }]) {
    const result = compare(present, draft, { scope });
    assert.deepEqual(result, compare(different, draft, { scope }));
    assert.deepEqual(result, compare([], draft, { scope }));
    assert.equal(result.outgoing.after.unchecked, 4);
    assert.equal(result.records.length, 1);
    assert.equal(result.records[0].after.target, draft.name);
  }
  assert.deepEqual(compare(present, draft), compare(different, draft));
});

test('a complete folder can prove a local correction despite unavailable dependencies', () => {
  const draft = file('public/brief.md', content('[Unknown](../other.md) [Missing](missing.md)'));
  const referring = file('public/links.md', content('[New](brief.md)'));
  const coverage = { selection: { state: 'complete' }, dependencies: { state: 'out-of-scope' } };
  const result = compare([referring], draft, { coverage, scope: { folder: 'public' } });
  assert.equal(result.incoming.fixed, 1);
  assert.equal(result.outgoing.after.unresolved, 1);
  assert.equal(result.outgoing.after.unchecked, 1);
  assert.equal(result.records.length, 2);
});

test('out-of-scope logs never affect incoming counts, even with a log header under another name', () => {
  const protectedFiles = [
    { ...file('logs/hidden.md', content('[Entry](../brief.md#report)'), false), kind: 'log' },
    file('elsewhere.md', content('[Private](brief.md)')),
  ];
  protectedFiles[1].analysis.log = true;
  const draft = file('brief.md', content('Proposed.'));
  const options = { coverage: { logs: { state: 'out-of-scope' } } };
  assert.deepEqual(compare(protectedFiles, draft, options), compare([], draft, options));
  const approved = compare(protectedFiles, draft, { coverage: { logs: { state: 'complete' } } });
  assert.equal(approved.logReferences, 2);
  assert.equal(approved.records.length, 0);
});

test('an update pairs repeated occurrences even when the paragraphs move and distinguishes changed fragments', () => {
  const evidence = file('a b.md', content('Outcome.\n\n### Café\n\nA\n\n### Café\n\nB\n\n## Later\n\nC'));
  const old = file('notes/draft.md', content('[C](../a%20b.md#cafe-1) [C](../a%20b.md#cafe-1) [bad](../a%20b.md#old)'));
  const draft = file('notes/draft.md', content('[fixed](../a%20b.md#later)\n\n[C](../a%20b.md#cafe-1) [C](../a%20b.md#cafe-1)'));
  const result = compare([old, evidence], draft);
  assert.equal(result.outgoing.unchanged, 2);
  assert.equal(result.outgoing.fixed, 1);
  assert.equal(result.outgoing.after.resolved, 3);
  assert.equal(result.records.find(r => r.change === 'fixed').after.relatedLine, evidence.analysis.sections[1].line);
  assert.equal(result.needsReview, false);
});

test('ambiguity and removal never look like a successful correction', () => {
  const both = file('a.md', content('A.\n\n## Later\n\nB.'));
  const before = file('draft.md', content('[x](a.md#report) [y](a.md#later)'));
  const draft = file('draft.md', content('[z](a.md)'));
  const result = compare([both, before], draft);
  assert.equal(result.outgoing.removed, 2);
  assert.equal(result.outgoing.added, 1);
  assert.equal(result.needsReview, true);
  const renamed = file('a.md', content('A.\n\n## Láter\n\nC.'));
  const changed = compare([both, before], renamed);
  assert.equal(changed.incoming.retargeted, 1);
  assert.equal(changed.needsReview, true);
  const newTopic = file('a.md', '# New topic\n\n## Report\n\nA.\n\n## Later\n\nB.\n');
  assert.equal(compare([both, before], newTopic).incoming.retargeted, 2);
});

test('exact evidence mappings require selected H2s but no body link or search visibility', () => {
  const original = file('archive/a.md', content('Checked.'));
  const draft = file('draft.md', content('Summarized.'));
  const valid = compare([original], draft, { evidence: [claim], leaving: new Set([original.name]) });
  assert.deepEqual(valid.evidence, { verified: 1, missing: 0, unchecked: 0 });
  assert.equal(valid.blocked, false);
  assert.equal(valid.needsReview, false);
  for (const change of [{ section: 2 }, { originalSection: 2 }, { heading: 'Wrong' }, { target: 'missing.md' }]) {
    const result = compare([original], draft, { evidence: [{ ...claim, ...change }] });
    assert.ok(result.blocked);
    assert.equal(result.evidence.missing, 1);
    const optional = compare([original], draft, { evidence: [{ ...claim, ...change, required: false }] });
    assert.equal(optional.blocked, false);
    assert.equal(optional.needsReview, true);
    assert.doesNotMatch(JSON.stringify(optional.records), /Wrong|missing\.md|A verified/);
  }
  const edited = file(original.name, content('Revised.'));
  assert.equal(compare([original], edited, { evidence: [claim] }).evidence.unchecked, 1);
  assert.equal(compare([original], file(original.name, '# Topic\n\n## Other\n\nNew.'), { evidence: [claim] }).blocked, true);
});

test('free-form evidence locators stay manual and never override a missing required section', () => {
  const original = file('archive/a.md', content('Checked.'));
  const draft = file('draft.md', content('Summarized.'));
  const located = { ...claim, locator: 'page 999' };
  const result = compare([original], draft, { evidence: [located] });
  assert.equal(result.needsReview, true);
  assert.equal(result.blocked, false);
  assert.deepEqual(result.evidence, { verified: 0, missing: 0, unchecked: 1 });
  assert.deepEqual(result.records, [
    { kind: 'evidence', index: 0, status: 'unchecked', sectionStatus: 'verified', locator: 'manual' },
  ]);
  const missing = compare([original], draft, { evidence: [{ ...located, originalSection: 2 }] });
  assert.equal(missing.blocked, true);
  assert.equal(missing.evidence.missing, 1);
  assert.deepEqual(missing.records, [
    { kind: 'evidence', index: 0, status: 'missing', sectionStatus: 'missing', locator: 'manual' },
  ]);
});

test('unchecked files, attachment fragments and partial coverage are never proof of recovery', () => {
  const files = [{ name: 'manual.pdf', kind: 'attachment', status: 'present' },
    { name: 'unknown.md', kind: 'note', status: 'unreadable', selected: false }];
  const coverage = { dependencies: { state: 'partial' }, logs: { state: 'out-of-scope' } };
  const draft = file('draft.md', content('[pdf](manual.pdf#p2) [full](manual.pdf) [none](unknown.md) [missing](other.md)'));
  const result = compare(files, draft, { coverage });
  assert.equal(result.outgoing.after.unchecked, 3);
  assert.equal(result.outgoing.after.resolved, 1);
  assert.equal(result.logReferences, null);
  assert.equal(result.needsReview, true);
  assert.doesNotMatch(JSON.stringify(result), /manual\.pdf|unknown\.md|other\.md/);
});

test('comparison work and output budgets report partial coverage and stop promptly', () => {
  const candidate = file('draft.md', content('[A](archive/a.md) '.repeat(12)));
  const files = [file('archive/a.md', content('Verified.'))];
  const hit = compare(files, candidate, { limit: 4 });
  assert.ok(hit.partial && hit.needsReview);
  const exact = compare(files, candidate, { limit: 12 });
  assert.equal(exact.partial, false);
  assert.equal(exact.outgoing.after.resolved, 12);
  let calls = 0;
  const omitted = compare(files, candidate, { emit: () => { calls++; return false; } });
  assert.equal(calls, 1);
  assert.ok(omitted.partial && omitted.needsReview);
});
