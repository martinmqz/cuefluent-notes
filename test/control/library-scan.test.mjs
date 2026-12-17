import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { createProject } from '../../src/core/settings.mjs';
import { openNoteWorkspace } from '../../src/processing/workspace.mjs';
import { NOTE_PROFILE } from '../../src/notes/profile.mjs';
import { appendLogEntry, createAnnualLog, queryLogEntries } from '../../src/logs/index.mjs';
import { LIBRARY_SCAN_LIMITS, scanLibrary } from '../../src/control/library-scan.mjs';

const note = '# Subject\n\n## Result\n\nVerified.\n';
const names = result => result.files.map(file => file.name);
const skillVersion = '0.26.0';
async function fixture(t, single = false) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cue-library-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const notes = path.join(root, 'notes');
  await fs.mkdir(notes);
  const project = createProject({ id: 'demo', root, destination: single
    ? { kind: 'file', path: path.join(notes, 'only.md') } : { kind: 'directory', path: notes } });
  const write = async (name, data = note) => {
    const target = path.join(notes, name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, data);
    return target;
  };
  return { notes, root, write, project, scan: options => scanLibrary(project, { skillVersion, ...options }) };
}
function observe(t, notes) {
  const observed = { files: [], folders: [] };
  for (const [method, calls] of [['open', observed.files], ['opendir', observed.folders]]) {
    const original = fs[method];
    t.mock.method(fs, method, async (file, ...args) => {
      calls.push(path.relative(notes, file).split(path.sep).join('/'));
      return original(file, ...args);
    });
  }
  return observed;
}

test('a folder and a named set only read exact authorized names, even with shared parents or absent names', async t => {
  const f = await fixture(t);
  for (const name of ['client/topic/one.md', 'client/topic/two.Markdown', 'client/topic/three.md', 'client/private.md', 'private/a.md', 'logs/private.md']) await f.write(name);
  const selected = { folder: 'client/topic' };
  const baseline = await f.scan(selected);
  await f.write('client/private.md', 'Changed without permission to inspect.');
  await f.write('client/another-private.md');
  const opened = observe(t, f.notes);
  const report = await f.scan(selected);
  assert.deepEqual(report, baseline);
  assert.deepEqual(names(report), ['client/topic/one.md', 'client/topic/three.md', 'client/topic/two.Markdown']);
  assert.deepEqual(opened, { files: names(report), folders: ['', 'client', 'client/topic'] });
  assert.equal(report.coverage.dependencies.state, 'out-of-scope');
  assert.equal(report.coverage.logs.state, 'out-of-scope');
  assert.equal(report.coverage.selection.total, 3);
  assert.deepEqual(report.directoryNames, new Set(['client', 'client/topic']));
  assert.equal(report.blockedNames.size, 0);
  assert.doesNotMatch(JSON.stringify(report), /private/u);

  opened.files.length = opened.folders.length = 0;
  const targets = ['client/topic/one.md', 'client/topic/two.Markdown', 'client/topic/absent.md', 'missing/absent.md'];
  const named = await f.scan({ targets });
  assert.deepEqual(opened, { files: targets.slice(0, 2), folders: ['', 'client', 'client/topic'] });
  assert.deepEqual(named.coverage.selection, { state: 'partial', reasons: ['missing'], inspected: 2, total: 4 });
  assert.deepEqual(names(named), [...targets].sort());
  assert.doesNotMatch(JSON.stringify(named), /private|three\.md/u);
  assert.equal((await f.scan({ targets: ['CLIENT/topic/one.md'] })).files[0].status, 'missing');
  assert.deepEqual(opened.files, targets.slice(0, 2));
});

test('a file destination never lists its parent or opens siblings and grants no incoming or log scope', async t => {
  const f = await fixture(t, true);
  await f.write('sibling.md'); await f.write('logs/protected.md');
  assert.equal((await f.scan()).files[0].status, 'missing');
  await f.write('only.md');
  const opened = observe(t, f.notes);
  const result = await f.scan({ targets: ['only.md'] });
  assert.deepEqual(names(result), ['only.md']);
  assert.deepEqual(result.files[0].bytes, Buffer.from(note));
  assert.equal(result.coverage.dependencies.state, 'out-of-scope');
  assert.equal(result.coverage.logs.state, 'out-of-scope');
  await assert.rejects(f.scan({ targets: ['sibling.md'] }), { code: 'LIBRARY_REVIEW_ARGUMENT' });
  await assert.rejects(f.scan({ folder: 'sibling' }), { code: 'LIBRARY_REVIEW_ARGUMENT' });
  assert.deepEqual(opened, { files: ['only.md'], folders: [] });
});

test('opt-in logs preserve repeated generated links and manual records, separately from other referring notes', async t => {
  const f = await fixture(t);
  const options = { year: 2026, seriesId: 'demo', timezone: 'UTC' }, target = 'tasks/Unit checks.md';
  let annual = createAnnualLog({ ...options, noteId: 'annual', createdAt: '2026-01-01T00:00:00Z', skillVersion });
  for (const action of ['created', 'updated']) {
    annual = appendLogEntry(annual, { eventId: randomUUID(), projectId: 'demo', savedAt: '2026-02-01T00:00:00Z',
      action, target, summary: 'Recorded checks.' }, options).bytes;
  }
  await f.write(target);
  const logPath = await f.write('logs/2026.md', annual);
  await f.write('logs/manual.markdown', '# Diary\n\n## Checks\n\n[Checks](../tasks/Unit%20checks.md)\n');
  await f.write('index.md', '[Details](tasks/Unit%20checks.md)\n');
  await f.write('.git/notes.md');
  const workspace = await openNoteWorkspace({ project: f.project, runId: randomUUID(), skillVersion });
  assert.ok((await workspace.entries({})).entries.every(entry => path.basename(entry.target) !== 'logs'));
  await assert.rejects(workspace.peek({ target: 'logs/2026.md', maxBytes: 10000 }), { code: 'NOTE_TARGET_RESERVED' });

  const opened = observe(t, f.notes);
  const result = await f.scan({ folder: 'tasks', logs: true });
  assert.deepEqual(opened.files, [target, 'logs/2026.md', 'logs/manual.markdown']);
  assert.deepEqual(result.coverage.logs, { state: 'complete', reasons: [], total: 2, inspected: 2 });
  assert.equal(result.coverage.dependencies.state, 'out-of-scope');
  const logs = result.files.filter(file => file.kind === 'log');
  assert.ok(logs.every(file => !file.selected));
  assert.deepEqual(queryLogEntries(logs[0].bytes, options).entries.map(item => item.target), [target, target]);
  const refs = await f.scan({ folder: 'tasks', dependencies: true });
  assert.deepEqual(names(refs), ['index.md', target]);
  assert.deepEqual(refs.files.map(entry => entry.selected), [false, true]);
  assert.equal(refs.coverage.dependencies.inspected, 2);
  assert.equal(refs.coverage.logs.total, null);
  assert.deepEqual(await fs.readFile(logPath), annual);
});

test('oversize, blocked and torn files cannot spend the note or byte allowance twice', async t => {
  const f = await fixture(t);
  const huge = await f.write('a.md');
  await fs.truncate(huge, NOTE_PROFILE.fileBytes + 1);
  const denied = await f.write('b.md'), grow = await f.write('c.md');
  await f.write('d.md');
  const open = fs.open, opened = [];
  t.mock.method(fs, 'open', async (file, ...rest) => {
    opened.push(path.basename(file));
    if (file === denied) throw Object.assign(new Error('denied'), { code: 'EPERM' });
    if (file === grow) await fs.appendFile(file, 'more\n');
    return open(file, ...rest);
  });
  const bounded = await f.scan({ limits: { notes: 2 } });
  assert.deepEqual(bounded.files.map(item => item.status), ['oversize', 'unreadable']);
  assert.ok(bounded.coverage.selection.reasons.includes('note-limit'));
  assert.deepEqual(opened, ['b.md']);
  opened.length = 0;
  const bytes = await f.scan({ limits: { bytes: 2 * Buffer.byteLength(note) } });
  assert.deepEqual(bytes.files.map(item => item.status), ['oversize', 'unreadable', 'changed', 'skipped']);
  assert.ok(bytes.files.every(item => !item.bytes));
  assert.ok(bytes.coverage.selection.reasons.includes('byte-limit'));
  assert.deepEqual(opened, ['b.md', 'c.md']);
  opened.length = 0;
  const selected = await f.scan({ targets: ['d.md'], dependencies: true, limits: { notes: 1 } });
  assert.deepEqual(opened, ['d.md']);
  assert.equal(selected.coverage.selection.state, 'complete');
  assert.equal(selected.coverage.dependencies.state, 'partial');
});

test('no link or alias grants access and unreadable subdirectories leave the denominator unknown', async t => {
  const f = await fixture(t);
  const outside = path.join(f.root, 'other');
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, 'secret.md'), 'Never open');
  await fs.link(path.join(outside, 'secret.md'), path.join(f.notes, 'linked.md'));
  await fs.symlink(outside, path.join(f.notes, 'junction'), 'junction');
  await f.write('ordinary.md');
  const missing = path.dirname(await f.write('inaccessible/inside.md'));
  const opendir = fs.opendir, open = fs.open, opened = [];
  t.mock.method(fs, 'opendir', async (file, ...args) => {
    if (file === missing) throw Object.assign(new Error('locked'), { code: 'EACCES' });
    assert.notEqual(path.basename(file), 'junction'); return opendir(file, ...args);
  });
  t.mock.method(fs, 'open', async (file, ...args) => { opened.push(file); return open(file, ...args); });
  const result = await f.scan();
  assert.deepEqual(result.coverage.selection, { state: 'partial', reasons: ['skipped-directory', 'skipped-link', 'unreadable'], total: null, inspected: 1 });
  assert.equal(result.files[0].status, 'unreadable');
  assert.deepEqual(result.blockedNames, new Set(['linked.md', 'junction', 'inaccessible']));
  assert.doesNotMatch(JSON.stringify(result), /secret|inside/u);
  assert.equal((await f.scan({ folder: 'junction' })).coverage.selection.state, 'unavailable');
  assert.deepEqual(opened, [path.join(f.notes, 'ordinary.md')]);
});

test('directory collisions are known only under authorized prefixes, including Markdown-named folders', async t => {
  const f = await fixture(t);
  await f.write('work/guide.md');
  await f.write('work/summary.md/item.md');
  await f.write('other/new.md/item.md');
  const narrow = await f.scan({ folder: 'work' });
  assert.deepEqual(narrow.directoryNames, new Set(['work', 'work/summary.md']));
  const wider = await f.scan({ folder: 'work', dependencies: true });
  assert.deepEqual(wider.directoryNames, new Set(['work', 'work/summary.md', 'other', 'other/new.md']));
  assert.deepEqual((await f.scan({ targets: ['work/guide.md'] })).directoryNames, new Set(['work']));
});

test('directory, depth, entry and attachment bounds never expose unrelated files or open attachments', async t => {
  const f = await fixture(t);
  for (const name of ['a/img.png', 'a/b/file.dat', 'a/b/c/note.md', '.git/a.md', '.trash/trash.md', 'a/.hg/a.md', 'unrelated.md']) await f.write(name);
  const opened = observe(t, f.notes);
  const result = await f.scan({ folder: 'a', limits: { attachments: 1 } });
  assert.deepEqual(names(result), ['a/b/c/note.md', 'a/img.png']);
  assert.equal(result.files[1].status, 'present');
  assert.equal(result.files[1].bytes, null);
  assert.deepEqual(result.coverage.selection.reasons, ['attachment-limit']);
  for (const limits of [{ depth: 1 }, { directories: 1 }, { entries: 1 }]) {
    const partial = await f.scan({ folder: 'a', limits });
    assert.equal(partial.coverage.selection.total, null);
    assert.equal(partial.coverage.selection.state, 'unavailable');
    assert.doesNotMatch(JSON.stringify(partial), /unrelated|trash|\.hg|\.git/u);
  }
  assert.deepEqual(opened.files, ['a/b/c/note.md']);
  assert.ok(opened.folders.every(name => !/\.git|\.trash|\.hg/u.test(name)));
});

test('snapshot identity covers selected bytes, replacement identity, scope and permitted attachment evidence', async t => {
  const f = await fixture(t);
  const name = 'guide.md', target = await f.write(name);
  await f.write('diagram.png', 'binary');
  const original = await f.scan();
  assert.match(original.fingerprint, /^[a-f0-9]{64}$/);
  assert.equal((await f.scan()).fingerprint, original.fingerprint);
  assert.notEqual((await f.scan({ targets: [name] })).fingerprint, original.fingerprint);
  await f.write(name, note.replace('Verified', 'Reverted'));
  const current = await f.scan();
  assert.notEqual(current.fingerprint, original.fingerprint);
  await fs.rename(target, path.join(f.root, 'prior'));
  await f.write(name, note.replace('Verified', 'Reverted'));
  const replaced = await f.scan();
  assert.notEqual(replaced.fingerprint, current.fingerprint);
  await f.write('diagram.png', 'binary content changed');
  assert.notEqual((await f.scan()).fingerprint, replaced.fingerprint);
});

test('a previously read file replaced during a later read cannot contribute stale evidence', async t => {
  const f = await fixture(t), first = await f.write('a.md'), next = await f.write('b.md');
  const open = fs.open;
  t.mock.method(fs, 'open', async (file, ...args) => {
    if (file === next) {
      await fs.rename(first, path.join(f.root, 'prior'));
      await fs.writeFile(first, note);
    }
    return open(file, ...args);
  });
  const result = await f.scan();
  assert.equal(result.files[0].status, 'changed');
  assert.equal(result.files[0].bytes, null);
  assert.equal(result.files[0].hash, null);
  assert.deepEqual(result.coverage.selection, { state: 'partial', reasons: ['changed'], inspected: 1, total: 2 });
});

test('invalid selectors and expanded budgets are refused before the destination is examined', async t => {
  const f = await fixture(t), opened = observe(t, f.notes);
  for (const options of [{ folder: '../other' }, { targets: ['/outside.md'] }, { folder: 'logs' }, { targets: ['LOGS/year.md'] },
    { folder: 'nested/.git' }, { targets: ['image.jpg'] }, { targets: [] }, { folder: 'one', targets: ['two.md'] }, { logs: 'true' }]) {
    await assert.rejects(f.scan(options), error => ['LIBRARY_REVIEW_ARGUMENT', 'NOTE_TARGET_RESERVED', 'PATH_INVALID'].includes(error.code));
  }
  for (const limits of [{ notes: 0 }, { entries: LIBRARY_SCAN_LIMITS.entries + 1 }, { unknown: 1 }]) {
    await assert.rejects(f.scan({ limits }), { code: 'DOCTOR_LIMIT_INVALID' });
  }
  assert.deepEqual(opened, { files: [], folders: [] });
});
