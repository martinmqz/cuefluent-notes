import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createProject } from '../../src/core/settings.mjs';
import { initializeStore } from '../../src/storage/store.mjs';
import { createGeneratedNote } from '../../src/notes/index.mjs';
import { appendLogEntry, createAnnualLog } from '../../src/logs/index.mjs';
import { logYear } from '../../src/logs/storage.mjs';
import { createDirectNoteTools } from '../../src/control/direct-notes.mjs';
import { readProjectStatus } from '../../src/control/status.mjs';

const skillVersion = '0.31.0';
export const archiveFolder = 'evidence/team', target = 'meetings/Design #1.md';
export const before = '../meetings/Design%20%231.md', after = '../../evidence/team/./meetings/Design%20%231.md';

export async function logLinksFixture(t, saving = 'auto') {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cue-log-links-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'project'), notes = path.join(root, 'notes');
  const timezone = 'UTC', year = logYear(new Date().toISOString(), timezone), createdAt = year + '-01-01T00:00:00Z';
  const active = path.join(notes, target), archived = path.join(root, archiveFolder, target), log = path.join(notes, 'logs', year + '.md');
  await fs.mkdir(cwd);
  for (const file of [active, archived, log]) await fs.mkdir(path.dirname(file), { recursive: true });
  const project = createProject({ id: 'demo', root: cwd, destination: { kind: 'directory', path: notes }, saving, activityLog: { enabled: true, timezone } });
  const store = await initializeStore(path.join(root, 'private'), { schemaVersion: 1, projects: [project] });
  const note = createGeneratedNote('# Design\n\n## Decision\n\nPrivate body.\n', { id: randomUUID(), now: createdAt, skillVersion });
  await fs.writeFile(active, note); await fs.writeFile(archived, note);
  await fs.writeFile(path.join(notes, 'guide.md'), '# Guide\n\n## Setup\n\nUnrelated note.\n');
  const options = { year, seriesId: 'synthetic-series', timezone };
  let original = createAnnualLog({ ...options, noteId: randomUUID(), createdAt, skillVersion });
  for (const name of [target, 'guide.md', target]) {
    original = appendLogEntry(original, { eventId: randomUUID(), projectId: 'demo', savedAt: createdAt, action: 'updated',
      target: name, heading: 'Private heading', summary: 'Private summary' }, options).bytes;
  }
  await fs.writeFile(log, original);
  const lines = original.toString().split(/\r?\n/).flatMap((line, index) => line.includes(before) ? [index + 1] : []);
  assert.equal(lines.length, 2);
  const expected = Buffer.from(original.toString().replaceAll(before, after));
  const tools = createDirectNoteTools({ store, client: 'codex', skillVersion });
  const call = (name, input) => tools.call(name, { projectId: 'demo', ...input });
  const input = { year, target, archiveFolder, direction: 'archive' };
  return { root, notes, store, project, tools, input, active, archived, log, note, original, expected, lines, year, call,
    read: () => fs.readFile(log), status: () => readProjectStatus(store, 'demo'),
    preview: extra => call('cuefluent_preview_log_links', { ...input, ...extra }),
    apply: (proposal, extra) => call('cuefluent_relocate_log_links', { ...input, proposal, requestId: randomUUID(), ...extra }),
    create: () => call('cuefluent_create_note', { requestId: randomUUID(), target: 'later.md', content: '# Later\n\n## Topic\n\nSome text.\n', summary: 'Ordinary append' }) };
}
