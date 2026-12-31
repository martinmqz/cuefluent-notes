import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fail } from '../core/errors.mjs';
import { isMarkdownPath } from '../core/note-path.mjs';
import { validateSettings } from '../core/settings.mjs';
import { NOTE_PROFILE } from '../notes/profile.mjs';
import { excludedInspectionFolder, targetKey, WORKSPACE_LIMITS } from '../processing/workspace.mjs';
import { readSnapshot } from '../storage/files.mjs';
import { assertChain, assertDirectory, assertRegularFile, assertRelativeName, fileIdentity, inspectAncestors, lstatOrNull, pinDirectory, relativePath, sameIdentity } from '../storage/paths.mjs';
import { DOCTOR_LIMITS } from './doctor.mjs';

export const LIBRARY_SCAN_LIMITS = Object.freeze({
  notes: DOCTOR_LIMITS.notes, bytes: DOCTOR_LIMITS.bytes, directories: DOCTOR_LIMITS.directories,
  depth: DOCTOR_LIMITS.depth, entries: WORKSPACE_LIMITS.listEntries, attachments: 1024,
});
const compare = (a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
const invalid = () => fail('LIBRARY_REVIEW_ARGUMENT', 'Select ordinary Markdown files or one folder in the configured destination.');
const stamp = stat => JSON.stringify([fileIdentity(stat), stat.size, String(stat.mtimeNs), String(stat.ctimeNs)]);
const blocked = new Set(['EACCES', 'EPERM', 'EBUSY', 'ELOOP', 'ENAMETOOLONG', 'PATH_UNSAFE', 'PATH_INVALID']);
const changed = new Set(['ENOENT', 'ENOTDIR', 'PATH_MISSING', 'PATH_CHANGED', 'FILE_MISSING', 'FILE_CHANGED', 'READ_LIMIT_EXCEEDED']);

function scope() {
  return { folders: [], candidates: [], attachments: [], reasons: new Set(), unknown: false, total: 0, inspected: 0 };
}
function gap(group, reason, unknown = false) {
  group.reasons.add(reason);
  group.unknown ||= unknown;
}
function report(...groups) {
  const reasons = [...new Set(groups.flatMap(group => [...group.reasons]))].sort();
  const inspected = groups.reduce((sum, group) => sum + group.inspected, 0);
  const total = !groups.length || groups.some(group => group.unknown) ? null : groups.reduce((sum, group) => sum + group.total, 0);
  const state = !groups.length ? 'out-of-scope' : !reasons.length ? 'complete' : inspected ? 'partial' : 'unavailable';
  return { state, reasons, inspected, total };
}

// Only exact selected spellings (and the folders needed to reach them) can
// become candidates. A selector never grants access to reserved directories.
function focus(folder, targets, file) {
  if ((folder !== undefined && (targets !== undefined || file)) ||
      (targets !== undefined && (!Array.isArray(targets) || !targets.length || targets.length > LIBRARY_SCAN_LIMITS.notes))) invalid();
  const names = new Set(targets ?? (folder === undefined ? [] : [folder])), parents = new Set();
  for (const name of names) {
    const parts = assertRelativeName(name).split('/');
    if (file && file !== name) invalid();
    if (parts[0].toLowerCase() === 'logs') fail('NOTE_TARGET_RESERVED', 'Review protected logs only with the separate logs option.');
    if (parts.some(excludedInspectionFolder) || (targets && !isMarkdownPath(name))) invalid();
    if (parts.length > LIBRARY_SCAN_LIMITS.depth + (targets ? 1 : 0)) invalid();
    while (parts.length > 1) { parts.pop(); parents.add(parts.join('/')); }
  }
  return { names, parents };
}

/** The draft workspace deliberately cannot enumerate logs or attachments.
 * Use its same pinned filesystem readers directly, disclosing only scoped
 * candidates to the trusted analysis. File destinations do no enumeration.
 * All three passes share one budget, with selected notes taking precedence. */
export async function scanLibrary(input, { folder, targets, dependencies = false, logs = false, limits: lower = {}, revalidate = false } = {}) {
  const project = validateSettings({ schemaVersion: 1, projects: [input] }).projects[0];
  const file = project.destination.kind === 'file' ? path.basename(project.destination.path) : null;
  const root = file ? path.dirname(project.destination.path) : project.destination.path;
  if (typeof dependencies !== 'boolean' || typeof logs !== 'boolean') invalid();
  const limits = { ...LIBRARY_SCAN_LIMITS };
  for (const [key, value] of Object.entries(lower)) {
    if (!Object.hasOwn(limits, key) || !Number.isSafeInteger(value) || value < 1 || value > limits[key]) {
      fail('DOCTOR_LIMIT_INVALID', 'A scan bound can only be lowered within its supported range.');
    }
    limits[key] = value;
  }
  const { names, parents } = focus(folder, targets, file);
  const selection = scope(), other = scope(), protectedLogs = scope(), files = [];
  const groups = [selection, other, protectedLogs];
  const includeOthers = !file && (!names.size || dependencies);
  const includeLogs = !file && logs;
  const digest = createHash('sha256');
  const bind = value => digest.update(JSON.stringify(value)).update('\n');
  bind([project.id, project.destination, [...names].sort(), folder, includeOthers, includeLogs, limits]);
  const pin = await pinDirectory(root);
  bind(pin.chain);
  let folders = 0, attempts = 0, attachments = 0, remaining = limits.bytes;
  const found = new Set(), listed = [];
  // Private collision evidence only. A missing name in a capped or scoped
  // inventory is not proof that a proposed destination is available.
  const directoryNames = new Set(), blockedNames = new Set();
  function block(name) {
    if (blockedNames.size < limits.notes + limits.attachments + limits.directories) blockedNames.add(name);
  }
  function route(name) {
    if (name.split('/')[0].toLowerCase() === 'logs') return includeLogs ? protectedLogs : null;
    if (!names.size || names.has(name) || parents.has(name) || (folder && name.startsWith(folder + '/'))) return selection;
    return includeOthers ? other : null;
  }

  // Limit queued work as well as actual reads. Count every Markdown candidate
  // in a complete listing even if the shared read budget cannot cover it.
  function candidate(group, name, parent, status) {
    group.total++;
    if (group.candidates.length >= limits.notes) { block(name); gap(group, 'note-limit'); return; }
    group.candidates.push({ name, parent, status });
  }
  async function list({ name: directory, depth }) {
    const location = directory ? relativePath(pin, directory) : root;
    const chain = await inspectAncestors(location);
    await assertDirectory(pin);
    if (revalidate) {
      const stat = await lstatOrNull(location);
      if (!stat || !sameIdentity(stat, chain.at(-1))) fail('LIBRARY_REVIEW_CHANGED', 'Restart with the current inventory.');
      listed.push({ parent: chain, location, version: stamp(stat) });
    }
    const entries = [], keys = new Set(), aliases = new Set();
    let count = 0;
    for await (const item of await fs.opendir(location)) {
      if (++count > limits.entries) fail('WORKSPACE_LIST_LIMIT', 'The directory exceeds the inspection bound.');
      if (excludedInspectionFolder(item.name)) continue;
      const name = directory ? directory + '/' + item.name : item.name;
      const owner = route(name);
      if (!owner) continue;
      const key = targetKey(name);
      if (keys.has(key)) aliases.add(key);
      keys.add(key);
      entries.push({ name, owner, item, key });
    }
    await assertChain(chain);
    bind([directory, chain.at(-1)]);
    for (const { name, owner, item, key } of entries.sort(compare)) {
      if (names.has(name)) found.add(name);
      const isFolder = item.isDirectory();
      bind([name, isFolder, item.isSymbolicLink()]);
      if (aliases.has(key) || item.name.includes('\ufffd')) {
        block(name); gap(owner, 'ambiguous-name', true); continue;
      }
      try { assertRelativeName(name); }
      catch (error) {
        if (error?.code !== 'PATH_INVALID') throw error;
        gap(owner, 'invalid-name', true); continue;
      }
      if (!isFolder && (name === folder || parents.has(name) || key === 'logs')) { block(name); gap(owner, 'skipped-directory', true); continue; }
      if (isFolder) {
        if (directoryNames.size < limits.directories) directoryNames.add(name);
        else block(name);
        if (targets && names.has(name)) { candidate(owner, name, chain, 'unreadable'); gap(owner, 'skipped-directory', true); continue; }
        if (depth >= limits.depth) gap(owner, 'depth-limit', true);
        else if (owner.folders.length >= limits.directories) gap(owner, 'directory-limit', true);
        else owner.folders.push({ name, depth: depth + 1 });
      } else if (isMarkdownPath(name)) {
        candidate(owner, name, chain, item.isFile() ? null : 'unreadable');
      } else if (item.isSymbolicLink()) { block(name); gap(owner, 'skipped-link', true); }
      else if (item.isFile() && owner !== protectedLogs) {
        if (owner.attachments.length >= limits.attachments) { block(name); gap(owner, 'attachment-limit'); }
        else owner.attachments.push({ name, parent: chain });
      } else block(name);
    }
  }

  if (file) candidate(selection, file, pin.chain);
  else selection.folders.push({ name: '', depth: 0 });
  for (const group of groups) {
    for (const entry of group.folders) {
      if (folders++ >= limits.directories) { gap(group, 'directory-limit', true); break; }
      try { await list(entry); }
      catch (error) {
        await assertDirectory(pin);
        if (entry.name) block(entry.name);
        if (error?.code === 'WORKSPACE_LIST_LIMIT') gap(group, 'directory-entry-limit', true);
        else if (blocked.has(error?.code) || changed.has(error?.code)) gap(group, 'skipped-directory', true);
        else throw error;
        if (!entry.name && includeLogs) gap(protectedLogs, 'skipped-directory', true);
      }
    }
  }
  if (!file) {
    if (folder && !found.has(folder) && !selection.unknown) gap(selection, 'missing-folder', true);
    for (const name of targets ?? []) if (!found.has(name)) candidate(selection, name, null, selection.unknown ? 'skipped' : 'missing');
    if (includeLogs && !protectedLogs.total && !protectedLogs.unknown && project.activityLog.enabled) gap(protectedLogs, 'missing-log', true);
  }

  const observed = [];
  async function inspect(group, { name, parent, status }, kind) {
    const entry = { name, kind, selected: group === selection && kind === 'note', status, bytes: null, hash: null };
    if (status) return entry;
    try {
      await assertChain(parent);
      const location = relativePath(pin, name), before = await lstatOrNull(location);
      if (!before) return { ...entry, status: file ? 'missing' : 'changed' };
      assertRegularFile(location, before);
      const version = stamp(before);
      bind([name, version]);
      if (kind === 'attachment') entry.status = 'present';
      else {
        if (before.size > NOTE_PROFILE.fileBytes) return { ...entry, status: 'oversize' };
        if (before.size > remaining) { gap(group, 'byte-limit'); return { ...entry, status: 'skipped' }; }
        // Reserve before opening. A failed or torn read must not free up the
        // budget again for an unbounded run of replacements.
        remaining -= before.size;
        const snapshot = await readSnapshot(pin, name, { maxBytes: before.size });
        if (!sameIdentity(before, snapshot.identity)) return { ...entry, status: 'changed' };
        entry.status = 'read'; entry.bytes = snapshot.bytes; entry.hash = snapshot.hash;
        group.inspected++;
      }
      observed.push({ group, entry, parent, location, version });
      return entry;
    } catch (error) {
      if (changed.has(error?.code)) return { ...entry, status: 'changed' };
      if (blocked.has(error?.code)) return { ...entry, status: 'unreadable' };
      throw error;
    }
  }
  for (const group of groups) {
    for (const item of group.candidates.sort(compare)) {
      if (attempts++ >= limits.notes) { block(item.name); gap(group, 'note-limit'); continue; }
      const entry = await inspect(group, item, group === protectedLogs ? 'log' : 'note');
      if (entry.status !== 'read') gap(group, entry.status);
      files.push(entry);
    }
    for (const item of group.attachments) {
      if (attachments++ >= limits.attachments) { block(item.name); gap(group, 'attachment-limit'); continue; }
      const entry = await inspect(group, item, 'attachment');
      if (entry.status !== 'present') gap(group, 'unreadable-attachment');
      files.push(entry);
    }
  }
  // A file can change while later files are read. Withhold stale evidence
  // rather than attributing two versions to the same inventory.
  for (const { group, entry, parent, location, version } of observed) {
    try {
      await assertChain(parent);
      const current = await lstatOrNull(location);
      if (current && stamp(current) === version) continue;
    } catch (error) {
      if (!changed.has(error?.code) && !blocked.has(error?.code)) throw error;
    }
    if (entry.status === 'read') group.inspected--;
    entry.status = 'changed'; entry.bytes = null; entry.hash = null;
    gap(group, 'changed');
  }
  await assertDirectory(pin);
  const coverage = { selection: report(selection), dependencies: includeOthers ? report(selection, other) : report(),
    logs: includeLogs ? report(protectedLogs) : report() };
  files.sort(compare);
  for (const entry of files) if (entry.status !== 'read' && entry.status !== 'present') block(entry.name);
  bind([coverage, [...directoryNames], [...blockedNames], files.map(({ name, hash, status }) => [name, hash, status])]);
  // A comparison can spend significant time validating a candidate after
  // the scan. Recheck file versions and directory membership without reading
  // any note twice or granting access to additional names.
  async function verifyInventory() {
    try {
      for (const { parent, location, version } of [...observed, ...listed]) {
        await assertChain(parent);
        const current = await lstatOrNull(location);
        if (!current || stamp(current) !== version) return false;
      }
      return true;
    } catch (error) {
      if (changed.has(error?.code) || blocked.has(error?.code)) return false;
      throw error;
    }
  }
  return { files, coverage, directoryNames, blockedNames, fingerprint: digest.digest('hex'),
    remaining: { notes: Math.max(0, limits.notes - attempts), bytes: remaining },
    ...(revalidate ? { verifyInventory } : {}) };
}
