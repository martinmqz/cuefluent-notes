import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Document, parseDocument } from 'yaml';
import { NOTE_PROFILE } from '../../src/notes/profile.mjs';
import { validateNote } from '../../src/notes/validate.mjs';
import { SOURCE_LOCATOR_LENGTH, createGeneratedNote, inspectMetadata, preserveMetadata, validateMetadata, validateDocumentSources, validateReplacementSource, serializeSources } from '../../src/notes/metadata.mjs';

const body = '# Synthetic topic\n\n## Decision\n\nUse the checked result.\n';
const options = { id: 'synthetic-note', now: '2026-10-22T01:00:00Z', skillVersion: '0.16.0-dev.0' };
const metadata = payload => `<!-- cuefluent\n${payload}\n-->\n${body}`;
const metadataDocument = bytes => parseDocument(inspectMetadata(bytes).raw.replace(/^<!-- cuefluent(?:\r\n|\r|\n)/, '').replace(/(?:\r\n|\r|\n)-->(?:\r\n|\r|\n)?$/, ''));

test('generated and updated metadata require valid SemVer identifiers and retain build metadata', () => {
  const original = createGeneratedNote(body, options), proposed = body.replace('checked', 'verified');
  for (const skillVersion of ['0.16.0-0', '0.16.0-01a', '0.16.0-rc.1+001.build-0', `0.16.0-${'x'.repeat(2041)}`]) {
    const created = inspectMetadata(createGeneratedNote(body, { ...options, skillVersion }));
    assert.equal(created.status, 'supported'); assert.equal(created.value.generation.skill_version, skillVersion);
    const updated = inspectMetadata(preserveMetadata(original, proposed, { skillVersion }).bytes);
    assert.equal(updated.status, 'supported'); assert.equal(updated.value.generation.skill_version, skillVersion);
  }
  for (const skillVersion of ['0.16.0-01', '0.16.0-.', '0.16.0-dev..1', '0.16.0+build..1', '01.16.0', `0.16.0-${'x'.repeat(2042)}`, ...['\n', '\r', '\r\n', '\u2028', '\u2029'].map(end => `0.16.0-dev.0+001${end}`)]) {
    assert.throws(() => createGeneratedNote(body, { ...options, skillVersion }), { code: 'NOTE_METADATA_INVALID' });
    assert.throws(() => preserveMetadata(original, proposed, { skillVersion }), { code: 'NOTE_METADATA_INVALID' });
    const malformed = metadata(`schema_version: 1\nid: stable\ngeneration:\n  skill_version: "${skillVersion}"`);
    assert.equal(inspectMetadata(malformed).status, 'invalid');
    assert.equal(preserveMetadata(malformed, malformed).bytes.toString(), malformed);
    assert.throws(() => preserveMetadata(malformed, proposed), { code: 'NOTE_METADATA_INVALID' });
  }
});

test('new generated metadata uses quoted timestamps and supported document provenance', () => {
  const bytes = createGeneratedNote(body, { ...options, metadata: { sources: [{ type: 'document', ref: 'chat:synthetic', locator: 'exchange one', source_hash: `sha256:${'a'.repeat(64)}` }] } });
  const result = inspectMetadata(bytes);
  assert.equal(result.status, 'supported');
  assert.equal(result.value.id, 'synthetic-note');
  assert.match(result.raw, /created: "2026-10-22T01:00:00Z"/);
  assert.equal(result.value.sources[0].type, 'document');
});

test('document source additions preserve stored descriptions and deduplicate repeated citations', () => {
  const existing = { type: 'document', ref: 'Synthetic design', locator: 'Decision', description: 'Reviewed proposal' };
  const recited = { type: 'document', ref: existing.ref, locator: existing.locator };
  const addition = { type: 'document', ref: 'Synthetic meeting', locator: '00:48–04:58', version: '2026-10-28' };
  const original = createGeneratedNote(body, { ...options, metadata: { sources: [existing], custom: { owner: 'synthetic' }, generation: { content_hash: `sha256:${'b'.repeat(64)}` } } });
  const changed = preserveMetadata(original, body, { sources: [recited, addition, addition], updated: '2026-10-28T01:00:00Z', skillVersion: '0.20.0' });
  const value = inspectMetadata(changed.bytes).value;
  assert.equal(changed.changed, true); assert.ok(changed.bytes.toString().endsWith(body));
  assert.deepEqual(value.sources, [existing, addition]); assert.equal(value.id, options.id); assert.equal(value.created, options.now);
  assert.equal(value.updated, '2026-10-28T01:00:00Z'); assert.equal(value.custom.owner, 'synthetic');
  assert.equal(value.generation.content_hash, `sha256:${'b'.repeat(64)}`);
  assert.ok(preserveMetadata(changed.bytes, body, { sources: [addition], updated: '2026-10-29T01:00:00Z' }).bytes.equals(changed.bytes));
  assert.deepEqual(validateDocumentSources([recited, { locator: recited.locator, ref: recited.ref, type: recited.type }]), [recited]);
});

test('an identical citation changes nothing, while another locator or version is a distinct citation', () => {
  const source = { type: 'document', ref: 'synthetic-org/synthetic-repository', locator: 'README', version: 'abc1234' };
  const original = createGeneratedNote(body, { ...options, metadata: { sources: [source] } });
  assert.ok(preserveMetadata(original, body, { sources: [{ ...source }], updated: '2026-10-29T01:00:00Z' }).bytes.equals(original));
  for (const variant of [{ ...source, locator: 'CHANGELOG' }, { ...source, version: 'def5678' }, { type: source.type, ref: source.ref }]) {
    const result = preserveMetadata(original, body, { sources: [variant] });
    assert.equal(result.changed, true);
    assert.deepEqual(inspectMetadata(result.bytes).value.sources, [source, variant]);
  }
});

test('stored sources that differ only by an embedded hash stay valid and distinct, and citing one without it adds an entry', () => {
  const hashed = digit => ({ type: 'document', ref: 'Synthetic file', source_hash: `sha256:${digit.repeat(64)}` });
  const original = createGeneratedNote(body, { ...options, metadata: { sources: [hashed('a'), hashed('b')] } });
  assert.equal(inspectMetadata(original).status, 'supported');
  const cited = { type: 'document', ref: 'Synthetic file' };
  const result = preserveMetadata(original, body, { sources: [cited] });
  assert.deepEqual(inspectMetadata(result.bytes).value.sources, [hashed('a'), hashed('b'), cited]);
  assert.ok(preserveMetadata(result.bytes, body, { sources: [cited] }).bytes.equals(result.bytes));
});

test('a submitted locator is limited in UTF-16 code units and is refused whole at any length, never shortened', () => {
  const source = { type: 'document', ref: 'Synthetic transcript' }, limit = SOURCE_LOCATOR_LENGTH;
  assert.equal(limit, 512);
  for (const locator of ['x'.repeat(limit), '😀'.repeat(limit / 2), `${'x'.repeat(limit - 2)}😀`]) {
    assert.equal(validateDocumentSources([{ ...source, locator }])[0].locator, locator);
  }
  for (const locator of ['x'.repeat(limit + 1), `${'😀'.repeat(limit / 2)}x`, `${'x'.repeat(limit - 1)}😀`,
    'x'.repeat(NOTE_PROFILE.metadataString), 'x'.repeat(NOTE_PROFILE.metadataString + 1), '😀'.repeat(NOTE_PROFILE.metadataString)]) {
    assert.throws(() => validateDocumentSources([{ ...source, locator }]), { code: 'NOTE_SOURCE_LOCATOR' });
  }
  const original = createGeneratedNote(body, options);
  assert.throws(() => preserveMetadata(original, body, { sources: [{ ...source, locator: 'x'.repeat(limit + 1) }] }), { code: 'NOTE_SOURCE_LOCATOR' });
  const full = Array.from({ length: NOTE_PROFILE.metadataItems }, (_, i) =>
    ({ ...source, ref: `Document ${i}`, locator: 'x'.repeat(limit) }));
  assert.equal(validateDocumentSources(full).length, full.length);
  assert.throws(() => preserveMetadata(original, body, { sources: full }), { code: 'NOTE_SOURCE_LIMIT' });
  const stored = createGeneratedNote(body, { ...options, metadata: { sources: [{ ...source, locator: 'x'.repeat(900) }] } });
  const appended = inspectMetadata(preserveMetadata(stored, body, { sources: [{ ...source, locator: '00:48' }] }).bytes);
  assert.equal(appended.status, 'supported');
  assert.deepEqual(appended.value.sources.map(item => item.locator.length), [900, 5]);
});

test('oversized locators report the effective limit for submissions and repair intake', () => {
  const source = { type: 'document', ref: 'design.md', locator: 'x'.repeat(NOTE_PROFILE.metadataString + 1) };
  for (const [validate, limit] of [[() => validateDocumentSources([source]), SOURCE_LOCATOR_LENGTH],
    [() => validateReplacementSource(source), NOTE_PROFILE.metadataString]]) {
    assert.throws(validate, { code: 'NOTE_SOURCE_LOCATOR', message: new RegExp(`${limit} UTF-16`) });
  }
});

test('a submitted ref is never a local path or file URL, whatever the host platform', () => {
  for (const ref of ['/Users/synthetic/notes/topic.md', '/var/folders/ab/T/capture.png', '/tmp/pasted.txt', '//server/share/file.txt',
    '~/Downloads/transcript.vtt', '~synthetic/file.txt', 'C:\\Users\\synthetic\\file.txt', 'c:/Users/synthetic/file.txt', 'D:relative.txt',
    '\\\\server\\share\\file.txt', '\\rooted\\file.txt', 'file:///etc/hosts', 'FILE://server/share/file.txt', 'File:relative.txt']) {
    assert.throws(() => validateDocumentSources([{ type: 'document', ref }]), { code: 'NOTE_SOURCE_REFERENCE' }, ref);
  }
  for (const ref of ['Supplied design-review transcript', 'synthetic-org/synthetic-repository', 'docs/guide.md', '../shared/notes.md',
    'https://example.test/docs/page', 'Planning meeting: follow-up', 'filename.md', 'Build 42']) {
    assert.deepEqual(validateDocumentSources([{ type: 'document', ref }]), [{ type: 'document', ref }], ref);
  }
  const stored = createGeneratedNote(body, { ...options, metadata: { sources: [{ type: 'document', ref: '/synthetic/stored/path.md' }] } });
  const appended = inspectMetadata(preserveMetadata(stored, body, { sources: [{ type: 'document', ref: 'Portable label' }] }).bytes);
  assert.equal(appended.status, 'supported'); assert.equal(appended.value.sources.length, 2);
});

test('source additions cannot enrich plain or opaque notes, replace metadata, fabricate sessions or exceed metadata bounds', () => {
  const source = { type: 'document', ref: 'Synthetic meeting' };
  const future = '<!-- cuefluent\nschema_version: 99\nid: untouched\n-->\n' + body;
  for (const original of [body, future]) {
    assert.throws(() => preserveMetadata(original, body, { sources: [source] }), { code: 'NOTE_SOURCES_UNSUPPORTED' });
    assert.ok(preserveMetadata(original, original, { sources: [] }).bytes.equals(Buffer.from(original)));
  }
  for (const sources of [null, {}, [{ type: 'session', client: 'codex', session_id: 'chat', unit_id: 'unit', revision: 'a'.repeat(64) }],
    [{ ...source, ref: 'x'.repeat(2049) }], [{ ...source, locator: '-->visible' }]]) {
    assert.throws(() => validateDocumentSources(sources), { code: 'NOTE_SOURCE_ARGUMENT' });
  }
  let accessed = false;
  assert.throws(() => validateDocumentSources([Object.defineProperty({ ...source }, 'locator', { enumerable: true, get() { accessed = true; return 'unsafe'; } })]), { code: 'NOTE_SOURCE_ARGUMENT' });
  assert.equal(accessed, false);
  assert.throws(() => validateDocumentSources(Array(129).fill(source)), { code: 'NOTE_SOURCE_LIMIT' });
  const oversized = Array.from({ length: 40 }, (_, i) => ({ type: 'document', ref: `Synthetic ${i} ${'x'.repeat(2030)}` }));
  assert.throws(() => preserveMetadata(createGeneratedNote(body, options), body, { sources: oversized }), { code: 'NOTE_SOURCE_LIMIT' });
});

test('source additions retain existing YAML comments and reject a contradictory unchanged request', () => {
  const source = { type: 'document', ref: 'New synthetic source' };
  const original = metadata('schema_version: 1\nid: stable\nsources: # Keep list explanation\n  - type: document\n    ref: Existing source # Keep source explanation');
  const changed = preserveMetadata(original, body, { sources: [source] }).bytes;
  assert.match(changed.toString(), /Keep list explanation/); assert.match(changed.toString(), /Keep source explanation/);
  assert.equal(inspectMetadata(changed).value.sources.length, 2);
  assert.throws(() => preserveMetadata(original, body, { sources: [source], usefulChange: false }), { code: 'NOTE_SOURCE_ARGUMENT' });
});

test('re-citing a source retains its stored description and admits no added field', () => {
  const source = { type: 'document', ref: 'Synthetic meeting', locator: '00:48', description: 'Original account' };
  const original = createGeneratedNote(body, { ...options, metadata: { sources: [source] } });
  const recited = { type: 'document', ref: source.ref, locator: source.locator };
  const revised = body.replace('checked', 'verified');
  const update = preserveMetadata(original, revised, { sources: [recited] });
  assert.ok(update.bytes.toString().endsWith(revised));
  assert.deepEqual(inspectMetadata(update.bytes).value.sources, [source]);
  assert.ok(preserveMetadata(original, body, { sources: [recited] }).bytes.equals(original));
  for (const field of ['description', 'author']) {
    assert.throws(() => preserveMetadata(original, revised, { sources: [{ ...recited, [field]: 'Synthetic value' }] }), { code: 'NOTE_SOURCE_FIELD' });
  }
});

test('source serialization is independent of object-key order and preserves signed zero in stored data', () => {
  const first = { type: 'document', ref: 'Synthetic', locator: 'Section 2', version: '2026-10-28' };
  const reordered = { version: '2026-10-28', locator: 'Section 2', ref: 'Synthetic', type: 'document' };
  assert.equal(serializeSources(validateDocumentSources([first])), serializeSources(validateDocumentSources([reordered])));
  assert.equal(serializeSources(validateDocumentSources([first, reordered])), serializeSources(validateDocumentSources([first])));
  const stored = { type: 'document', ref: 'Synthetic', detail: { z: -0, a: ['one', { y: true, b: 2 }] } };
  assert.equal(serializeSources([stored]), serializeSources([{ detail: { a: ['one', { b: 2, y: true }], z: -0 }, ref: 'Synthetic', type: 'document' }]));
  assert.ok(Object.is(JSON.parse(serializeSources([stored]))[0].detail.z, -0));
  assert.notEqual(serializeSources([stored]), serializeSources([{ ...stored, detail: { ...stored.detail, z: 0 } }]));
});

test('document source arguments refuse every field outside the closed set and report input errors without claiming note corruption', () => {
  const source = { type: 'document', ref: 'Synthetic source' };
  for (const key of ['client', 'session_id', 'unit_id', 'revision', 'raw_ref', 'source_hash', 'hash', 'description', 'page']) {
    assert.throws(() => validateDocumentSources([{ ...source, [key]: `sha256:${'a'.repeat(64)}` }]), { code: 'NOTE_SOURCE_FIELD' });
  }
  for (const value of [{ ...source, locator: 12 }, { ...source, version: '' }, { ...source, type: 'session' }]) {
    assert.throws(() => validateDocumentSources([value]), { code: 'NOTE_SOURCE_ARGUMENT' });
  }
  for (const value of [{ ...source, ref: 'Trailing ' }, { ...source, locator: 'a\tb' },
    { ...source, locator: '00:00:48.000 --> 00:04:58.000' }, { ...source, 'page number': 2 },
    { ...source, ref: '😀'.repeat(1025) }, { ...source, ref: 'Unsupported\uFFFE' }, { ...source, locator: '\uFFFF' }]) {
    assert.throws(() => validateDocumentSources([value]), { code: 'NOTE_SOURCE_ARGUMENT' });
  }
  const malformed = metadata('schema_version: 1\nid: [bad');
  assert.throws(() => preserveMetadata(malformed, body, { sources: [source] }), { code: 'NOTE_METADATA_INVALID' });
});

test('full source lists continue in bounded pages with one ordered set of citation identities', () => {
  const sources = Array.from({ length: NOTE_PROFILE.metadataItems }, (_, i) => ({ type: 'document', ref: `Synthetic source ${i}`, description: 'Retained' }));
  const recited = { type: 'document', ref: sources[0].ref };
  const transcript = { type: 'document', ref: 'Transcript', locator: '12:30' };
  const later = sources.map(({ ref }) => ({ type: 'document', ref, version: '2' }));
  for (const expandedMetadata of [false, true]) {
    const original = createGeneratedNote(body, { ...options, metadata: { sources, custom: { keep: true } }, expandedMetadata });
    const first = preserveMetadata(original, body, { sources: [recited, transcript], expandedMetadata }).bytes;
    assert.deepEqual(inspectMetadata(first).value.sources, [...sources, transcript]);
    const next = preserveMetadata(first, body, { sources: later, expandedMetadata }).bytes;
    const stored = metadataDocument(next).toJS();
    assert.deepEqual(stored.sources, sources);
    assert.deepEqual(stored.cuefluent_source_pages_v1, [[transcript, ...later.slice(0, 127)], [later[127]]]);
    const value = inspectMetadata(next).value;
    assert.deepEqual(value.sources, [...sources, transcript, ...later]);
    assert.ok(Object.isFrozen(value.sources));
    assert.deepEqual(value.custom, { keep: true });
    assert.ok(preserveMetadata(next, body, { sources: [recited, transcript, later[127]] }).bytes.equals(next));
    const altered = next.toString().replace('"Transcript"', '"Unrelated"');
    assert.equal(inspectMetadata(altered).status, 'supported');
    assert.ok(validateNote(altered, { existing: next }).diagnostics.some(item => item.code === 'metadata-sources-changed'));
    assert.ok(validateNote(original, { existing: next }).diagnostics.some(item => item.code === 'metadata-sources-changed'));
    assert.throws(() => preserveMetadata(next, body, { sources: later.slice(0, 30).map(({ ref }) => ({ type: 'document', ref: ref + 'x'.repeat(2000) })) }), { code: 'NOTE_SOURCE_LIMIT' });
  }
});

test('malformed or conflicting source pages cannot hide citations or relax collection limits', () => {
  const sources = Array.from({ length: 128 }, (_, i) => ({ type: 'document', ref: `File ${i}` }));
  const extra = { type: 'document', ref: 'Extra' };
  for (const fields of [{ sources: [...sources, extra] }, { custom: [...sources, extra] },
    ...[null, [], [[]], [[null]], [[extra], [extra]], [[sources[0]]], [[{ type: 'document' }]], [[...sources, extra]]]
      .map(cuefluent_source_pages_v1 => ({ sources, cuefluent_source_pages_v1 })),
    { sources: [], cuefluent_source_pages_v1: [[extra]] }]) {
    const original = metadata(JSON.stringify({ schema_version: 1, id: 'test', ...fields }));
    assert.throws(() => validateMetadata({ schema_version: 1, id: 'test', ...fields }), { code: 'NOTE_METADATA_INVALID' });
    assert.equal(inspectMetadata(original).status, 'invalid');
    assert.throws(() => preserveMetadata(original, body, { sources: [extra] }), { code: 'NOTE_METADATA_INVALID' });
  }
});

test('source capacity refuses additions specifically while retaining at-capacity recitations unchanged', () => {
  const detailed = (start, count) => Array.from({ length: count }, (_, index) => ({ type: 'document', ref: `Synthetic ${start + index}`,
    ...Object.fromEntries(Array.from({ length: 25 }, (_, key) => [`field_${key}`, 'retained'])) }));
  // A header already dense with stored fields has no structural room for more sources.
  const dense = createGeneratedNote(body, { ...options, metadata: { sources: detailed(0, 73) } });
  const additions = Array.from({ length: 15 }, (_, index) => ({ type: 'document', ref: `Added synthetic ${index}` }));
  assert.throws(() => preserveMetadata(dense, body, { sources: additions }), { code: 'NOTE_SOURCE_LIMIT' });
  assert.ok(preserveMetadata(dense, body, { sources: [{ type: 'document', ref: 'Synthetic 0' }] }).bytes.equals(dense));
});

test('added source strings round-trip ambiguous scalars in both metadata layouts', () => {
  const source = { type: 'document', ref: 'No', locator: '12:30', version: '2026-10-28' };
  for (const expandedMetadata of [false, true]) {
    const original = createGeneratedNote(body, { ...options, expandedMetadata });
    const changed = preserveMetadata(original, body, { sources: [source], expandedMetadata });
    assert.deepEqual(inspectMetadata(changed.bytes).value.sources, [source]);
    const yaml = metadataDocument(changed.bytes);
    for (const key of ['ref', 'locator', 'version']) assert.equal(yaml.getIn(['sources', 0, key], true).type, 'QUOTE_DOUBLE');
    const parsed11 = parseDocument(yaml.toString(), { version: '1.1' }).toJS();
    assert.deepEqual(parsed11.sources, [source]);
  }
});

test('new source values keep their spelling across YAML versions on creation and append, beside untouched stored entries', () => {
  const source = { type: 'document', ref: 'no', locator: 'on', version: 'yes' };
  const inspect = (bytes, expected) => {
    const raw = inspectMetadata(bytes).raw;
    const payload = raw.replace(/^<!-- cuefluent(?:\r\n|\r|\n)/, '').replace(/(?:\r\n|\r|\n)-->(?:\r\n|\r|\n)?$/, '');
    for (const version of ['1.1', '1.2']) {
      const document = parseDocument(payload, { version });
      assert.deepEqual(document.errors, []);
      assert.deepEqual(document.toJS().sources, expected);
    }
  };
  for (const expandedMetadata of [false, true]) {
    inspect(createGeneratedNote(body, { ...options, expandedMetadata, metadata: { sources: [source] } }), [source]);
    const prior = { type: 'document', ref: 'Earlier synthetic source' };
    const original = createGeneratedNote(body, { ...options, expandedMetadata, metadata: { sources: [prior] } });
    inspect(preserveMetadata(original, body, { sources: [source], expandedMetadata }).bytes, [prior, source]);
    const commented = metadata("schema_version: 1\nid: stable\nsources:\n  - type: document\n    ref: 'Synthetic source' # Preserve reference comment\n    'retained': unchanged # Preserve value comment");
    const appended = preserveMetadata(commented, body, { sources: [{ type: 'document', ref: 'Synthetic source' }, source], expandedMetadata }).bytes;
    inspect(appended, [{ type: 'document', ref: 'Synthetic source', retained: 'unchanged' }, source]);
    const retained = metadataDocument(appended).getIn(['sources', 0], true);
    assert.equal(retained.items.find(pair => pair.key.value === 'retained').key.type, 'QUOTE_SINGLE');
    assert.equal(retained.get('ref', true).type, 'QUOTE_SINGLE');
    assert.match(appended.toString(), /Preserve reference comment/);
    assert.match(appended.toString(), /Preserve value comment/);
  }
});

test('appending sources keeps trailing comments with the original source set and preserves original quote styles', () => {
  const original = metadata("schema_version: 1\nid: stable\nsources:\n  - type: document\n    ref: 'Existing source'\n  # About the existing source");
  for (const expandedMetadata of [false, true]) {
    const changed = preserveMetadata(original, body, { sources: [{ type: 'document', ref: 'Added source' }], expandedMetadata }).bytes;
    const raw = inspectMetadata(changed).raw;
    assert.ok(raw.indexOf('Existing source') < raw.indexOf('About the existing source'));
    assert.ok(raw.indexOf('About the existing source') < raw.indexOf('Added source'));
    assert.equal(metadataDocument(changed).getIn(['sources', 0, 'ref'], true).type, 'QUOTE_SINGLE');
  }
});

test('new-source character restrictions do not reclassify or alter existing descriptive values', () => {
  const original = metadata('schema_version: 1\nid: stable\nsources:\n  - type: document\n    ref: "Existing\\uFFFFreference"\ncustom: "Existing\\uFFFEvalue"');
  assert.equal(inspectMetadata(original).status, 'supported');
  const result = preserveMetadata(original, body.replace('checked', 'verified'), { sources: [{ type: 'document', ref: 'New synthetic reference' }] });
  assert.equal(inspectMetadata(result.bytes).value.sources[0].ref, 'Existing\uFFFFreference');
  assert.equal(inspectMetadata(result.bytes).value.custom, 'Existing\uFFFEvalue');
});

test('metadata scanner ignores code examples but rejects misplaced and duplicate active blocks', () => {
  assert.equal(inspectMetadata(`${body}\n\`\`\`yaml\n<!-- cuefluent\nschema_version: 1\n-->\n\`\`\`\n`).status, 'absent');
  assert.equal(inspectMetadata(`${body}\n\`<!-- cuefluent -->\`\n`).status, 'absent');
  const note = createGeneratedNote(body, options).toString();
  assert.equal(inspectMetadata(`${body}\n${note}`).status, 'invalid');
  assert.equal(inspectMetadata(`${note}\n<!-- cuefluent\nschema_version: 2\n-->\n`).status, 'invalid');
});

test('YAML rejects directives, aliases, duplicate keys, tags, precision loss and unquoted timestamps', () => {
  for (const payload of [
    '%YAML 1.2\n---\nschema_version: 1\nid: demo',
    'schema_version: 1\nid: demo\nextra: &x [one]\ncopy: *x',
    'schema_version: 1\nid: one\nid: two',
    'schema_version: 1\nid: demo\nextra: !!str hello',
    'schema_version: 1\nid: demo\nextra: 9007199254740993',
    'schema_version: 1\nid: demo\ncreated: 2026-10-22T01:00:00Z',
    'schema_version: 1\nid: demo\n__proto__: x',
  ]) assert.equal(inspectMetadata(metadata(payload)).status, 'invalid', payload);
});

test('schema1 session provenance requires actual unit/revision shape and deduplicates sources', () => {
  const source = { type: 'session', client: 'codex', session_id: 'synthetic-chat', unit_id: 'unit-one', revision: 'a'.repeat(64) };
  assert.equal(validateMetadata({ schema_version: 1, id: 'note', sources: [source] }).sources.length, 1);
  assert.throws(() => validateMetadata({ schema_version: 1, id: 'note', sources: [{ type: 'session', client: 'codex', session_id: 'synthetic-chat' }] }), { code: 'NOTE_METADATA_INVALID' });
  assert.throws(() => validateMetadata({ schema_version: 1, id: 'note', sources: [source, source] }), { code: 'NOTE_METADATA_INVALID' });
});

test('plain notes stay plain and metadata-only proposals preserve all original bytes', () => {
  assert.equal(preserveMetadata(body, createGeneratedNote(body, options)).changed, false);
  const changed = preserveMetadata(body, createGeneratedNote(body.replace('checked', 'verified'), options));
  assert.equal(changed.bytes.toString(), body.replace('checked', 'verified'));
  assert.equal(inspectMetadata(changed.bytes).status, 'absent');
  const original = createGeneratedNote(body, options);
  const proposed = createGeneratedNote(body, { ...options, now: '2026-10-23T01:00:00Z' });
  assert.ok(preserveMetadata(original, proposed).bytes.equals(original));
});

test('useful edits preserve unknown metadata and stable identity while updating explicit generation fields', () => {
  const original = metadata('schema_version: 1\nid: stable\ncreated: "2026-10-21T00:00:00Z"\nupdated: "2026-10-21T00:00:00Z" # keep timestamp explanation\ncustom:\n  owner: synthetic\ngeneration:\n  skill_version: 1.0.0 # keep generation explanation\n  other: keep');
  const proposed = createGeneratedNote(body.replace('checked', 'verified'), options);
  const changed = preserveMetadata(original, proposed, { updated: options.now, skillVersion: options.skillVersion });
  const inspected = inspectMetadata(changed.bytes);
  assert.equal(inspected.value.id, 'stable');
  assert.equal(inspected.value.created, '2026-10-21T00:00:00Z');
  assert.equal(inspected.value.custom.owner, 'synthetic');
  assert.equal(inspected.value.generation.other, 'keep');
  assert.equal(inspected.value.updated, options.now);
  assert.match(changed.bytes.toString(), /# keep timestamp explanation/);
  assert.match(changed.bytes.toString(), /# keep generation explanation/);
});

test('body edits leave an existing embedded content hash exactly as it was written', () => {
  const digest = `sha256:${createHash('sha256').update('an earlier synthetic body').digest('hex')}`;
  const prefix = '\uFEFF\r\n', originalBody = body.replaceAll('\n', '\r\n');
  const proposed = originalBody.replace('checked', 'verified');
  const original = prefix + `<!-- cuefluent\r\nschema_version: 1\r\nid: stable\r\ngeneration:\r\n  content_hash: "${digest}" # Retain digest explanation\r\n  extra: retained\r\n-->\r\n` + originalBody;
  for (const update of [{}, { updated: options.now, skillVersion: options.skillVersion }]) {
    const result = preserveMetadata(original, proposed, update), inspection = inspectMetadata(result.bytes);
    assert.equal(result.changed, true);
    assert.equal(inspection.value.generation.content_hash, digest);
    assert.equal(inspection.value.id, 'stable');
    assert.equal(inspection.value.generation.extra, 'retained');
    assert.ok(result.bytes.toString().startsWith(prefix));
    assert.ok(result.bytes.toString().endsWith(proposed));
    assert.match(result.bytes.toString(), /# Retain digest explanation/);
  }
});

test('the writer adds no content hash and rewrites no unchanged note that has one', () => {
  const proposed = body.replace('checked', 'verified');
  const original = metadata(`schema_version: 1\nid: stable\ngeneration:\n  content_hash: "sha256:${'a'.repeat(64)}"`);
  for (const result of [preserveMetadata(original, original), preserveMetadata(original, body),
    preserveMetadata(original, proposed, { usefulChange: false, updated: options.now })]) {
    assert.equal(result.changed, false); assert.equal(result.bytes.toString(), original);
  }
  for (const original of [body, createGeneratedNote(body, options)]) {
    const result = preserveMetadata(original, proposed, { updated: options.now, skillVersion: options.skillVersion });
    assert.equal(inspectMetadata(result.bytes).value?.generation?.content_hash, undefined);
  }
  const future = metadata(`schema_version: 2\ngeneration:\n  content_hash: "sha256:${'a'.repeat(64)}"`);
  const result = preserveMetadata(future, proposed, { updated: options.now, skillVersion: options.skillVersion });
  assert.equal(inspectMetadata(result.bytes).raw, inspectMetadata(future).raw);
});

test('unsupported metadata including BOM and CRLF is preserved exactly; malformed edits are refused', () => {
  const raw = '\uFEFF\r\n<!-- cuefluent\r\nschema_version: 99\r\nfuture: [one, two]\r\n-->\r\n';
  const original = raw + body;
  const updated = preserveMetadata(original, body.replace('checked', 'verified'));
  assert.ok(updated.bytes.toString().startsWith(raw));
  assert.equal(inspectMetadata(updated.bytes).status, 'unsupported');
  const malformed = metadata('schema_version: 1\nid: [bad');
  assert.equal(preserveMetadata(malformed, malformed).changed, false);
  assert.deepEqual(preserveMetadata(malformed, malformed).diagnostics, ['metadata-invalid']);
  assert.throws(() => preserveMetadata(malformed, body), { code: 'NOTE_METADATA_INVALID' });
});

test('bounded data validation rejects getters without executing them', () => {
  let executed = false;
  const metadata = { schema_version: 1, id: 'demo' };
  Object.defineProperty(metadata, 'custom', { enumerable: true, get() { executed = true; return 'unsafe'; } });
  assert.throws(() => validateMetadata(metadata), { code: 'NOTE_METADATA_INVALID' });
  assert.equal(executed, false);
});

test('backticks in YAML or reference attributes cannot hide a second metadata marker', () => {
  const text = '<!-- cuefluent\nschema_version: 1\nid: demo\ncustom: "`"\n-->\n# T\n\n## A\n\nBody.\n\n[x]: https://example.test "<!-- cuefluent `"\n';
  assert.equal(inspectMetadata(text).status, 'invalid');
  assert.equal(inspectMetadata(metadata('schema_version: 1\nid: demo\ncustom: 0x10')).status, 'supported');
});

test('schema-1 notes without optional generation metadata accept useful edits', () => {
  const original = metadata('schema_version: 1\nid: stable\ncreated: "2026-10-21T00:00:00Z"\ncustom: retained # Preserve explanation');
  const updated = preserveMetadata(original, body.replace('checked', 'verified'), { updated: options.now, skillVersion: options.skillVersion });
  const result = inspectMetadata(updated.bytes);
  assert.equal(result.status, 'supported'); assert.equal(result.value.id, 'stable');
  assert.equal(result.value.created, '2026-10-21T00:00:00Z'); assert.equal(result.value.generation.skill_version, options.skillVersion);
  assert.equal(metadataDocument(updated.bytes).contents.flow, true);
  assert.match(updated.bytes.toString(), /custom: retained, # Preserve explanation/);
});

test('similarly named body comments do not claim the cuefluent metadata marker', () => {
  for (const comment of ['<!-- cuefluent-notes: synced -->', '<!-- cuefluent: unrelated -->', '<!-- cuefluent_extra -->']) {
    const original = `${body}\n${comment}\n`;
    assert.equal(inspectMetadata(original).status, 'absent');
    assert.equal(preserveMetadata(original, original.replace('checked', 'verified')).bytes.toString(), original.replace('checked', 'verified'));
  }
  assert.equal(inspectMetadata(`${body}\n<!-- cuefluent\nschema_version: 1\nid: misplaced\n-->`).status, 'invalid');
});


test('metadata is compact by default and expanded only by explicit opt-in, with identical values', () => {
  const extra = { context: { project: 'synthetic', topics: ['café', '日本語'] }, custom: { text: 'first\nsecond', quoted: 'a: [b], "c"', zero: -0 } };
  const compact = createGeneratedNote(body, { ...options, metadata: extra });
  const expanded = createGeneratedNote(body, { ...options, metadata: extra, expandedMetadata: true });
  const a = inspectMetadata(compact), b = inspectMetadata(expanded);
  assert.equal(a.status, 'supported'); assert.equal(b.status, 'supported');
  assert.equal(metadataDocument(compact).contents.flow, true);
  assert.notEqual(metadataDocument(expanded).contents.flow, true);
  assert.equal(a.raw.trim().split('\n').length, 3);
  assert.ok(b.raw.trim().split('\n').length > 3);
  assert.deepEqual(a.value, b.value);
  assert.equal(compact.toString().slice(a.end), body);
  assert.equal(expanded.toString().slice(b.end), body);
  for (const expandedMetadata of [null, 'false', 0]) {
    assert.throws(() => createGeneratedNote(body, { ...options, expandedMetadata }), { code: 'NOTE_METADATA_INVALID' });
  }
});

test('useful note edits honor compact or expanded formatting; no-op edits retain exact original bytes', () => {
  const original = createGeneratedNote(body, { ...options, expandedMetadata: true });
  const next = body.replace('checked', 'verified');
  for (const expandedMetadata of [false, true]) {
    const changed = preserveMetadata(original, next, { updated: '2026-10-27T01:00:00Z', expandedMetadata });
    const m = inspectMetadata(changed.bytes);
    assert.equal(metadataDocument(changed.bytes).contents.flow === true, !expandedMetadata);
    assert.equal(m.value.id, options.id); assert.equal(m.value.created, options.now);
    assert.equal(m.value.updated, '2026-10-27T01:00:00Z');
    assert.equal(changed.bytes.toString().slice(m.end), next);
    assert.deepEqual(preserveMetadata(original, body, { expandedMetadata }).bytes, original);
  }
});


test('compact edits quote stored time ranges and preserve existing quotes and comments across layout changes', () => {
  const original = metadata(`schema_version: 1
id: stable
sources:
  - type: document
    ref: Clip
    locator: 2:15-4:30 # Keep the time range
  - type: document
    ref: 'Clip:two'
    locator: "4:30–5:00"`);
  const expected = inspectMetadata(original).value;
  assert.equal(preserveMetadata(original, body).bytes.toString(), original);
  let note = original;
  for (const [index, settings] of [{}, { expandedMetadata: true }, {}].entries()) {
    note = preserveMetadata(note, body.replace('checked', `revision ${index}`), settings).bytes;
    const doc = metadataDocument(note);
    assert.equal(doc.contents.flow === true, !settings.expandedMetadata);
    assert.deepEqual(inspectMetadata(note).value, expected);
    assert.match(note.toString(), /# Keep the time range/);
    assert.equal(doc.getIn(['sources', 1, 'ref'], true).type, 'QUOTE_SINGLE');
    assert.equal(doc.getIn(['sources', 1, 'locator'], true).type, 'QUOTE_DOUBLE');
    if (!settings.expandedMetadata) assert.equal(doc.getIn(['sources', 0, 'locator'], true).type, 'QUOTE_DOUBLE');
  }
});

test('compact generation quotes strings containing colons outside source metadata', () => {
  const compact = createGeneratedNote(body, { ...options, id: 'topic:one', metadata: { context: { topics: ['review at 2:15'] } } });
  const doc = metadataDocument(compact);
  assert.equal(doc.get('id', true).type, 'QUOTE_DOUBLE');
  assert.equal(doc.getIn(['context', 'topics', 0], true).type, 'QUOTE_DOUBLE');
  assert.deepEqual(doc.get('context').toJSON(), { topics: ['review at 2:15'] });
});

test('compact edits quote a stored locator at the byte limit and preserve the original layout when quotes cannot fit', () => {
  const payload = '{schema_version: 1, id: stable, sources: [{type: document, ref: Clip, locator: 2:15-4:30}]} # padding';
  const room = NOTE_PROFILE.metadataBytes - Buffer.byteLength(inspectMetadata(metadata(payload)).raw);
  const proposed = body.replace('checked', 'verified');
  for (const free of [2, 1]) {
    const original = metadata(payload + 'x'.repeat(room - free)), before = inspectMetadata(original);
    const result = preserveMetadata(original, proposed), after = inspectMetadata(result.bytes);
    assert.equal(after.status, 'supported');
    assert.deepEqual(after.value, before.value);
    assert.equal(result.bytes.toString().slice(after.end), proposed);
    if (free === 2) {
      assert.equal(Buffer.byteLength(after.raw), NOTE_PROFILE.metadataBytes);
      assert.match(after.raw, /locator: "2:15-4:30"/);
    } else assert.equal(after.raw, before.raw);
  }
});

test('compact updates preserve blank null entries at every position, including single-item lists', () => {
  for (const reviewers of [' - sam\n -\n - kim', ' - sam\n -', ' -']) {
    const original = metadata(`schema_version: 1\nid: stable\nreviewers:\n${reviewers}`);
    const before = inspectMetadata(original); assert.equal(before.status, 'supported');
    const result = preserveMetadata(original, body.replace('checked', 'verified'));
    const after = inspectMetadata(result.bytes); assert.equal(after.status, 'supported');
    assert.deepEqual(after.value, before.value);
    assert.equal(metadataDocument(result.bytes).contents.flow, true);
  }
});

test('compact to expanded updates preserve multiline strings with whitespace-only lines', () => {
  const original = metadata('schema_version: 1\nid: stable\nsummary: |-\n  First line of a handwritten summary here\n   \n  Third');
  const compact = preserveMetadata(original, body.replace('checked', 'verified')).bytes;
  const expanded = preserveMetadata(compact, body.replace('checked', 'rechecked'), { expandedMetadata: true }).bytes;
  assert.deepEqual(inspectMetadata(expanded).value, inspectMetadata(original).value);
  assert.equal(metadataDocument(compact).contents.flow, true);
  assert.notEqual(metadataDocument(expanded).contents.flow, true);
});

test('compact overflow preserves existing metadata layout and values without increasing the limit', () => {
  const line = 'C:\\Work\\Folder\\ "quoted" value '.repeat(43);
  const payload = 'schema_version: 1\nid: stable\n' + Array.from({ length: 45 }, (_, i) => `custom${i}: |-\n  ${line}\n  Tail`).join('\n');
  const original = metadata(payload), before = inspectMetadata(original);
  assert.equal(before.status, 'supported'); assert.ok(Buffer.byteLength(before.raw) < NOTE_PROFILE.metadataBytes);
  const updated = '2026-10-27T01:00:00Z';
  const result = preserveMetadata(original, body.replace('checked', 'verified'), { updated });
  const after = inspectMetadata(result.bytes); assert.equal(after.status, 'supported');
  assert.deepEqual(after.value, { ...before.value, updated });
  assert.ok(Buffer.byteLength(after.raw) <= NOTE_PROFILE.metadataBytes);
  assert.notEqual(metadataDocument(result.bytes).contents.flow, true);
  assert.ok(result.bytes.toString().endsWith(body.replace('checked', 'verified')));
  assert.throws(() => createGeneratedNote(body, { ...options, metadata: before.value }), { code: 'NOTE_METADATA_INVALID' });
});

test('expanded overflow preserves a valid compact layout and metadata values within the same limit', () => {
  const value = { schema_version: 1, id: 'stable', entries: Array.from({ length: 100 }, () =>
    ({ a: { b: { c: { d: { values: Array.from({ length: 16 }, () => 'x'.repeat(29)) } } } } })) };
  const original = metadata(JSON.stringify(value)), before = inspectMetadata(original);
  assert.equal(before.status, 'supported'); assert.ok(Buffer.byteLength(before.raw) < NOTE_PROFILE.metadataBytes);
  const updated = '2026-10-27T01:00:00Z', proposed = body.replace('checked', 'verified');
  const result = preserveMetadata(original, proposed, { updated, expandedMetadata: true });
  const after = inspectMetadata(result.bytes); assert.equal(after.status, 'supported');
  assert.deepEqual(after.value, { ...before.value, updated });
  assert.ok(Buffer.byteLength(after.raw) <= NOTE_PROFILE.metadataBytes);
  assert.equal(metadataDocument(result.bytes).contents.flow, true);
  assert.equal(result.bytes.toString().slice(after.end), proposed);
  assert.throws(() => createGeneratedNote(body, { ...options, metadata: value, expandedMetadata: true }), { code: 'NOTE_METADATA_INVALID' });
});

test('metadata serialization rejects a valid-looking YAML result whose values changed', t => {
  const original = createGeneratedNote(body, options);
  const stringify = Document.prototype.toString;
  t.mock.method(Document.prototype, 'toString', function (...args) {
    return stringify.apply(this, args).replace('synthetic-note', 'different-note');
  });
  assert.throws(() => createGeneratedNote(body, options), { code: 'NOTE_METADATA_INVALID' });
  assert.throws(() => preserveMetadata(original, body.replace('checked', 'verified')), { code: 'NOTE_METADATA_INVALID' });
});

test('new and edited notes keep LF, CRLF and CR line endings in both metadata formats', () => {
  for (const newline of ['\n', '\r\n', '\r']) for (const expandedMetadata of [false, true]) {
    const originalBody = body.replaceAll('\n', newline), proposed = originalBody.replace('checked', 'verified');
    const original = createGeneratedNote(originalBody, { ...options, expandedMetadata });
    const created = inspectMetadata(original); assert.equal(created.status, 'supported');
    assert.ok(created.raw.match(/\r\n|\r|\n/g).every(value => value === newline));
    const result = preserveMetadata(original, proposed, { expandedMetadata: !expandedMetadata, updated: '2026-10-27T01:00:00Z' });
    const changed = inspectMetadata(result.bytes); assert.equal(changed.status, 'supported');
    assert.ok(changed.raw.match(/\r\n|\r|\n/g).every(value => value === newline));
    assert.equal(metadataDocument(result.bytes).contents.flow === true, expandedMetadata);
    assert.equal(result.bytes.toString().slice(changed.end), proposed);
  }
});


test('metadata round-trip verification distinguishes negative zero from zero', t => {
  const settings = { ...options, metadata: { custom: { zero: -0 } } };
  const original = createGeneratedNote(body, settings), stringify = Document.prototype.toString;
  t.mock.method(Document.prototype, 'toString', function (...args) {
    return stringify.apply(this, args).replace('zero: -0', 'zero: 0');
  });
  assert.throws(() => createGeneratedNote(body, settings), { code: 'NOTE_METADATA_INVALID' });
  assert.throws(() => preserveMetadata(original, body.replace('checked', 'verified')), { code: 'NOTE_METADATA_INVALID' });
});

test('an expanded preference converts existing flow collections while preserving their values and comments', () => {
  const original = metadata('schema_version: 1\nid: stable\ncontext: {topics: [first, second]} # Preserve topics\ntags: []');
  const result = preserveMetadata(original, body.replace('checked', 'verified'), { expandedMetadata: true });
  const parsed = metadataDocument(result.bytes);
  assert.notEqual(parsed.contents.flow, true);
  assert.notEqual(parsed.get('context', true).flow, true);
  assert.notEqual(parsed.getIn(['context', 'topics'], true).flow, true);
  assert.deepEqual(inspectMetadata(result.bytes).value, inspectMetadata(original).value);
  assert.match(result.bytes.toString(), /# Preserve topics/);
});
