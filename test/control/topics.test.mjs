import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createControlBridge } from '../../src/client/control-server.mjs';
import { previewConsolidation } from '../../src/control/consolidation.mjs';
import { createDirectNoteTools } from '../../src/control/direct-notes.mjs';
import { LIBRARY_REVIEW_SCHEMA, MAX_PROTECTED, reviewLibrary } from '../../src/control/library-review.mjs';
import { REVIEW_PAGE_BYTES } from '../../src/control/review.mjs';
import { maintainTopics, TOPIC_SCHEMA } from '../../src/control/topics.mjs';
import { createProject } from '../../src/core/settings.mjs';
import { createAnnualLog } from '../../src/logs/index.mjs';
import { hashBytes } from '../../src/storage/files.mjs';
import { initializeStore, readSettings, updateSettings } from '../../src/storage/store.mjs';

const options = { skillVersion: '0.32.0' }, tool = 'cuefluent_maintain_topics';
const invalid = { code: 'LIBRARY_REVIEW_ARGUMENT' }, stale = { code: 'LIBRARY_REVIEW_CHANGED' };
const source = '# Trial\n\n## Findings\n\nRefresh the index after import.\n';
const guide = '# Operations\n\n## Recovery\n\nCheck the import first.\n';
const topic = { name: 'Imports', destination: 'guide.md' };
const decision = { target: 'trial.md', section: 1, heading: 'Findings', kind: 'decision',
  fact: 'Refresh the index after import.', topic: topic.name, query: 'Index refresh', guideSection: 1, guideHeading: 'Recovery' };

async function fixture(t, { saving = 'review', single = false } = {}) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cue-topics-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'project'), notes = path.join(root, 'notes');
  await fs.mkdir(cwd); await fs.mkdir(notes);
  const project = createProject({ id: 'demo', root: cwd, saving, destination: single
    ? { kind: 'file', path: path.join(notes, 'trial.md') } : { kind: 'directory', path: notes } });
  const store = await initializeStore(path.join(root, 'private'), { schemaVersion: 1, projects: [project] });
  async function write(name, body) {
    const file = path.join(notes, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, body);
  }
  await write('trial.md', source);
  await write('guide.md', guide);
  async function reviewed(scope = {}) {
    const input = { projectId: project.id, ...scope };
    const { snapshot } = await reviewLibrary(store, input, options);
    return { ...input, snapshot };
  }
  const plan = input => maintainTopics(store, input, options);
  return { root, store, write, reviewed, plan };
}

// Compare files, identities and timestamps without opening any SQLite gate.
async function tree(root) {
  const names = (await fs.readdir(root, { recursive: true })).sort();
  return Promise.all(names.map(async name => {
    const file = path.join(root, name), stat = await fs.lstat(file, { bigint: true });
    const bytes = stat.isFile() && !name.endsWith('.sqlite') ? await fs.readFile(file) : null;
    return [name, stat.ino, stat.size, stat.mtimeNs, bytes];
  }));
}

function part(page, name) {
  return JSON.parse(page.parts.find(row => row.part === name).content);
}

for (const saving of ['review', 'auto']) {
  test(`a topic plan and its consolidation preview preserve the store and all notes in ${saving} mode`, async t => {
    const f = await fixture(t, { saving });
    await f.write('logs/2026.md', '# History\n\n## Entries\n\n[Trial](../trial.md)\n');
    const review = await f.reviewed({ logs: true });
    const before = await tree(f.root);
    const input = { ...review, topics: [topic], routes: [decision] };
    const page = await f.plan(input);
    assert.equal(page.state, 'previewed');
    assert.equal(page.snapshot, review.snapshot);
    assert.equal(page.desktopSearch, 'unchecked');
    assert.equal(page.next, null);
    assert.deepEqual(await f.plan(input), page);
    const [{ destination, decisions, questions, evidence }] = part(page, 'topics');
    assert.deepEqual(decisions, [{ target: decision.target, action: 'consolidate', destination: topic.destination, retain: true }]);
    assert.equal(questions[0].query, decision.query);
    assert.equal(evidence[0].claim, decision.fact);
    const content = guide.replace('## Recovery', '## Recovery\n<!-- aliases: Index refresh -->') +
      '\nRefresh the index after import. [Trial](trial.md#findings)\n';
    const candidate = { target: destination, content, expectedHash: hashBytes(guide), summary: 'Keep the recovery check.' };
    const preview = await previewConsolidation(f.store,
      { ...review, snapshot: page.snapshot, decisions, questions, evidence, candidate }, options);
    assert.equal(preview.state, 'previewed');
    assert.equal(preview.snapshot, page.snapshot);
    assert.notEqual(preview.proposal, page.proposal);
    assert.deepEqual(part(preview, 'questions'), questions);
    assert.deepEqual(part(preview, 'evidence'), evidence);
    assert.deepEqual(await tree(f.root), before);
  });
}

test('the guide handoff keeps protected and dependency competitors anonymous for terms and references', async t => {
  const f = await fixture(t, { saving: 'auto' });
  await f.write('logs/2026.md', '# Activity\n\n## Entries\n\nHistory.\n');
  await f.write('peer.md', '# Restricted\n\n## Internal\n<!-- aliases: Index refresh, Recovery -->\n[Related](guide.md)\n');
  const before = await tree(f.root);
  for (const explicit of [true, false]) {
    const call = await connect(f.store, explicit ? 'codex' : 'claude');
    const review = await f.reviewed({ logs: true, ...(explicit ? {} : { targets: ['trial.md', 'guide.md'], dependencies: true }) });
    const protect = explicit ? ['peer.md'] : [];
    for (const query of ['Index refresh', 'Recovery']) {
      const plan = await call({ ...review, topics: [topic], protect, routes: [{ ...decision, query }] });
      assert.equal(plan.isError, false);
      const page = plan.structuredContent;
      assert.ok(Object.values(page.coverage).every(area => area.state === 'complete'));
      assert.equal(page.status, 'needs-review');
      const [route] = part(page, 'routes');
      const known = query === 'Recovery';
      assert.equal(route.otherOwners, known ? 1 : null);
      assert.equal(page.counts.competingQueries, Number(known));
      assert.equal(page.counts.uncheckedCompetitors, Number(!known));
      assert.deepEqual(route.competitors, []);
      const [{ decisions, questions, evidence }] = part(page, 'topics');
      const content = guide.replace('## Recovery', '## Recovery\n<!-- aliases: Index refresh -->');
      const candidate = { target: topic.destination, content, summary: 'Keep the recovery check.', expectedHash: hashBytes(guide) };
      const response = await call({ ...review, decisions, questions, evidence, candidate }, 'cuefluent_preview_consolidation');
      assert.equal(response.isError, false);
      const preview = response.structuredContent;
      assert.equal(preview.status, 'needs-review');
      assert.doesNotMatch(JSON.stringify(response), /peer\.md|Restricted|Internal/);
      const term = part(preview, 'terms').find(row => row.kind === 'term' && row.key === query.toLowerCase());
      assert.equal(term.otherOwners, route.otherOwners);
      if (explicit) {
        const visible = await previewConsolidation(f.store,
          { ...review, decisions: decisions.filter(d => d.target !== 'peer.md'), questions, evidence, candidate }, options);
        assert.match(JSON.stringify(visible), /peer\.md/);
        assert.notEqual(visible.proposal, preview.proposal);
      }
    }
  }
  assert.deepEqual(await tree(f.root), before);
});

test('protection is preview-only and never authorizes an edit, lookup target or citation', async t => {
  const f = await fixture(t);
  await f.write('peer.md', '# Internal\n\n## Private\nHidden.\n');
  const review = await f.reviewed();
  const page = await f.plan({ ...review, topics: [topic], protect: ['peer.md'], routes: [decision] });
  const [{ decisions, questions, evidence }] = part(page, 'topics');
  const protect = { target: 'peer.md', action: 'protect' };
  assert.deepEqual(decisions[1], protect);
  const candidate = { target: 'guide.md', content: guide, expectedHash: hashBytes(guide), summary: 'Test.' };
  const input = { ...review, candidate, decisions, questions, evidence };
  const preview = changes => previewConsolidation(f.store, { ...input, ...changes }, options);
  await assert.rejects(reviewLibrary(f.store, { ...review, decisions }, options), invalid);
  await assert.rejects(preview({ questions: [{ ...questions[0], expected: { ...questions[0].expected, target: 'peer.md' } }] }), invalid);
  await assert.rejects(preview({ evidence: [{ ...evidence[0], target: 'peer.md' }] }), invalid);
  for (const change of [{ target: 'guide.md' }, { target: 'trial.md' }, { target: 'missing.md' },
    { target: 'logs/2026.md' }, { retain: true }, { destination: 'guide.md' }]) {
    await assert.rejects(preview({ decisions: [decisions[0], { ...protect, ...change }] }), invalid);
  }
});

test('preview reserves independent limits for contributors and protected paths', async () => {
  const contributors = Array.from({ length: LIBRARY_REVIEW_SCHEMA.properties.decisions.maxItems },
    (_, i) => ({ target: 'source-' + i + '.md', action: 'consolidate', destination: 'guide.md', retain: true }));
  const protectedNotes = Array.from({ length: MAX_PROTECTED }, (_, i) => ({ target: 'keep-' + i + '.md', action: 'protect' }));
  const preview = decisions => previewConsolidation(null, { projectId: 'demo', snapshot: 'a'.repeat(64) + ':' + 'b'.repeat(64),
    candidate: { target: 'guide.md', content: guide, summary: 'Check bounds.' }, decisions }, options);
  assert.equal((await preview([...contributors, ...protectedNotes])).state, 'unconfigured');
  await assert.rejects(preview([...contributors, { target: 'extra.md', action: 'keep' }]), invalid);
  await assert.rejects(preview([contributors[0], ...protectedNotes, { target: 'extra.md', action: 'protect' }]), invalid);
});

test('an inventory can be mapped to a new guide without a write or a change in review scope', async t => {
  const f = await fixture(t);
  const review = await f.reviewed();
  const before = await tree(f.root);
  const unmapped = await f.plan(review);
  const page = await f.plan({ ...review, topics: [{ ...topic, destination: 'new/guide.md' }], routes: [decision] });
  assert.equal(page.snapshot, unmapped.snapshot);
  assert.notEqual(page.proposal, unmapped.proposal);
  assert.equal(part(page, 'topics')[0].destination, 'new/guide.md');
  assert.deepEqual(await tree(f.root), before);
});

test('a single-file review never authorizes a sibling guide', async t => {
  const f = await fixture(t, { single: true });
  const review = await f.reviewed();
  await assert.rejects(f.plan(review), invalid);
  await assert.rejects(f.plan({ ...review, topics: [topic], routes: [decision] }), invalid);
});

test('the review pins dependency, protected log and sibling archive scope and content', async t => {
  const f = await fixture(t);
  const archive = { folder: 'archive', targets: ['old.md'] };
  await f.write('other.md', source);
  await f.write('logs/2026.md', '# Activity\n\n## Events\n\n[Trial](../trial.md)\n');
  await f.write('../archive/old.md', source);
  const scope = { targets: ['trial.md', 'guide.md'], dependencies: true, logs: true, archive };
  const input = { ...await f.reviewed(scope), topics: [topic], routes: [decision] };
  const before = await tree(f.root);
  const page = await f.plan(input);
  assert.equal(page.snapshot, input.snapshot);
  for (const change of [{ targets: ['trial.md'] }, { dependencies: false }, { logs: false },
    { archive: { ...archive, targets: ['different.md'] } }]) {
    await assert.rejects(f.plan({ ...input, ...change }), stale);
  }
  assert.deepEqual(await tree(f.root), before);
  for (const file of ['other.md', 'logs/2026.md', '../archive/old.md', 'guide.md', 'trial.md']) {
    const current = await f.reviewed(scope);
    await f.write(file, source + '\nRevised ' + file + '\n');
    await assert.rejects(f.plan({ ...input, ...current }), stale);
  }
  const current = await f.reviewed(scope);
  const { value, hash } = await readSettings(f.store);
  await updateSettings(f.store, { ...value, projects: [{ ...value.projects[0], saving: 'auto' }] }, { expectedHash: hash });
  await assert.rejects(f.plan(current), stale);
});

test('routing requires an exact selected source and heading, independent of inspection permission', async t => {
  const f = await fixture(t);
  await f.write('other.md', source.replace('# Trial', '# Dependency title'));
  await f.write('protected.md', source.replace('# Trial', '# Protected title'));
  await f.write('journal.md', createAnnualLog({ ...options, year: 2026, timezone: 'UTC', seriesId: 'series',
    noteId: 'journal', createdAt: '2026-01-01T00:00:00Z' }));
  const scope = { targets: ['trial.md', 'guide.md', 'protected.md', 'journal.md'], dependencies: true };
  const input = { ...await f.reviewed(scope), topics: [topic], protect: ['protected.md'], routes: [decision] };
  const page = await f.plan(input);
  assert.doesNotMatch(JSON.stringify(page), /Dependency title|Protected title|About this log/);
  for (const change of [{ target: 'other.md' }, { target: 'protected.md' },
    { target: 'journal.md', heading: 'About this log' }, { section: 2 }, { heading: 'findings' }]) {
    await assert.rejects(f.plan({ ...input, routes: [{ ...decision, ...change }] }), invalid);
  }
  const action = { target: 'guide.md', section: 1, heading: 'Recovery', kind: 'action', fact: 'Check the import first.' };
  await assert.rejects(f.plan({ ...input, routes: [action] }), invalid);
  await assert.rejects(f.plan({ ...input, topics: [{ ...topic, destination: 'other.md' }] }), invalid);
  // A topic filter can exclude a file even within a directory-wide read.
  const filtered = await f.reviewed({ topic: 'Operations' });
  await assert.rejects(f.plan({ ...filtered, topics: [topic], routes: [decision] }), invalid);
});

test('the topic argument boundary rejects non-data and mutation fields even without a store', async () => {
  const snapshot = 'a'.repeat(64) + ':' + 'b'.repeat(64);
  const input = { projectId: 'demo', snapshot, topics: [topic], routes: [decision] };
  const trap = () => assert.fail('topic arguments must not invoke accessors');
  const getter = Object.defineProperty([], '0', { enumerable: true, get: trap });
  const absent = args => maintainTopics(null, args, options);
  assert.equal((await absent(input)).state, 'unconfigured');
  await assert.rejects(absent({ projectId: 'demo' }), invalid);
  await assert.rejects(absent({ ...input, get topics() { trap(); } }), invalid);
  for (const change of [
    { snapshot: 'invented' }, { decisions: [] }, { save: true }, { candidate: {} }, { process: true },
    { cursor: 'invented' }, { topics: getter }, { routes: getter }, { protect: getter },
    { topics: [{ ...topic, get destination() { trap(); } }] }, { routes: [{ ...decision, get fact() { trap(); } }] },
    { routes: [decision, , decision] }, { protect: ['logs/2026.md'] }, { protect: ['a.md', 'A.md'] },
    { topics: [topic, { ...topic, name: 'IMPORTS' }] }, { routes: [{ ...decision, topic: 'imports' }] },
    { routes: [{ ...decision, kind: 'action' }] }, { routes: [{ ...decision, kind: 'save' }] },
    { topics: [{ ...topic, destination: 'logs/2026.md' }] }, { routes: [{ ...decision, section: 0 }] },
    { routes: [{ ...decision, fact: ' ' }] }, { routes: [{ ...decision, save: true }] },
  ]) await assert.rejects(absent({ ...input, ...change }), invalid);
  for (const key of ['fact', 'topic', 'query', 'guideSection', 'guideHeading']) {
    const route = { ...decision };
    delete route[key];
    await assert.rejects(absent({ ...input, routes: [route] }), invalid);
  }
});

function host(store, client) {
  const forbidden = () => assert.fail('a topic plan must not invoke chat or processing capabilities');
  const directNotes = createDirectNoteTools({ ...options, client, store, launchProcessing: forbidden });
  const definition = directNotes.tools.find(entry => entry.name === tool);
  assert.equal(definition.annotations.readOnlyHint, true);
  assert.deepEqual(definition.inputSchema, TOPIC_SCHEMA);
  assert.ok(!Object.hasOwn(definition.inputSchema.properties, 'decisions'));
  return createControlBridge({ client, directNotes, codexAdapter: { bindCommand: forbidden },
    executeInvocation: forbidden, readInvocation: forbidden }).protocol({ version: options.skillVersion });
}

async function connect(store, client) {
  const protocol = host(store, client);
  let id = 1;
  await protocol({ jsonrpc: '2.0', id, method: 'initialize', params: {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: {},
  } });
  await protocol({ jsonrpc: '2.0', method: 'notifications/initialized' });
  return async (args, name = tool) => (await protocol({ jsonrpc: '2.0', id: ++id, method: 'tools/call',
    params: { name, arguments: args } })).result;
}

test('both hosts expose the same read-only plan, with no chat or save action', async t => {
  const f = await fixture(t, { saving: 'auto' });
  const input = { ...await f.reviewed(), topics: [topic], routes: [decision] };
  const before = await tree(f.root);
  const expected = await f.plan(input);
  for (const client of ['codex', 'claude']) {
    const call = await connect(f.store, client);
    const result = await call(input);
    assert.equal(result.isError, false);
    assert.deepEqual(result.structuredContent, expected);
    assert.deepEqual(JSON.parse(result.content[0].text), expected);
    const refused = await call({ ...input, save: true });
    assert.equal(refused.isError, true);
    assert.equal(JSON.parse(refused.content[0].text).error, invalid.code);
    const absent = createDirectNoteTools({ ...options, store: null, client });
    assert.equal((await absent.call(tool, input)).state, 'unconfigured');
  }
  assert.deepEqual(await tree(f.root), before);
});

test('UTF-8 plan pages round-trip through the host and reject changed plans and inventories', async t => {
  const f = await fixture(t);
  const headings = Array.from({ length: 260 }, (_, i) => 'Plan ' + i + ' "été" ' + '界🧭'.repeat(30));
  await f.write('bulk.md', '# Inventory\n\n' + headings.map((heading, i) => `## ${heading}\n\nItem ${i}.\n`).join('\n'));
  const input = { ...await f.reviewed(), topics: [topic], routes: [decision] };
  const call = await connect(f.store, 'codex');
  const before = await tree(f.root);
  const first = await f.plan(input);
  assert.ok(first.next);
  const cursors = new Set(), chunks = new Map();
  let cursor;
  do {
    assert.ok(cursors.size < 32 && !cursors.has(cursor), 'pagination must advance');
    cursors.add(cursor);
    const result = await call(cursor ? { ...input, cursor } : input);
    assert.equal(result.isError, false);
    const page = result.structuredContent;
    assert.deepEqual(JSON.parse(result.content[0].text), page);
    assert.equal(page.proposal, first.proposal);
    assert.equal(page.snapshot, input.snapshot);
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= REVIEW_PAGE_BYTES);
    for (const { part, start, end, totalBytes, content } of page.parts) {
      const chunk = chunks.get(part) ?? { text: '', totalBytes };
      assert.equal(start, Buffer.byteLength(chunk.text));
      assert.equal(chunk.totalBytes, totalBytes);
      assert.ok(start < end && end <= totalBytes);
      assert.ok(content.isWellFormed() && !content.includes('\uFFFD'));
      chunk.text += content;
      assert.equal(end, Buffer.byteLength(chunk.text));
      chunks.set(part, chunk);
    }
    cursor = page.next;
  } while (cursor !== null);
  assert.ok(cursors.size > 1);
  assert.deepEqual([...chunks.keys()].sort(), ['notes', 'routes', 'sections', 'topics']);
  for (const { text, totalBytes } of chunks.values()) {
    assert.equal(Buffer.byteLength(text), totalBytes);
    assert.ok(Array.isArray(JSON.parse(text)));
  }
  const sections = JSON.parse(chunks.get('sections').text);
  assert.deepEqual(sections.filter(row => row.target === 'bulk.md').map(row => row.heading), headings);
  const next = { ...input, cursor: first.next };
  await assert.rejects(f.plan({ ...next, routes: [{ ...decision, fact: 'A different instruction.' }] }), stale);
  await assert.rejects(f.plan({ ...next, topics: [{ ...topic, destination: 'new.md' }] }), stale);
  await assert.rejects(f.plan({ ...next, protect: ['bulk.md'] }), stale);
  assert.deepEqual(await tree(f.root), before);
  await f.write('trial.md', source + '\nLater evidence.\n');
  await assert.rejects(f.plan(next), stale);
  await assert.rejects(f.plan({ ...next, ...await f.reviewed() }), stale);
});
