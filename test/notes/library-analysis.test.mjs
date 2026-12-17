import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeLibraryNote, librarySectionForFragment, resolveLibraryReference } from '../../src/notes/library-analysis.mjs';
import { inspectNoteHealth } from '../../src/notes/doctor.mjs';
import { createGeneratedNote, preserveMetadata } from '../../src/notes/metadata.mjs';
import { NOTE_PROFILE } from '../../src/notes/profile.mjs';

const options = { now: '2026-11-02T11:12:13Z', id: 'synthetic', skillVersion: '0.25.1' };
const body = '# *Field* guide\n\n## Verification\n<!-- aliases: historic PR 4567, release status for INC000123 -->\nReviewed **APP**-31, #4567 and 123456.\n';
const resolve = (value, kind = 'link') => resolveLibraryReference('meetings/source.md', { kind, value });

test('library inventory indexes visible headings, prose and search aliases separately from source metadata', () => {
  const plain = analyzeLibraryNote(body);
  assert.deepEqual(plain.health, inspectNoteHealth(body));
  assert.deepEqual(plain.gaps, []);
  assert.equal(plain.title, 'Field guide');
  assert.equal(plain.created, null);
  assert.equal(plain.updated, null);
  assert.deepEqual(plain.ids, ['APP-31', '#4567', '123456', 'PR 4567', 'INC000123']);
  assert.match(plain.searchText, /Reviewed APP-31/);
  assert.match(plain.searchText, /release status for INC000123/);
  const sources = Array.from({ length: NOTE_PROFILE.metadataItems }, (_, i) => ({ type: 'document', ref: `Transcript ${i}` }));
  const original = createGeneratedNote(body, { ...options, metadata: { sources } });
  const updated = '2026-11-10T11:12:13Z';
  const note = analyzeLibraryNote(preserveMetadata(original, body, { ...options, updated,
    sources: [{ type: 'document', ref: '../tasks/decision.md#later', locator: 'private 666666', version: '701991' }] }).bytes);
  assert.equal(note.created, options.now); assert.equal(note.updated, updated);
  assert.equal(note.references.length, NOTE_PROFILE.metadataItems + 1);
  assert.deepEqual(note.references.at(-1), { kind: 'source', value: '../tasks/decision.md#later', sourceIndex: 128 });
  assert.deepEqual(resolveLibraryReference('briefs/one.md', note.references.at(-1)), { kind: 'note', target: 'tasks/decision.md', fragment: 'later' });
  assert.equal(note.searchText, plain.searchText);
  assert.deepEqual(note.ids, plain.ids);
  assert.doesNotMatch(JSON.stringify(note), /private 666666|701991/);
});

test('exact section matches preserve conflicting dates, owners, wording and out-of-section dependencies', () => {
  const text = '# Topic\n\n## Decision\nTested by A on 2026-12-01.\n\n## Other\nDifferent.\n';
  const first = value => analyzeLibraryNote(value).sections[0].fingerprint;
  const key = first(text);
  assert.ok(key);
  assert.equal(key, first(text.replace('Different.', 'Unrelated change.').replaceAll('\n', '\r\n')));
  assert.notEqual(key, first(text.replace('by A', 'by B')));
  assert.notEqual(key, first(text.replace('12-01', '12-02')));
  assert.notEqual(key, first(text.replace('Tested', 'Not tested')));
  assert.equal(first('# A\n## Empty\n<!-- aliases: here -->\n'), null);
  assert.equal(first('# A\n## Decision\nSee [status][key].\n## Other\nSource.\n\n[key]: one.md\n'), null);
  assert.equal(first('# A\n## Decision\nSee status.[^key]\n\n[^key]: Source.\n'), null);
});

test('reader fragments use the first section for H1, exact slugs for nested headings and globally unique suffixes', () => {
  const note = analyzeLibraryNote('# *Guide* ![Kit](icon.png)\n## How **to**\nA.\n### Café\nE.\n### Cafe-1\nF.\n### Café\nG.\n## Second\nB.\n> #### Café\n> Q.\n\n<div id="local">Text</div>\n\n# Appendix\n## Steps\nLast.\n');
  const [first, second, last] = note.sections;
  assert.equal(first.line, 2); assert.equal(first.heading, 'How to');
  for (const key of [null, 'how-to', 'guide-kit', 'cafe', 'cafe-1', 'cafe-2'])
    assert.equal(librarySectionForFragment(note, key), first, key);
  assert.equal(librarySectionForFragment(note, 'cafe-3'), second);
  assert.equal(librarySectionForFragment(note, 'appendix'), last);
  for (const key of ['Café', 'How-to', 'How to', 'local', 'missing']) assert.equal(librarySectionForFragment(note, key), null, key);
});

test('relative links use the referring folder, decode components once, and never fall back to a basename', () => {
  assert.deepEqual(resolve('../tasks/Plan%20%231.MARKDOWN#%63af%C3%A9'), { kind: 'note', target: 'tasks/Plan #1.MARKDOWN', fragment: 'café' });
  assert.deepEqual(resolve('./A%252FB.md'), { kind: 'note', target: 'meetings/A%2FB.md', fragment: null });
  assert.deepEqual(resolve('#steps'), { kind: 'note', target: 'meetings/source.md', fragment: 'steps' });
  assert.deepEqual(resolve('Project.md'), { kind: 'note', target: 'meetings/Project.md', fragment: null });
  assert.deepEqual(resolve('../figures/A%20B.png', 'image'), { kind: 'attachment', target: 'figures/A B.png', fragment: null });
  assert.deepEqual(resolve('../figures/guide.pdf'), { kind: 'attachment', target: 'figures/guide.pdf', fragment: null });
  assert.deepEqual(resolve('Transcript for design review', 'source'), { kind: 'external' });
  assert.deepEqual(resolve('https://example.invalid/doc.md'), { kind: 'external' });
  assert.deepEqual(resolve('Project.md', 'hint'), { kind: 'unresolved' });
  for (const value of ['../../outside.md', '/root.md', 'file:///system.md', 'D:/plans.md', '//remote/a.md', '~/private.md',
    'dir//file.md', 'file.md?e=1', '../.md', 'encoded%2fsub.md', 'x%5cy.md', 'bad%00.md', '%2E%2E/injected.md',
    '.%2e/file.md', 'b.md#%xy', 'bad%ZZ.md', 'directory.md/.', 'directory.md/a/..'])
    assert.deepEqual(resolve(value), { kind: 'unresolved' }, value);
});

test('descriptive citations can contain punctuation without becoming local dependencies', () => {
  for (const value of ['Book: C: A Reference Manual', 'Review #42', 'Transcript, vol. 2', 'Ready? 80% complete', 'Notes (v1.2)'])
    assert.deepEqual(resolve(value, 'source'), { kind: 'external' }, value);
  assert.deepEqual(resolve('Plan v1.2.md#status', 'source'), { kind: 'note', target: 'meetings/Plan v1.2.md', fragment: 'status' });
  assert.deepEqual(resolve('Diagram%2Esvg', 'source'), { kind: 'attachment', target: 'meetings/Diagram.svg', fragment: null });
  for (const value of ['../../outside.md', 'C:legacy', 'file:///guide.md', 'bad%2Fpath.md', 'bad.md?query', './no-extension', '#fragment'])
    assert.deepEqual(resolve(value, 'source'), { kind: 'unresolved' }, value);
  assert.deepEqual(resolve('Book: C: A Reference Manual'), { kind: 'unresolved' });
});

test('multiline paragraphs locate each reference at its use, including after wrapped markup', () => {
  const lines = ['# Field guide', '', '## Results', '', '[One](one.md)', '[Two][ref]  ', '![Chart](map.png)',
    'See hint.md and [again][ref]', 'Text <span', 'title="details">inside.md</span> [end](end.md)',
    '![two', 'lines](photo.jpg) after.md', '[wrapped](', 'next.md', ') [last](last.md)', '', '[ref]: two.md'];
  for (const newline of ['\n', '\r\n', '\r']) {
    const { references } = analyzeLibraryNote(lines.join(newline));
    assert.deepEqual(references.map(({ value, line }) => [value, line]), [
      ['one.md', 5], ['two.md', 6], ['map.png', 7], ['hint.md', 8], ['two.md', 8], ['inside.md', 10],
      ['end.md', 10], ['photo.jpg', 11], ['after.md', 12], ['next.md', 13], ['last.md', 15],
    ]);
  }
});

test('code hints keep their own lines when a code span folds whitespace', () => {
  const text = '# Title\n## Details\nSee `one.md\ntwo.md` and `\nthree.md ` [end](end.md).';
  assert.deepEqual(analyzeLibraryNote(text).references.map(({ value, line }) => [value, line]),
    [['one.md', 3], ['two.md', 4], ['three.md', 5], ['end.md', 5]]);
});

test('HTML references and prose use physical source lines even across comments, attributes and entities', () => {
  const lines = ['# Field guide', '## Results', '<div>', 'One.md', 'Two.md &#10; Same.md', '<!--', 'ignore.md -->',
    '<a href="target.md">skip.md</a>', '<img', '  src="photo.png">', 'Last.md', '</div>'];
  const { references } = analyzeLibraryNote(lines.join('\r\n'));
  assert.deepEqual(references.map(({ kind, value, line }) => [kind, value, line]), [
    ['hint', 'One.md', 4], ['hint', 'Two.md', 5], ['hint', 'Same.md', 5],
    ['link', 'target.md', 8], ['image', 'photo.png', 10], ['hint', 'Last.md', 11],
  ]);
});

test('link occurrences, images and prose hints stay distinct; no hidden comment or code example is a link', () => {
  const text = '# Activity\n## Results\n- [Report.md](../docs/Report.md)\n- [Again][same]\n\n[same]: ../docs/Report.md\n\n' +
    'See Old.md or tasks/new.markdown. ![Alt](photo.png)\n\n<a href="more.md">more.md</a> <img src="icon.svg">\n\n' +
    '<!-- [hidden](secret.md) -->\n\n```md\n[ignored](test.md)\n```\n';
  const analysis = analyzeLibraryNote(text);
  assert.deepEqual(analysis.references.map(({ kind, value }) => [kind, value]), [
    ['link', '../docs/Report.md'], ['link', '../docs/Report.md'], ['hint', 'Old.md'], ['hint', 'tasks/new.markdown'],
    ['image', 'photo.png'], ['link', 'more.md'], ['image', 'icon.svg'],
  ]);
  assert.deepEqual(analysis.references.slice(0, 2).map(item => item.line), [3, 4]);
  assert.doesNotMatch(analysis.searchText, /secret|hidden|docs\/Report/);
});

test('unsafe raw HTML cannot manufacture work IDs, aliases or link evidence', () => {
  for (const tag of ['script', 'style', 'textarea', 'title']) {
    const raw = `<${tag}>APP-999 <a href="guide.md">open</a></${tag}>`;
    for (const input of [raw, 'Before ' + raw + ' after']) {
      const analysis = analyzeLibraryNote('# Example\n\n## Check\n\n' + input);
      assert.ok(analysis.gaps.includes('note-invalid'));
      assert.deepEqual(analysis.references, []);
      assert.deepEqual(analysis.ids, []);
      assert.doesNotMatch(analysis.searchText, /APP-999/);
    }
  }
});

test('malformed and unknown headers, invalid encodings and oversized input never supply trusted review fields', () => {
  for (const [status, metadata] of [
    ['invalid', 'schema_version: 1\nid: [secret\n# secret 987654\n## Trouble'],
    ['unsupported', 'schema_version: 99\nid: secret\nsources: {future: secret}\nupdated: secret'],
  ]) {
    const report = analyzeLibraryNote(`<!-- cuefluent\n${metadata}\n-->\n${body}`);
    assert.equal(report.health.status, status);
    assert.ok(report.gaps.includes(`metadata-${status}`));
    assert.equal(report.created, null); assert.equal(report.updated, null);
    assert.deepEqual(report.references, []);
    assert.doesNotMatch(JSON.stringify(report), /secret|987654|Trouble/);
  }
  for (const bytes of [Buffer.from([0xff]), Buffer.alloc(NOTE_PROFILE.fileBytes + 1)]) {
    const report = analyzeLibraryNote(bytes);
    assert.equal(report.health.status, 'unreadable');
    assert.deepEqual(report.gaps, ['note-unreadable']);
    assert.deepEqual(report.sections, []);
  }
});

test('expanded references and ID hints report exhausted bounds explicitly', () => {
  const many = analyzeLibraryNote('# Links\n## Report\n' + '[a](a.md) '.repeat(4097));
  assert.equal(many.references.length, 4096);
  assert.ok(many.gaps.includes('reference-limit'));
  const expanded = analyzeLibraryNote('# Links\n## Report\n' + '[a][x] '.repeat(96) + '\n\n[x]: ' + 'b'.repeat(30_000) + '.md\n');
  assert.ok(expanded.references.length > 0 && expanded.references.length < 96);
  assert.ok(expanded.gaps.includes('reference-limit'));
  const ids = analyzeLibraryNote('# Work\n## Results\n' + Array.from({ length: 1025 }, (_, i) => `#${i}`).join(' '));
  assert.equal(ids.ids.length, 1024);
  assert.ok(ids.gaps.includes('id-limit'));
});
