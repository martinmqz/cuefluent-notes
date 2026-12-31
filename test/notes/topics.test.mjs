import assert from 'node:assert/strict';
import test from 'node:test';
import { createGeneratedNote } from '../../src/notes/metadata.mjs';
import { buildTopicPlan } from '../../src/notes/topics.mjs';

const note = (name, text, selected = true) => ({ name, selected, kind: 'note', status: 'read', bytes: Buffer.from(text) });
const complete = { state: 'complete', reasons: [] };
const scan = files => ({
  files, blockedNames: [], directoryNames: [],
  coverage: { selection: complete, dependencies: complete, logs: complete },
});
function plan(files, input, scope = {}, changes = {}) {
  const { summary, parts } = buildTopicPlan({ ...scan(files), ...changes }, scope, input);
  return { ...summary, ...Object.fromEntries(parts.map(([name, bytes]) => [name, JSON.parse(bytes)])) };
}

const meeting = note('meeting.md', '# Standup\n\n## Decisions\n\n[Build](missing.md#checks).\n\n## Follow-up\n\nAsk the owner.\n');
const guide = note('runbook.md', '# Operations\n\n## Releases\n<!-- aliases: Ship -->\n\nKeep a backup.\n');
const task = note('task.md', '# Feature\n\n## Owner\n<!-- aliases: Restart -->\n\nReport failures.\n');
const topics = [{ name: 'Delivery', destination: guide.name }, { name: 'Recovery', destination: 'new.md' }];
const decision = { target: meeting.name, section: 1, heading: 'Decisions', kind: 'decision', fact: 'Ship on weekdays.',
  query: 'Ship', topic: 'Delivery', guideHeading: 'Releases', guideSection: 1 };
const recovery = { ...decision, topic: 'Recovery', guideHeading: 'Retry', query: 'Restart', fact: 'Restart the worker once.' };
const action = { target: meeting.name, section: 2, heading: 'Follow-up', kind: 'action', fact: 'Ask who has approval.' };
const invalid = { code: 'LIBRARY_REVIEW_ARGUMENT' };

test('a mixed meeting maps to two guides without losing a task, an open action, a competing alias or missing evidence', () => {
  const result = plan([meeting, guide, task], { topics, routes: [decision, recovery, action] });
  assert.equal(result.status, 'needs-review');
  assert.equal(result.counts.mixedNotes, 1);
  assert.equal(result.counts.mixedSections, 1);
  assert.equal(result.counts.decisions, 2);
  assert.equal(result.counts.actions, 1);
  assert.equal(result.counts.unmapped, 1);
  assert.equal(result.counts.unresolved, 1);
  assert.equal(result.notes[0].evidence.details[0].line, 5);
  assert.equal(result.notes[0].evidence.details[0].reference, 'link');
  assert.equal(JSON.stringify(result).includes('missing.md'), false);
  assert.deepEqual(result.sections[0].routes, [0, 1]);
  assert.deepEqual(result.sections.at(-1).routes, []);
  assert.deepEqual(result.routes[2], action);
  assert.equal(result.routes[0].existingMatch, true);
  assert.equal(result.routes[0].guideMatch, 'existing');
  assert.equal(result.routes[1].guideMatch, 'proposed');
  assert.deepEqual(result.routes[1].competitors, [{ target: 'task.md', section: 1 }]);
  assert.equal(result.counts.competingQueries, 1);
  assert.equal(result.scenario.projectedFiles, 4);
  assert.deepEqual(result.scenario.original, result.scenario.retained);
  assert.deepEqual(result.topics.map(t => t.availability), ['existing', 'new']);
  for (const [i, item] of result.topics.entries()) {
    assert.deepEqual(item.decisions, [{ target: 'meeting.md', action: 'consolidate', destination: item.destination, retain: true }]);
    assert.equal(item.evidence[0].claim, result.routes[i].fact);
    assert.equal(item.questions[0].expected.target, item.destination);
  }
});

test('moving a topic into an existing guide groups decisions and flags competing proposals and changed headings', () => {
  const routes = [decision, { ...recovery, guideSection: 2, query: 'SHÍP!' }, { ...action, kind: 'conflict', topic: 'Recovery' }];
  const input = { topics: topics.map(t => ({ ...t, destination: guide.name })), routes };
  const moved = plan([meeting, guide], input);
  assert.equal(moved.scenario.projectedFiles, 2);
  assert.equal(moved.topics.length, 1);
  assert.deepEqual(moved.topics[0].names, ['Delivery', 'Recovery']);
  assert.equal(moved.topics[0].decisions.length, 1);
  assert.equal(moved.topics[0].questions.length, 2);
  assert.equal(moved.counts.conflicts, 1);
  assert.equal(moved.counts.competingQueries, 2);
  assert.ok(moved.routes.slice(0, 2).every(r => r.proposedConflict));
  const changed = plan([meeting, guide], { topics, routes: [{ ...decision, guideHeading: 'Renamed' }] });
  assert.equal(changed.counts.changedHeadings, 1);
  assert.equal(changed.routes[0].guideMatch, 'changed');
  assert.throws(() => plan([meeting, guide], { ...input, routes: [decision, recovery] }), invalid);
});

test('a proposed heading can compete with another guide’s query, but sharing the same section is unambiguous', () => {
  const source = note(meeting.name, '# Trial\n## Decisions\nStart offline.\n');
  const groups = [{ ...topics[0], destination: 'setup.md' }, topics[1]];
  const first = { ...decision, query: 'Initialize', guideHeading: 'Get started' };
  const second = { ...recovery, query: 'Prepare app', guideHeading: 'Initialize' };
  const result = plan([source], { topics: groups, routes: [first, second] });
  assert.equal(result.status, 'needs-review');
  assert.equal(result.counts.competingQueries, 1);
  assert.equal(result.routes[0].proposedConflict, true);
  assert.deepEqual(result.routes[0].proposedPeers, [{ target: 'new.md', section: 1 }]);
  assert.deepEqual(result.routes[1].proposedPeers, []);
  const shared = plan([source], { topics: groups, routes: [second, { ...second, query: 'Initialize' }] });
  assert.equal(shared.status, 'mapped');
  assert.equal(shared.counts.competingQueries, 0);
});

test('current topic and heading paths count as competitors alongside aliases', () => {
  const r = plan([meeting, guide, task], { topics, routes: [{ ...decision, query: 'Feature / Owner' }] });
  assert.deepEqual(r.routes[0].competitors, [{ target: task.name, section: 1 }]);
  assert.equal(r.counts.competingQueries, 1);
});

test('unresolved incoming fragments and filename leads require review without exposing a dependency', () => {
  const source = note('trial.md', '# Trial\n## Result\nNothing new.\n');
  const routes = [{ target: source.name, section: 1, heading: 'Result', kind: 'no-change', fact: 'Already covered.' }];
  assert.equal(plan([source], { routes }).status, 'mapped');
  for (const [href, field] of [['trial.md#gone', 'unresolvedIncoming'], ['old/trial.md', 'possibleIncoming']]) {
    const peer = note('restricted.md', '# Private\n## Links\n[Read](' + href + ')\n', false);
    const result = plan([source, peer], { routes });
    assert.equal(result.status, 'needs-review');
    assert.equal(result.counts[field], 1);
    assert.equal(result.notes[0].evidence[field], 1);
    assert.equal(result.notes[0].evidence.unresolved, 0);
    assert.doesNotMatch(JSON.stringify(result), /restricted|Private|gone|old\//);
  }
});

test('subject and exact answer suggestions never discard text or infer a no-change meeting', () => {
  const copy = note('copy.md', '# Planning\n\n## Review\n\nKeep a backup.\n');
  const same = note('same.md', '# Meeting\n\n## Follow-up\n\nKeep a backup.\n');
  const related = note('related.md', '# Planning\n\n## Operations\n\nDifferent text.\n');
  const subject = note('subject.md', '# Delivery\n\n## Discussion\n\nAsk first.\n');
  const noChange = { target: copy.name, section: 1, heading: 'Review', kind: 'no-change', fact: 'Already in the guide.' };
  const r = plan([copy, same, guide, related, subject], { topics, routes: [noChange] });
  assert.equal(r.counts.noChangeNotes, 1);
  assert.equal(r.notes[0].noChange, true);
  assert.equal(r.notes[1].noChange, false);
  assert.equal(r.counts.unmapped, 3);
  assert.equal(r.sections[0].sameAnswer.target, same.name);
  for (const i of [0, 1, 3, 4]) assert.deepEqual(r.sections[i].suggestions, [guide.name]);
  assert.equal(r.topics[0].decisions.length, 0);
  assert.equal(r.scenario.projectedFiles, 5);
  assert.ok(!JSON.stringify(r).includes('Keep a backup.'));
  for (const routes of [[noChange, noChange], [noChange, { ...noChange, kind: 'action' }], [decision, decision]])
    assert.throws(() => plan([copy, meeting, guide], { topics, routes }), invalid);
});

test('protected material and dependency-only notes cannot supply routes, visible suggestions or alias probes', () => {
  const helper = note('restricted.md', '# Sensitive\n## Private\n<!-- aliases: Restart -->\n[ref](meeting.md)\n', false);
  const annotated = note('journal.md', createGeneratedNote('# Journal\n## Private\nConfidential.\n', {
    id: 'private', skillVersion: '0.32.0', now: '2026-01-01T00:00:00Z', metadata: { type: 'log' },
  }));
  const files = [meeting, helper, annotated, task];
  const input = { topics: [topics[1]], protect: [task.name], routes: [recovery] };
  const r = plan(files, input);
  assert.equal(r.counts.protected, 2);
  assert.equal(r.sections.length, 2);
  assert.equal(r.notes[0].evidence.incoming, 1);
  assert.deepEqual(r.routes[0].competitors, []);
  assert.equal(r.routes[0].otherOwners, null);
  assert.equal(r.counts.uncheckedCompetitors, 1);
  assert.doesNotMatch(JSON.stringify(r), /restricted|Sensitive|Confidential|Private|"Owner"/);
  for (const f of [helper, task, annotated]) {
    assert.throws(() => plan(files, { ...input, topics: [{ ...topics[1], destination: f.name }] }), invalid);
    assert.throws(() => plan(files, { ...input, routes: [{ ...action, target: f.name, section: 1,
      heading: f === task ? 'Owner' : 'Private' }] }), invalid);
  }
});

test('restricted ownership counts sections only for existing selected keys, never guessed aliases', () => {
  const source = note(meeting.name, '# Trial\n## Decisions\nTest on Friday.\n');
  const peer = note('hidden.md', '# Internal\n## Ship\n<!-- aliases: SHÍP, Ship -->\nFirst.\n\n## Methods\n<!-- aliases: Ship -->\nSecond.\n');
  const input = { topics: [topics[0]], routes: [decision] };
  for (const selected of [true, false]) {
    const args = { ...input, protect: selected ? [peer.name] : [] };
    const files = [source, guide, { ...peer, selected }];
    const r = plan(files, args);
    assert.equal(r.status, 'needs-review');
    assert.equal(r.counts.competingQueries, 1);
    assert.equal(r.counts.uncheckedCompetitors, 0);
    assert.equal(r.routes[0].otherOwners, 2);
    assert.deepEqual(r.routes[0].competitors, []);
    assert.doesNotMatch(JSON.stringify([r.sections, r.routes]), /hidden|Internal|Methods|SHÍP/);
    const clean = plan([source, guide, note(peer.name, '# Internal\n## Methods\nNothing shared.\n', selected)], args);
    assert.equal(clean.status, 'mapped');
    assert.equal(clean.routes[0].otherOwners, 0);
    const guessed = { ...args, routes: [{ ...decision, query: 'Internal / Methods' }] };
    const hit = plan(files, guessed);
    const miss = plan([source, guide, note(peer.name, '# Internal\n## Another\nNothing shared.\n', selected)], guessed);
    assert.equal(hit.status, 'needs-review');
    assert.equal(hit.routes[0].otherOwners, null);
    assert.equal(hit.counts.uncheckedCompetitors, 1);
    assert.deepEqual(hit.routes, miss.routes);
    assert.equal(hit.status, miss.status);
  }
});

test('limited scope and incomplete dependencies cannot clear unchecked lookups', () => {
  const source = note(meeting.name, '# Trial\n## Decisions\nTest on Friday.\n');
  const input = { topics: [topics[0]], routes: [{ ...decision, query: 'Unseen' }] };
  const files = [source, guide];
  assert.equal(plan(files, input).status, 'mapped');
  const limited = plan(files, input, { targets: files.map(file => file.name), dependencies: true });
  assert.equal(limited.status, 'needs-review');
  assert.equal(limited.routes[0].otherOwners, null);
  const coverage = { selection: complete, dependencies: { state: 'partial', reasons: ['note-limit'] }, logs: complete };
  const partial = plan([...files, note('hidden.md', '# Internal\n## Ship\nAnother.\n', false)],
    { ...input, routes: [decision] }, {}, { coverage });
  assert.equal(partial.routes[0].otherOwners, null);
  assert.equal(partial.counts.uncheckedCompetitors, 1);
  assert.equal(partial.counts.competingQueries, 0);
});

test('an uninspected destination stays unknown, and collisions and invalid contributors fail closed', () => {
  const coverage = { selection: complete, dependencies: { state: 'out-of-scope', reasons: [] }, logs: complete };
  const input = { topics: [topics[1]], routes: [recovery] };
  const r = plan([meeting], input, {}, { coverage });
  assert.equal(r.topics[0].availability, 'unknown');
  assert.equal(r.scenario.projectedFiles, null);
  assert.equal(r.status, 'needs-review');
  assert.throws(() => plan([meeting], input, {}, { blockedNames: ['NEW.md'] }), invalid);
  assert.throws(() => plan([meeting], input, {}, { directoryNames: ['new.md'] }), invalid);
  assert.throws(() => plan([meeting], { topics: [...topics, { name: 'Nested', destination: 'new.md/page.md' }] }), invalid);
  for (const route of [{ ...recovery, section: 2 }, { ...recovery, heading: 'Earlier' }, { ...recovery, query: '---' },
    { ...recovery, topic: 'Unknown' }, { ...recovery, target: 'new.md' }])
    assert.throws(() => plan([meeting], { ...input, routes: [route] }), invalid);
});
