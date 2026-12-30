import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createProject } from '../../src/core/settings.mjs';
import { initializeStore, readSettings, updateSettings } from '../../src/storage/store.mjs';
import { createGeneratedNote } from '../../src/notes/index.mjs';
import { createAnnualLog } from '../../src/logs/index.mjs';
import { reviewLibrary } from '../../src/control/library-review.mjs';
import { createDirectNoteTools } from '../../src/control/direct-notes.mjs';
import { createControlBridge } from '../../src/client/control-server.mjs';

const skillVersion = '0.26.0';
const plain = (title, body = 'The work is complete.') => `# ${title}\n\n## Evidence\n\n${body}\n`;
const generated = (id, body, now = '2026-05-12T16:40:00Z', metadata = {}) => createGeneratedNote(body, { id, now, skillVersion, metadata });
const choice = (target, destination = 'summary.md', retain = false) => ({ target, action: 'consolidate', destination, retain });
const invalid = { code: 'LIBRARY_REVIEW_ARGUMENT' };
const stale = { code: 'LIBRARY_REVIEW_CHANGED' };

async function fixture(t, single = false) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'library-review-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'project'), notes = path.join(root, 'notes');
  await fs.mkdir(cwd); await fs.mkdir(notes);
  const project = createProject({ id: 'demo', root: cwd, destination: single
    ? { kind: 'file', path: path.join(notes, 'only.md') } : { kind: 'directory', path: notes } });
  const store = await initializeStore(path.join(root, 'private'), { schemaVersion: 1, projects: [project] });
  async function write(name, body) {
    const file = path.join(notes, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, body);
    return file;
  }
  const review = (input = {}, limits) => reviewLibrary(store, { projectId: 'demo', ...input }, { skillVersion, limits });
  return { root, notes, store, write, review };
}
async function snapshotTree(root) {
  const paths = (await fs.readdir(root, { recursive: true })).sort();
  return Promise.all(paths.map(async name => {
    const file = path.join(root, name), stat = await fs.lstat(file, { bigint: true });
    return [name, stat.ino, stat.size, stat.mtimeNs, stat.isFile() ? await fs.readFile(file) : null];
  }));
}

async function library(t) {
  const f = await fixture(t);
  await f.write('guide.md', generated('guide', plain('Guide', 'Verify the configuration first.'), '2025-12-31T23:45:00Z'));
  await f.write('mixed.md', plain('Mixed', '[Old](work/a.md#evidence)\n\n## Next\n\nStill open.'));
  await f.write('work/a.md', generated('first', plain('ABC-120', '[Other](b.md) [Missing](unavailable.md)')));
  await f.write('work/b.md', plain('ABC-1200', 'Confirmed in May.'));
  await f.write('logs/2026.md', plain('History', '[One](../work/a.md) and [Again](../work/a.md#evidence)'));
  return f;
}

test('review includes healthy and mixed notes, separates protected logs, and makes no filesystem changes', async t => {
  const f = await library(t);
  await fs.writeFile(path.join(f.root, 'desktop-settings.json'), '{}');
  const before = await snapshotTree(f.root);
  const result = await f.review({ logs: true });
  assert.equal(result.state, 'reviewed');
  assert.equal(result.uncheckedDependencies, false);
  assert.deepEqual(Object.values(result.coverage).map(part => [part.state, part.inspected, part.total]),
    [['complete', 4, 4], ['complete', 4, 4], ['complete', 1, 1]]);
  assert.deepEqual(result.notes.map(row => row.target), ['guide.md', 'mixed.md', 'work/a.md', 'work/b.md']);
  assert.deepEqual(result.notes.map(row => row.suggestion.action), ['keep', 'review', 'review', 'review']);
  assert.equal(result.selection.healthy, 4);
  assert.equal(result.selection.metadata.absent, 2);
  assert.equal(result.protectedLogs.files, 1);
  assert.equal(result.relations.logReferences, 2);
  assert.equal(result.notes[2].relations.incoming.occurrences, 3);
  assert.equal(result.notes[2].relations.outgoing.unresolved, 1);
  assert.deepEqual(result.scenario.original, result.scenario.projected);
  assert.equal(result.scenario.original.files, 5);
  assert.equal(result.scenario.original.sections, 6);
  assert.equal(result.next, null);
  assert.deepEqual(await snapshotTree(f.root), before);
});

const archive = { folder: 'archive/team', targets: ['history/Trial #1.md'] };
const reference = '../../../archive/team/history/Trial%20%231.md';

async function addDestination(f, destination, id = 'second') {
  const { value, hash } = await readSettings(f.store);
  const root = path.join(f.root, id);
  await fs.mkdir(root);
  const project = createProject({ id, root, destination: { kind: 'directory', path: destination } });
  await updateSettings(f.store, { ...value, projects: [...value.projects, project] }, { expectedHash: hash });
}

test('a selected archive candidate reports legacy citations separately from proven dependencies', async t => {
  const f = await fixture(t);
  const target = 'meetings/design.md';
  await f.write(target, plain('Design', 'Approved design details.'));
  // Eight working links and eight working sources coexist with four
  // obsolete sources, one bare filename and three old root-relative paths.
  for (let i = 0; i < 8; i++) {
    const sources = [{ type: 'document', ref: '../meetings/design.md' }];
    if (i < 4) sources.push({ type: 'document', ref: i === 0 ? 'design.md' : 'meetings/design.md', locator: 'Private locator' });
    await f.write(`topics/private-${i}.md`, generated(`private-${i}`,
      plain('Private title', '[Decision](../meetings/design.md#evidence)'), undefined, { sources }));
  }
  await f.write('logs/private.md', plain('Private log', '[Old](old/design.md)'));

  const scope = { targets: [target] };
  const narrow = await f.review(scope);
  assert.equal(narrow.notes[0].relations.possibleIncoming.occurrences, 0);
  assert.equal(narrow.relations.possibleIncoming.logs, null);
  const ordinary = await f.review({ ...scope, dependencies: true });
  assert.deepEqual(ordinary.relations.possibleIncoming, { occurrences: 4, sources: 4, logs: null, ambiguous: 0 });
  assert.equal(ordinary.relations.incoming.occurrences, 16);
  const explicit = await f.review({ targets: [target, 'topics/design.md'], dependencies: true });
  assert.deepEqual(explicit.skipped, { missing: 1 });
  assert.deepEqual(explicit.relations.possibleIncoming, ordinary.relations.possibleIncoming);
  const full = { ...scope, dependencies: true, logs: true };
  const before = await snapshotTree(f.root);
  const review = await f.review(full);
  const model = await f.review({ ...full, snapshot: review.snapshot, decisions: [{ target, action: 'archive-candidate' }] });
  for (const page of [review, model]) {
    const [note] = page.notes;
    assert.deepEqual(note.relations.possibleIncoming, { occurrences: 5, sources: 4, logs: 1, ambiguous: 0 });
    assert.deepEqual(page.relations.possibleIncoming, note.relations.possibleIncoming);
    assert.equal(note.relations.incoming.occurrences, 16);
    assert.equal(note.relations.incoming.sources, 8);
    assert.equal(note.relations.incoming.unresolved, 0);
    assert.equal(page.relations.unresolvedReferences, 5);
    assert.equal(page.relations.logReferences, 0);
    assert.equal(page.relations.logUnresolved, 1);
    assert.ok(note.suggestion.reasons.includes('possible-reference'));
    assert.deepEqual(note.relations.details, []);
    assert.doesNotMatch(JSON.stringify(page), /private|old\/design|possible-incoming|sourceIndex/i);
  }
  assert.equal(model.relations.affectedReferences, 16);
  assert.deepEqual(await snapshotTree(f.root), before);
});

test('a log header outside logs/ preserves both verified and possible citations without making the log a candidate', async t => {
  const f = await fixture(t);
  const log = createAnnualLog({ year: 2026, seriesId: 'series', timezone: 'UTC',
    noteId: 'annual', createdAt: '2026-01-01T00:00:00Z', skillVersion });
  await f.write('journal.md', log + '\n[Old](old/design.md) [Current](meetings/design.md)\n');
  await f.write('meetings/design.md', plain('Design', 'Decision details.'));
  const page = await f.review();
  assert.equal(page.coverage.dependencies.state, 'complete');
  assert.equal(page.coverage.logs.state, 'out-of-scope');
  const journal = page.notes.find(note => note.target === 'journal.md');
  assert.deepEqual(journal.suggestion, { action: 'keep', reasons: ['protected-log'] });
  const candidate = page.notes.find(note => note.target === 'meetings/design.md');
  assert.equal(candidate.relations.incoming.occurrences, 1);
  assert.deepEqual(candidate.relations.possibleIncoming, { occurrences: 1, sources: 0, logs: null, ambiguous: 0 });
  assert.ok(candidate.suggestion.reasons.includes('possible-reference'));
  assert.equal(candidate.relations.details.some(item => item.kind === 'possible-incoming'), false);
  const narrow = await f.review({ targets: ['meetings/design.md'], dependencies: true });
  assert.deepEqual(narrow.relations.possibleIncoming, candidate.relations.possibleIncoming);
  assert.doesNotMatch(JSON.stringify(narrow), /journal\.md/);
});

test('a stale path into logs/ suggests a namesake only after complete protected coverage', async t => {
  const f = await fixture(t);
  await f.write('meetings/design.md', plain('Design', 'Decision details.'));
  await f.write('index.md', generated('index', plain('Index', '[Old](logs/design.md)'), undefined,
    { sources: [{ type: 'document', ref: 'logs/design.md' }] }));
  await f.write('logs/2025.md', plain('Earlier', 'Log details.'));
  await f.write('logs/2026.md', plain('Later', 'More history.'));

  const closed = await f.review();
  assert.equal(closed.coverage.logs.state, 'out-of-scope');
  assert.equal(closed.relations.possibleIncoming.occurrences, 0);
  const partial = await f.review({ logs: true }, { notes: 3 });
  assert.equal(partial.coverage.logs.state, 'partial');
  assert.equal(partial.relations.possibleIncoming.occurrences, 0);
  const full = await f.review({ logs: true });
  assert.equal(full.uncheckedDependencies, false);
  const candidate = full.notes.find(note => note.target === 'meetings/design.md');
  assert.deepEqual(candidate.relations.possibleIncoming, { occurrences: 2, sources: 1, logs: 0, ambiguous: 0 });
  assert.equal(candidate.relations.incoming.occurrences, 0);
  assert.equal(candidate.suggestion.action, 'review');
  assert.equal(full.relations.unresolvedReferences, 2);
  assert.doesNotMatch(JSON.stringify(full), /logs\//);

  await f.write('logs/design.md', plain('Archived decision', 'Still present.'));
  const exact = await f.review({ logs: true });
  assert.equal(exact.coverage.logs.state, 'complete');
  assert.equal(exact.relations.possibleIncoming.occurrences, 0);
  assert.equal(exact.relations.outgoing.resolved, 2);
});

test('a filename lead sends a repeated note to review and identifies only selected citing notes', async t => {
  const f = await fixture(t);
  await f.write('a.md', plain('Repeated'));
  await f.write('history/b.md', plain('Repeated'));
  await f.write('topics/source.md', generated('new', plain('Summary'), undefined, {
    sources: [{ type: 'document', ref: 'b.md', locator: 'Sensitive locator' }],
  }));
  const page = await f.review();
  const row = page.notes.find(note => note.target === 'history/b.md');
  assert.equal(row.suggestion.action, 'review');
  assert.ok(row.suggestion.reasons.includes('possible-reference'));
  assert.equal(row.relations.incoming.occurrences, 0);
  assert.equal(row.relations.possibleIncoming.sources, 1);
  assert.deepEqual(row.relations.details.find(item => item.kind === 'possible-incoming'),
    { kind: 'possible-incoming', reason: 'basename', target: 'topics/source.md', reference: 'source', sourceIndex: 0 });
  assert.doesNotMatch(JSON.stringify(page), /Sensitive locator/);
});

test('archive gaps affect referring notes without changing incoming coverage or unrelated suggestions', async t => {
  const f = await fixture(t);
  await f.write('guides/team/guide.md', plain('Guide', '[old](' + reference + ')'));
  await f.write('other.md', plain('Other', 'An unrelated answer.'));
  await f.write('logs/2026.md', plain('History', 'A historical record.'));
  const scope = { dependencies: true, logs: true };
  const before = await f.review(scope);
  const after = await f.review({ ...scope, archive });
  assert.deepEqual(after.coverage.archive.reasons, ['missing']);
  assert.equal(before.uncheckedDependencies, false);
  assert.equal(after.uncheckedDependencies, false);
  assert.equal(before.notes[1].suggestion.action, 'keep');
  assert.deepEqual(after.notes[1].suggestion, before.notes[1].suggestion);
  assert.deepEqual(after.notes[0].suggestion.reasons, ['unresolved-reference']);
  assert.equal((await f.review({ archive, logs: false })).uncheckedDependencies, true);
});

for (const cause of ['junction', 'EACCES', 'FILESYSTEM_IDENTITY_UNVERIFIED']) {
  test('an uncheckable destination in another project limits only archive coverage (' + cause + ')', async t => {
    const f = await fixture(t);
    await f.write('guides/team/guide.md', plain('Guide', '[old](' + reference + ')'));
    const evidence = await f.write('../archive/team/history/Trial #1.md', plain('Original'));
    const other = path.join(f.root, 'other-notes');
    await addDestination(f, other);
    if (cause === 'junction') {
      await fs.symlink(path.join(f.root, 'archive'), other, 'junction');
    } else {
      const lstat = fs.lstat;
      t.mock.method(fs, 'lstat', async (file, ...args) => {
        if (file === other) throw Object.assign(new Error('restricted'), { code: cause });
        return lstat(file, ...args);
      });
    }
    const open = fs.open;
    t.mock.method(fs, 'open', async (file, ...args) => {
      assert.notEqual(file, evidence);
      return open(file, ...args);
    });
    const result = await f.review({ archive });
    assert.deepEqual(result.coverage.archive, { state: 'unavailable', reasons: ['other-destination-unverified'],
      inspected: 0, total: 1, unavailable: [0] });
    assert.equal(result.coverage.selection.state, 'complete');
    assert.equal(result.relations.outgoing.unchecked, 1);
    assert.ok(result.notes[0].suggestion.reasons.includes('unchecked-archive'));
    assert.doesNotMatch(JSON.stringify(result), /other-notes|restricted/);
  });
}

test('an unverified volume cannot mask an overlapping destination or weaken archive identity checks', async t => {
  const f = await fixture(t);
  const other = path.join(f.root, 'other-notes');
  await addDestination(f, other);
  await addDestination(f, path.join(f.root, 'archive'), 'third');
  const lstat = fs.lstat;
  let unavailable = other;
  t.mock.method(fs, 'lstat', async (file, ...args) => {
    if (file === unavailable) throw Object.assign(new Error('restricted'), { code: 'FILESYSTEM_IDENTITY_UNVERIFIED' });
    return lstat(file, ...args);
  });
  await assert.rejects(f.review({ archive }), invalid);
  unavailable = await f.write('../evidence/old.md', plain('Original'));
  await assert.rejects(f.review({ archive: { folder: 'evidence', targets: ['old.md'] } }),
    { code: 'FILESYSTEM_IDENTITY_UNVERIFIED' });
});

test('a missing drive root for another destination leaves the lexical boundary in force', async t => {
  const f = await fixture(t);
  await addDestination(f, path.join(f.root, 'offline', 'notes'));
  await f.write('../archive/team/history/Trial #1.md', plain('Original'));
  await f.write('guides/team/guide.md', plain('Guide', '[old](' + reference + ')'));
  // Simulate ENOENT on the root of the next configured destination only.
  const realpath = fs.realpath, lstat = fs.lstat;
  let checkingDestinations = false, previous, misses = 0;
  t.mock.method(fs, 'realpath', async (file, ...args) => {
    checkingDestinations = file === f.notes;
    previous = null;
    return realpath(file, ...args);
  });
  t.mock.method(fs, 'lstat', async (file, ...args) => {
    if (checkingDestinations && previous === f.notes && file === path.parse(f.root).root) {
      checkingDestinations = false;
      misses++;
      throw Object.assign(new Error('absent drive'), { code: 'ENOENT' });
    }
    previous = file;
    return lstat(file, ...args);
  });
  const result = await f.review({ archive });
  assert.ok(misses > 0);
  assert.equal(result.coverage.archive.state, 'complete');
  assert.equal(result.relations.outgoing.archived, 1);
});

test('alternate parent spelling preserves exact archive spellings and canonical overlap checks', async t => {
  const f = await fixture(t);
  await f.write('../archive/team/history/Trial #1.md', plain('Original'));
  await f.write('guides/team/guide.md', plain('Guide', '[old](' + reference + ')'));
  const other = path.join(f.root, 'alias');
  await fs.mkdir(other);
  await addDestination(f, other);
  const realpath = fs.realpath;
  const canonical = path.join(path.dirname(f.root), 'canonical-' + path.basename(f.root));
  let overlap = false;
  t.mock.method(fs, 'realpath', async (file, ...args) => {
    if (overlap && file === other) return path.join(canonical, 'archive');
    const actual = await realpath(file, ...args);
    return actual === f.root || actual.startsWith(f.root + path.sep)
      ? path.join(canonical, path.relative(f.root, actual)) : actual;
  });
  const result = await f.review({ archive });
  assert.equal(result.coverage.archive.state, 'complete');
  assert.equal(result.relations.outgoing.archived, 1);
  const wrong = await f.review({ archive: { ...archive, targets: ['history/trial #1.md'] } });
  assert.equal(wrong.coverage.archive.inspected, 0);
  overlap = true;
  await assert.rejects(f.review({ archive }), invalid);
});

test('a scoped archive verifies eight jumps and one source without listing, importing or following evidence', async t => {
  const f = await fixture(t);
  const scope = { targets: ['guides/team/guide.md'] };
  const links = Array.from({ length: 8 }, (_, i) => '[check](' + reference + '#check-' + (i % 7) + ')');
  const body = plain('Guide', links.join('\n') + '\n[unapproved](../../../archive/team/other.md)');
  await f.write(scope.targets[0], generated('guide', body, undefined, { sources: [{ type: 'document', ref: reference }] }));
  const evidence = '# Private marker\n' + Array.from({ length: 7 }, (_, i) =>
    '\n## Check ' + i + '\n\n[More](../other.md)\n').join('');
  const allowed = await f.write('../archive/team/history/Trial #1.md', evidence);
  await f.write('../archive/team/other.md', plain('Do not open'));
  const before = await snapshotTree(f.notes);
  const opened = [], open = fs.open, list = fs.opendir;
  t.mock.method(fs, 'open', async (file, ...args) => {
    if (file.startsWith(path.join(f.root, 'archive'))) opened.push(file);
    return open(file, ...args);
  });
  t.mock.method(fs, 'opendir', async (dir, ...args) => {
    assert.ok(dir.startsWith(f.notes), 'unexpected enumeration outside the notes folder');
    return list(dir, ...args);
  });
  const current = await f.review(scope);
  assert.equal(current.relations.outgoing.unresolved, 10);
  assert.equal(current.coverage.archive, undefined);
  assert.deepEqual(opened, []);
  const checked = await f.review({ ...scope, archive });
  assert.deepEqual(opened, [allowed]);
  assert.deepEqual(checked.coverage.archive, { state: 'complete', inspected: 1, total: 1, unavailable: [], reasons: [] });
  assert.deepEqual(checked.scenario, current.scenario);
  assert.deepEqual(checked.selection, current.selection);
  assert.equal(checked.relations.outgoing.archived, 9);
  assert.equal(checked.relations.outgoing.sources, 1);
  assert.equal(checked.relations.outgoing.unresolved, 1);
  assert.equal(checked.notes[0].relations.details.filter(item => item.archiveIndex === 0).length, 9);
  assert.doesNotMatch(JSON.stringify(checked), /Private marker|Trial|other\.md|archive\/team|Check 0/);
  await assert.rejects(f.review({ ...scope, snapshot: checked.snapshot }), stale);
  assert.equal((await f.review(scope)).snapshot, current.snapshot);
  assert.deepEqual(opened, [allowed]);
  assert.deepEqual(await snapshotTree(f.notes), before);
});

test('archive verification does not depend on outbound link and work ID sample sizes', async t => {
  const f = await fixture(t);
  await f.write('guides/team/guide.md', generated('guide', plain('Guide', '[See](' + reference + '#evidence)'),
    undefined, { sources: [{ type: 'document', ref: reference }] }));
  const ids = Array.from({ length: 1030 }, (_, i) => 'PR ' + i).join(' ');
  await f.write('../archive/team/history/Trial #1.md', plain('Original', ids + '\n' + '[e](a.md) '.repeat(4100)));
  const result = await f.review({ archive });
  assert.equal(result.relations.outgoing.archived, 2);
  assert.equal(result.relations.unresolvedReferences, 0);
  assert.equal(result.coverage.archive.state, 'complete');
});

test('archive inputs are exact, bounded, inert and separate from all configured destinations and private storage', async t => {
  const f = await fixture(t);
  const { value, hash } = await readSettings(f.store);
  const root = path.join(f.root, 'other');
  await fs.mkdir(root);
  const second = createProject({ id: 'other', root, destination: { kind: 'file', path: path.join(root, 'file.md') } });
  await updateSettings(f.store, { ...value, projects: [...value.projects, second] }, { expectedHash: hash });
  for (const input of [
    null, {}, { ...archive, recursive: true }, { ...archive, targets: [] },
    ...['notes', 'NOTES/old', 'private', 'private/sub', 'other', 'a/logs', 'a/.git', 'a/'.repeat(15) + 'b']
      .map(folder => ({ ...archive, folder })),
    ...[['nested/Logs/log.md'], ['folder/.Trash/old.md'], ['a.md', 'A.MD'], ['É.md', 'E\u0301.md'],
      ['guide.png'], Array.from({ length: 129 }, (_, i) => i + '.md')].map(targets => ({ ...archive, targets })),
    { ...archive, get targets() { assert.fail('accessor executed'); } },
  ]) await assert.rejects(f.review({ archive: input }), invalid);
  for (const folder of ['../old', '/old', 'old\\team', 'old//team', 'C:/secret'])
    await assert.rejects(f.review({ archive: { ...archive, folder } }), { code: 'PATH_INVALID' });
  await assert.rejects(f.review({ archive: { ...archive, targets: ['../a.md'] } }), { code: 'PATH_INVALID' });
  const single = await fixture(t, true);
  await assert.rejects(single.review({ archive }), invalid);
});

test('a configured destination alias cannot grant archive access to the same directory', async t => {
  const f = await fixture(t);
  const alias = path.join(f.root, 'noteſ');
  // Simulate the alternate existing spelling on case-sensitive volumes too.
  const realpath = fs.realpath;
  try { await fs.mkdir(alias); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  let resolved = f.notes;
  t.mock.method(fs, 'realpath', async (file, ...args) => file === alias ? resolved : realpath(file, ...args));
  await addDestination(f, alias);
  await assert.rejects(reviewLibrary(f.store, { projectId: 'second', archive: { folder: 'notes', targets: ['topic.md'] } },
    { skillVersion }), invalid);
  const evidence = await f.write('../archive/team/history/Trial #1.md', plain('Record'));
  const open = fs.open;
  t.mock.method(fs, 'open', async (file, ...args) => {
    if (file === evidence) resolved = path.join(f.root, 'archive');
    return open(file, ...args);
  });
  await assert.rejects(f.review({ archive }), stale);
});

test('archive coverage distinguishes missing evidence, unsafe paths, protected metadata and exhausted budgets', async t => {
  const f = await fixture(t), base = path.join(f.root, 'archive');
  const targets = ['good.md', 'missing.md', 'alias/other.md', 'hard.md', 'invalid.md', 'annual.md', 'GOOD.mdx.md'];
  const scope = { archive: { folder: 'archive', targets } };
  const guide = plain('Guide', targets.map(name => '[See](../archive/' + name + ')').join(' '));
  await f.write('guide.md', guide);
  await f.write('../archive/good.md', plain('Good'));
  const other = await f.write('../secret/other.md', plain('Restricted'));
  await fs.symlink(path.dirname(other), path.join(base, 'alias'), 'junction');
  await fs.link(other, path.join(base, 'hard.md'));
  await f.write('../archive/invalid.md', Buffer.from([0xff]));
  await f.write('../archive/annual.md', createAnnualLog({ year: 2026, seriesId: 'series', timezone: 'UTC',
    noteId: 'annual', createdAt: '2026-01-01T00:00:00Z', skillVersion }));
  await f.write('../archive/good.mdx.md', plain('Different case'));
  const open = fs.open;
  t.mock.method(fs, 'open', async (file, ...args) => {
    assert.doesNotMatch(file, /[/\\](?:alias|secret)[/\\]|[/\\](?:hard|GOOD\.mdx)\.md$/);
    return open(file, ...args);
  });
  const checked = await f.review(scope);
  assert.equal(checked.coverage.archive.state, 'partial');
  assert.deepEqual(checked.coverage.archive.unavailable, [1, 2, 3, 4, 5, 6]);
  assert.equal(checked.relations.outgoing.archived, 1);
  const details = checked.notes[0].relations.details;
  assert.equal(details.find(item => item.archiveIndex === 1).reason, 'missing-target');
  assert.equal(details.find(item => item.archiveIndex === 2).reason, 'unavailable');
  const capped = await f.review(scope, { notes: 1 });
  assert.deepEqual(capped.coverage.archive.reasons, ['note-limit']);
  assert.equal(capped.relations.outgoing.archived, 0);
  assert.equal(capped.relations.outgoing.unchecked, targets.length);
  assert.equal(capped.relations.outgoing.unresolved, 0);
  assert.ok(capped.notes[0].suggestion.reasons.includes('unchecked-archive'));
  const bytes = await f.review(scope, { bytes: Buffer.byteLength(guide) });
  assert.ok(bytes.coverage.archive.reasons.includes('byte-limit'));
  assert.equal(bytes.coverage.archive.inspected, 0);
});

test('archive snapshot and cursor detect same-byte replacements, missing targets appearing and scope changes', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 44; i++) await f.write(i + '.md', plain('g'.repeat(490)));
  const file = await f.write('../archive/team/history/Trial #1.md', plain('First'));
  const first = await f.review({ archive });
  assert.ok(first.next);
  const next = () => f.review({ archive, cursor: first.next });
  assert.equal((await next()).snapshot, first.snapshot);
  await assert.rejects(f.review({ cursor: first.next, archive: { ...archive, folder: 'elsewhere' } }), stale);
  const replacement = await f.write('../replacement.md', plain('First'));
  await fs.rename(replacement, file);
  await assert.rejects(next(), stale);
  await fs.rename(path.dirname(file), path.dirname(file) + '-old');
  const missing = await f.review({ archive });
  assert.deepEqual(missing.coverage.archive.reasons, ['missing']);
  await f.write('../archive/team/history/Trial #1.md', plain('First'));
  await assert.rejects(f.review({ archive, snapshot: missing.snapshot }), stale);
});

test('note-limited archive targets bind review pages without opening their contents', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 44; i++) await f.write(i + '.md', plain('g'.repeat(490)));
  const file = await f.write('../archive/team/history/Trial #1.md', plain('First'));
  const replacement = await f.write('../replacement.md', plain('First'));
  const open = fs.open;
  t.mock.method(fs, 'open', async (name, ...args) => {
    assert.notEqual(name, file, 'the shared read budget is exhausted');
    return open(name, ...args);
  });
  const review = args => f.review({ archive, ...args }, { notes: 44 });
  const first = await review();
  assert.ok(first.next);
  assert.deepEqual(first.coverage.archive, { state: 'unavailable', reasons: ['note-limit'],
    inspected: 0, total: 1, unavailable: [0] });
  assert.equal((await review({ cursor: first.next })).snapshot, first.snapshot);
  await fs.rename(replacement, file);
  await assert.rejects(review({ cursor: first.next }), stale);
  const replaced = await review();
  await fs.rename(file, replacement);
  await assert.rejects(review({ snapshot: replaced.snapshot }), stale);
  const absent = await review();
  assert.deepEqual(absent.coverage.archive, first.coverage.archive);
  await fs.rename(replacement, file);
  await assert.rejects(review({ snapshot: absent.snapshot }), stale);
});

test('note-limited archive targets are rechecked before returning the first page', async t => {
  const f = await fixture(t);
  await f.write('guide.md', plain('Guide'));
  const first = await f.write('../archive/first.md', plain('First'));
  const last = await f.write('../archive/last.md', plain('Last'));
  const lstat = fs.lstat;
  t.mock.method(fs, 'lstat', async (file, ...args) => {
    if (file === last) await fs.rename(first, path.join(f.root, 'moved.md'));
    return lstat(file, ...args);
  });
  const scope = { archive: { folder: 'archive', targets: ['first.md', 'last.md'] } };
  await assert.rejects(f.review(scope, { notes: 1 }), stale);
});

test('review withholds a missing result if the archive target appears during the same scan', async t => {
  const f = await fixture(t);
  await f.write('guide.md', plain('Guide', '[See](../archive/first.md)'));
  const last = await f.write('../archive/last.md', plain('Last'));
  const open = fs.open;
  t.mock.method(fs, 'open', async (file, ...args) => {
    if (file === last) await f.write('../archive/first.md', plain('First'));
    return open(file, ...args);
  });
  await assert.rejects(f.review({ archive: { folder: 'archive', targets: ['first.md', 'last.md'] } }), stale);
});

test('review separates descriptive citations from local evidence without raising a false review warning', async t => {
  const f = await fixture(t);
  const sources = ['Book: C: A Reference Manual', 'work/note.md#evidence', 'diagram.svg'].map(ref => ({ type: 'document', ref }));
  await f.write('guide.md', generated('guide', plain('Guide', 'Consult the supporting evidence.'), undefined, { sources }));
  await f.write('work/note.md', plain('Record'));
  await f.write('diagram.svg', '<svg/>');
  await f.write('logs/2026.md', plain('History', 'Started the project.'));
  const result = await f.review({ logs: true });
  const guide = result.notes.find(item => item.target === 'guide.md');
  assert.equal(guide.relations.outgoing.external, 1);
  assert.equal(guide.relations.outgoing.sources, 2);
  assert.equal(guide.relations.outgoing.attachments, 1);
  assert.equal(result.relations.unresolvedReferences, 0);
  assert.equal(guide.suggestion.action, 'keep');
  assert.doesNotMatch(JSON.stringify(result), /A Reference Manual/);
});

test('one snapshot supports distinct summaries, in-place edits, protected content and recomputed dependencies', async t => {
  const f = await library(t), { snapshot } = await f.review({ logs: true });
  const trial = decisions => f.review({ logs: true, snapshot, decisions });
  const a = choice('work/a.md'), b = choice('work/b.md');
  const one = await trial([a, b]);
  assert.equal(one.snapshot, snapshot);
  assert.deepEqual(one.scenario.projected, { files: 4, sections: null, bytes: null });
  assert.equal(one.scenario.newSummaries, 1);
  assert.equal(one.relations.affectedTargets, 1);
  assert.equal(one.relations.affectedReferences, 3);
  assert.equal(one.relations.internalReferences, 1);
  const two = await trial([a, choice('work/b.md', 'second.md')]);
  assert.equal(two.scenario.projected.files, 5);
  const retained = await trial([{ target: a.target, action: 'keep' }, b]);
  assert.equal(retained.relations.affectedReferences, 1);
  assert.equal(retained.relations.internalReferences, 0);
  assert.equal(retained.scenario.projected.files, 5);
  const mixed = await trial([choice('mixed.md', 'guide.md', true), choice('work/b.md', 'guide.md')]);
  assert.equal(mixed.scenario.existingEdits, 1);
  assert.equal(mixed.scenario.newSummaries, 0);
  assert.equal(mixed.scenario.projected.files, 4);
  const omit = await trial([{ target: a.target, action: 'archive-candidate' }]);
  assert.equal(omit.scenario.projected.sections, 5);
  assert.equal(omit.scenario.projected.bytes, omit.scenario.original.bytes - omit.notes[2].bytes);
  assert.deepEqual((await trial([])).scenario.projected, one.scenario.original);
  await assert.rejects(trial([a, choice('summary.md')]), invalid);
  await assert.rejects(trial([choice('work/a.md', b.target), b]), invalid);
  await assert.rejects(trial([a, choice('work/b.md', 'SUMMARY.md')]), invalid);
  await assert.rejects(trial([choice('outside.md')]), invalid);
  await assert.rejects(trial([a, a]), invalid);
  await assert.rejects(f.review({ snapshot, decisions: [a] }), stale);
  await assert.rejects(f.review({ logs: true, decisions: [a] }), invalid);
});

test('folder, targets, exact ID, topic and update dates filter the authorized selection', async t => {
  const f = await library(t);
  const narrow = await f.review({ folder: 'work' });
  assert.equal(narrow.selection.files, 2);
  assert.equal(narrow.uncheckedDependencies, true);
  assert.equal(narrow.coverage.dependencies.state, 'out-of-scope');
  assert.equal(narrow.coverage.logs.state, 'out-of-scope');
  assert.equal(narrow.protectedLogs, null);
  assert.equal(narrow.notes[0].relations.incoming.occurrences, 0);
  assert.equal(narrow.scenario.original.files, 2);
  const target = { targets: ['work/a.md'], dependencies: true, logs: true };
  const inbound = await f.review(target);
  assert.equal(inbound.coverage.selection.total, 1);
  assert.equal(inbound.coverage.dependencies.total, 4);
  assert.equal(inbound.notes[0].relations.incoming.occurrences, 3);
  assert.equal(inbound.scenario.original.files, 5);
  assert.doesNotMatch(JSON.stringify(inbound), /mixed\.md|History|2026\.md|unavailable\.md|guide\.md/);
  assert.deepEqual((await f.review({ id: 'abc-120' })).notes.map(row => row.target), ['work/a.md']);
  assert.deepEqual((await f.review({ id: 'first' })).notes.map(row => row.target), ['work/a.md']);
  assert.deepEqual((await f.review({ topic: 'CONFIGURATION' })).notes.map(row => row.target), ['guide.md']);
  const dated = await f.review({ from: '2026-05-12', to: '2026-05-12' });
  assert.deepEqual(dated.notes.map(row => row.target), ['work/a.md']);
  assert.equal(dated.selection.undated, 2);
  assert.equal(dated.notes[0].updated, '2026-05-12T16:40:00Z');
  assert.equal((await f.review({ topic: 'no such topic' })).selection.files, 0);
});

test('paging is bounded and bound to settings, time filters, unselected incoming evidence and choices', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 48; i++) await f.write(`set/n${i}.md`, plain('x'.repeat(490), 'evidence for ' + i));
  await f.write('reference.md', plain('Guide', '[See](set/n0.md)'));
  await f.write('logs/year.md', plain('Log', '[See](../set/n1.md)'));
  const scope = { folder: 'set', dependencies: true, logs: true };
  const first = await f.review(scope);
  assert.ok(first.next && first.notes.length);
  const { snapshot, next: cursor } = first;
  const openings = [], list = fs.opendir;
  t.mock.method(fs, 'opendir', async (directory, ...rest) => {
    if (directory.startsWith(f.notes)) openings.push(directory);
    return list(directory, ...rest);
  });
  await assert.rejects(f.review({ cursor }), stale);
  await assert.rejects(f.review({ snapshot, decisions: [] }), stale);
  await assert.rejects(f.review({ ...scope, cursor, logs: false }), stale);
  assert.deepEqual(openings, [], 'a continuation cannot widen its read scope before refusing it');
  const received = [];
  for (let page = first; page; page = page.next ? await f.review({ ...scope, cursor: page.next }) : null) {
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 48 * 1024);
    assert.equal(page.snapshot, snapshot);
    assert.deepEqual(page.coverage, first.coverage);
    received.push(...page.notes.map(note => note.target));
  }
  assert.equal(received.length, 48);
  assert.deepEqual(received, [...new Set(received)].sort());
  const selection = { ...scope, snapshot, decisions: [choice('set/n0.md')] };
  const pilot = await f.review(selection);
  assert.equal(pilot.snapshot, snapshot);
  assert.notEqual(pilot.next, cursor);
  await assert.rejects(f.review({ ...selection, cursor }), stale);
  await assert.rejects(f.review({ ...scope, cursor, topic: 'evidence' }), stale);
  await assert.rejects(f.review({ ...scope, cursor, logs: false }), stale);
  await f.write('reference.md', plain('Guide', '[See](set/n1.md)'));
  await assert.rejects(f.review({ ...scope, cursor }), stale);
  await assert.rejects(f.review(selection), stale);
  const second = await f.review(scope);
  await f.write('logs/year.md', plain('Log', '[See](../set/n0.md)'));
  await assert.rejects(f.review({ ...scope, cursor: second.next }), stale);
  const third = await f.review(scope);
  const { value, hash } = await readSettings(f.store);
  await updateSettings(f.store, { ...value, projects: [{ ...value.projects[0], saving: 'auto' }] }, { expectedHash: hash });
  openings.length = 0;
  await assert.rejects(f.review({ ...scope, cursor: third.next }), stale);
  await assert.rejects(f.review({ ...scope, snapshot: third.snapshot, decisions: [] }), stale);
  assert.deepEqual(openings, [], 'a changed setting must be detected before scanning the destination');
});

test('skipped, unsupported and out-of-scope originals disclose no restricted names or metadata', async t => {
  const f = await fixture(t);
  await f.write('private-identifier.md', Buffer.from([0xff]));
  await f.write('readable.md', plain('Guide', '[See](private-identifier.md)'));
  await f.write('unknown.md', '<!-- cuefluent\nschema_version: 99\nid: private-marker\n-->\n' + plain('Future'));
  const result = await f.review();
  assert.equal(result.coverage.selection.state, 'partial');
  assert.equal(result.selection.metadata.unsupported, 1);
  assert.deepEqual(result.skipped, { unreadable: 1 });
  assert.equal(result.uncheckedDependencies, true);
  assert.equal(result.relations.logReferences, null);
  assert.doesNotMatch(JSON.stringify(result), /private-identifier|private-marker/);
  assert.ok(result.notes.every(note => note.suggestion.action === 'review'));
  await assert.rejects(f.review({ snapshot: result.snapshot, decisions: [choice('unknown.md')] }), invalid);
  const limited = await f.review({}, { notes: 1 });
  assert.equal(limited.coverage.selection.state !== 'complete', true);
  assert.equal(limited.coverage.selection.total, 3);
  const scope = { targets: ['readable.md'] }, { snapshot } = await f.review(scope);
  const trial = await f.review({ ...scope, snapshot, decisions: [choice('readable.md', 'elsewhere.md')] });
  assert.equal(trial.scenario.projected.files, null);
  assert.equal(trial.scenario.unknownDestinations, 1);
  assert.equal(trial.scenario.filesIfUnknownDestinationsAreNew, 1);
});

test('one file has no implicit sibling scope and the review contract accepts no mutation or non-data fields', async t => {
  const f = await fixture(t, true);
  await f.write('only.md', plain('Primary', '[Other](sibling.md)'));
  await f.write('sibling.md', plain('Private title'));
  const result = await f.review();
  assert.equal(result.scope.kind, 'file');
  assert.equal(result.relations.outgoing.unresolved, 1);
  assert.doesNotMatch(JSON.stringify(result), /sibling|Private title/);
  for (const request of [{ logs: true }, { dependencies: true }, { folder: 'docs' }, { topic: '' },
    { from: '2026-02-30' }, { from: '2026-05-02', to: '2026-04-01' }, { targets: ['logs/year.md'] },
    { targets: [] }, { targets: ['a.md', 'A.md'] }, { targets: ['.git/a.md'] }, { logs: 'false' },
    { targets: ['a.md'], folder: 'a' }, { decisions: [], snapshot: 'wrong' }, { save: true }, { cursor: 3 },
    { snapshot: result.snapshot, decisions: [choice('only.md')] },
    { snapshot: result.snapshot, decisions: [{ target: 'only.md', action: 'archive' }] }]) {
    await assert.rejects(f.review(request), invalid);
  }
  const trap = () => assert.fail('Accessor executed');
  await assert.rejects(reviewLibrary(null, { projectId: 'demo', get logs() { trap(); } }), invalid);
  await assert.rejects(f.review({ targets: Object.defineProperty([], '0', { enumerable: true, get: trap }) }), invalid);
  await assert.rejects(f.review({ snapshot: result.snapshot, decisions: [{ get target() { trap(); }, action: 'keep' }] }), invalid);
  await assert.rejects(f.review({ projectId: 'missing' }), { code: 'PROJECT_UNCONFIGURED' });
});

test('both MCP hosts expose the same read-only review without chat or processing capabilities', async t => {
  const f = await library(t);
  await f.write('../archive/team/history/Trial #1.md', plain('Archived'));
  await f.write('guides/team/guide.md', plain('Guide', '[See](' + reference + ')'));
  const expected = await f.review({ logs: true });
  for (const client of ['codex', 'claude']) {
    const tools = createDirectNoteTools({ store: f.store, client, skillVersion });
    const name = 'cuefluent_review_library', forbidden = () => assert.fail('Unrelated operation');
    assert.equal(tools.tools.find(tool => tool.name === name).annotations.readOnlyHint, true);
    const bridge = createControlBridge({ client, directNotes: tools, codexAdapter: { bindCommand: forbidden },
      executeInvocation: forbidden, readInvocation: forbidden });
    const protocol = bridge.protocol({ version: skillVersion });
    await protocol({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: {} } });
    await protocol({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const call = async (id, args) => (await protocol({ jsonrpc: '2.0', id, method: 'tools/call', params: { name,
      arguments: { projectId: 'demo', ...args } } })).result;
    const result = await call(2, { logs: true });
    assert.equal(result.isError, false);
    assert.deepEqual(result.structuredContent, expected);
    const refusal = await call(3, { process: true });
    assert.equal(refusal.isError, true); assert.equal(JSON.parse(refusal.content[0].text).error, 'LIBRARY_REVIEW_ARGUMENT');
    const checked = await call(4, { archive });
    assert.equal(checked.structuredContent.relations.outgoing.archived, 1);
    const absent = createDirectNoteTools({ store: null, client, skillVersion });
    assert.equal((await absent.call(name, { projectId: 'demo' })).state, 'unconfigured');
  }
});

test('exact section matches preserve disagreements and relative evidence, and suggest a single direction only for identical notes', async t => {
  const f = await fixture(t);
  const body = plain('Guide');
  await f.write('a.md', body);
  await f.write('b.md', body);
  await f.write('c.md', body.replace('## Evidence', 'Different owner approved on May 9.\n\n## Evidence'));
  await f.write('one/d.md', plain('Guide', '[Decision](result.md)'));
  await f.write('two/d.md', plain('Guide', '[Decision](result.md)'));
  const inventory = await f.review();
  assert.deepEqual(inventory.notes.map(item => item.suggestion.action), ['review', 'consolidate', 'review', 'review', 'review']);
  assert.equal(inventory.notes[1].suggestion.destination, 'a.md');
  const pilot = await f.review({ snapshot: inventory.snapshot, decisions: [choice('a.md')] });
  assert.equal(pilot.notes[1].suggestion.action, 'review');
  assert.equal(pilot.notes[2].relations.repeatedSections, 1);
});

test('a summary cannot be a folder, use a file as its parent or conflict with another summary', async t => {
  const f = await library(t);
  await f.write('folder.md/other.md', plain('Inside'));
  const { snapshot } = await f.review();
  for (const destination of ['.git/summary.md', 'guide.md/summary.md', 'logs/other.md', 'folder.md', 'WORK/new.md']) {
    await assert.rejects(f.review({ snapshot, decisions: [choice('work/a.md', destination)] }), invalid);
  }
  await assert.rejects(f.review({ snapshot, decisions: [choice('work/a.md'), choice('work/b.md', 'summary.md/nested.md')] }), invalid);
});

test('a large selected batch counts protected logs once and recalculates distinct destinations and incoming links', async t => {
  const f = await fixture(t);
  const names = Array.from({ length: 125 }, (_, i) => `topic-${i}.md`);
  for (const [index, name] of names.entries()) {
    const body = index === 0 ? '[See](topic-1.md)' : `Decision number ${index}.`;
    await f.write(name, plain('Record', body));
  }
  await f.write('logs/year.md', plain('History', '[Original](../topic-1.md)'));
  const { snapshot } = await f.review({ logs: true });
  const decisions = names.slice(0, 87).map((target, index) => index < 73
    ? choice(target, `guide-${index % 3}.md`) : { target, action: 'archive-candidate' });
  const model = () => f.review({ logs: true, snapshot, decisions });
  const first = await model();
  assert.ok(first.next);
  assert.equal(first.scenario.original.files, 126);
  assert.equal(first.scenario.retained.files, 39);
  assert.equal(first.scenario.projected.files, 42);
  assert.equal(first.scenario.proposedSummaryLinks, null);
  assert.equal(first.relations.internalReferences, 1);
  assert.equal(first.relations.affectedReferences, 1);
  decisions[0] = { target: names[0], action: 'keep' };
  const second = await model();
  assert.equal(second.scenario.projected.files, 43);
  assert.equal(second.relations.affectedTargets, 1);
  assert.equal(second.relations.affectedReferences, 2);
  for (const item of decisions) if (item.destination === 'guide-2.md') item.destination = names[124];
  const third = await model();
  assert.equal(third.scenario.projected.files, 42);
  assert.equal(third.scenario.newSummaries, 2);
  assert.equal(third.scenario.existingEdits, 1);
});
