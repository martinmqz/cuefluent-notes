import fs from 'node:fs/promises';
import path from 'node:path';
import { fail } from '../core/errors.mjs';
import { analyzeLibraryNote } from '../notes/library-analysis.mjs';
import { NOTE_PROFILE } from '../notes/profile.mjs';
import { validateNote } from '../notes/validate.mjs';
import { targetKey } from './workspace.mjs';
import { hashBytes, readSnapshot } from '../storage/files.mjs';
import { assertChain, assertRegularFile, fileIdentity, inspectAncestors, isWithin,
  lstatOrNull, pinDirectory, relativePath, sameIdentity } from '../storage/paths.mjs';

const changed = () => fail('LIBRARY_REVIEW_CHANGED', 'Restart the review with the current archive evidence.');
const denied = new Set(['EACCES', 'EPERM', 'EBUSY', 'ELOOP', 'ENAMETOOLONG', 'ENOTDIR', 'PATH_UNSAFE', 'PATH_INVALID']);
const drift = new Set(['ENOENT', 'PATH_MISSING', 'PATH_CHANGED', 'FILE_MISSING', 'FILE_CHANGED', 'READ_LIMIT_EXCEEDED']);

// A configured root can itself be an alternate spelling (for example,
// a Windows short name). Canonicalize existing directory prefixes only.
// Never list another destination or open a configured file to check this.
async function overlaps(folders, { kind, path: reserved }) {
  function intersects(other) {
    const key = targetKey(other);
    return folders.some(folder => isWithin(folder, key) || isWithin(key, folder));
  }
  if (intersects(reserved)) return true;
  const directory = kind === 'file' ? path.dirname(reserved) : reserved;
  const chain = await inspectAncestors(directory, { allowMissing: true });
  // An absent drive has no existing prefix to canonicalize. Both spellings
  // of the archive have already passed the lexical comparison above.
  if (!chain.length) return false;
  const prefix = chain.at(-1).path;
  const canonical = await fs.realpath(prefix);
  await assertChain(chain);
  return intersects(path.join(canonical, path.relative(prefix, reserved)));
}

// Only the explicit request supplies filesystem names. Never enumerate an
// archive, resolve a path from note text or follow a link in the archive.
export async function observe(pin, name) {
  const location = relativePath(pin, name), parent = path.dirname(location);
  try {
    const chain = await inspectAncestors(parent, { allowMissing: true });
    if (chain.length < pin.chain.length) changed();
    const stat = chain.at(-1).path === parent ? await lstatOrNull(location) : null;
    if (stat) assertRegularFile(location, stat);
    // The configured parent can have a different on-disk spelling. Require
    // the exact requested spelling below it, even for an absent leaf.
    const existing = stat ? location : chain.at(-1).path;
    const expected = path.join(pin.canonicalRoot, path.relative(pin.root, existing));
    if (await fs.realpath(existing) !== expected) return { reason: 'unavailable' };
    await assertChain(chain);
    const version = stat && [fileIdentity(stat), stat.size, String(stat.mtimeNs), String(stat.ctimeNs)];
    return { stat, version: hashBytes(JSON.stringify([chain, version])), reason: stat ? null : 'missing' };
  } catch (error) {
    if (drift.has(error.code)) changed();
    if (denied.has(error.code)) return { reason: 'unavailable' };
    throw error;
  }
}

/** Library review needs navigation keys and must not claim coverage for
 * notes whose headers or anchors it cannot interpret. */
export function inspectArchive(project, scope, store, settings, budget) {
  return readArchive(project, scope, store, settings, budget, snapshot => {
    const { log, gaps, sections } = analyzeLibraryNote(snapshot.bytes);
    // Limits on outgoing references and ID hints do not affect anchors.
    if (log || gaps.some(gap => gap !== 'reference-limit' && gap !== 'id-limit') || !sections.length) return null;
    return { sections: sections.map(({ anchors }) => ({ anchors })) };
  });
}

/** Link maintenance needs only a verified, profile-valid note snapshot.
 * Its header can use a newer schema because neither copy is edited. */
export async function inspectArchiveCopy(project, folder, target, store, settings) {
  const scope = { folder, targets: [target] };
  const budget = { notes: 1, bytes: NOTE_PROFILE.fileBytes };
  const { targets, fingerprint, verify } = await readArchive(project, scope, store, settings, budget, snapshot => {
    const { valid, metadata } = validateNote(snapshot.bytes);
    return valid && metadata.value?.type !== 'log' ? { hash: snapshot.hash } : null;
  });
  return { hash: targets.get(folder + '/' + target).analysis?.hash, fingerprint, verify };
}

/** Share the exact path, read budget, identity and overlap checks across
 * both operations. Only a verified snapshot reaches the caller's analysis. */
async function readArchive(project, scope, store, settings, budget, analyze) {
  const parent = await pinDirectory(path.dirname(project.destination.path));
  const pin = { ...parent, canonicalRoot: await fs.realpath(parent.root) };
  await assertChain(pin.chain);
  const folders = [targetKey(relativePath(pin, scope.folder)), targetKey(path.join(pin.canonicalRoot, scope.folder))];
  async function boundary() {
    if (await overlaps(folders, { kind: 'directory', path: store.root }) ||
        await overlaps(folders, project.destination)) return 'overlap';
    let reason = null;
    for (const other of settings.projects) {
      if (other.id === project.id) continue;
      try {
        if (await overlaps(folders, other.destination)) return 'overlap';
      } catch (error) {
        // An inaccessible project cannot authorize a read through an alias.
        // Keep checking the remaining destinations for definite overlaps.
        if (error.code !== 'FILESYSTEM_IDENTITY_UNVERIFIED' && !denied.has(error.code) &&
            !drift.has(error.code) && !error.syscall) throw error;
        reason = 'other-destination-unverified';
      }
    }
    return reason;
  }
  const blocked = await boundary();
  if (blocked === 'overlap') fail('LIBRARY_REVIEW_ARGUMENT', 'Choose a separate archive outside note destinations and private storage.');

  const targets = new Map(), versions = new Map(), reasons = new Set(), unavailable = [];
  let bytes = budget.bytes;
  async function inspect(name, index) {
    if (blocked) return { reason: blocked };
    // Even when no content reads remain, bind the approved path's identity
    // or absence to this page and its continuations.
    const { stat, version, reason } = await observe(pin, name);
    versions.set(name, version);
    if (index >= budget.notes) return { reason: 'note-limit' };
    if (reason) return { reason };
    if (stat.size > NOTE_PROFILE.fileBytes) return { reason: 'oversize' };
    if (stat.size > bytes) return { reason: 'byte-limit' };
    bytes -= stat.size;
    let snapshot;
    try {
      snapshot = await readSnapshot(pin, name, { maxBytes: stat.size });
    } catch (error) {
      if (drift.has(error.code)) changed();
      if (denied.has(error.code)) return { reason: 'unavailable' };
      throw error;
    }
    if (!sameIdentity(stat, snapshot.identity)) changed();
    const analysis = analyze(snapshot);
    return analysis ? { hash: snapshot.hash, analysis } : { hash: snapshot.hash, reason: 'unusable' };
  }

  const observations = [];
  for (const [index, relative] of scope.targets.entries()) {
    const name = scope.folder + '/' + relative;
    const { hash, analysis, reason } = await inspect(name, index);
    observations.push([name, versions.get(name), hash, reason]);
    if (reason) { reasons.add(reason); unavailable.push(index); }
    const status = analysis ? 'read' : reason === 'missing' ? 'missing' : 'unavailable';
    targets.set(name, { kind: 'archive', index, status, analysis });
  }
  const total = targets.size, inspected = total - unavailable.length;
  const coverage = { state: !unavailable.length ? 'complete' : inspected ? 'partial' : 'unavailable',
    reasons: [...reasons].sort(), inspected, total, unavailable };
  async function verify() {
    await assertChain(pin.chain);
    if (await fs.realpath(pin.root) !== pin.canonicalRoot) return false;
    for (const [name, version] of versions) {
      if ((await observe(pin, name)).version !== version) return false;
    }
    // A short name can acquire a new meaning without changing settings.
    return await boundary() === blocked;
  }
  return { targets, coverage, fingerprint: hashBytes(JSON.stringify(observations)), verify };
}
