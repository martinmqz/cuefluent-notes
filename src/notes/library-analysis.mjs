import { hash } from 'node:crypto';
import path from 'node:path';
import { isMarkdownPath } from '../core/note-path.mjs';
import { inspectNoteDetails } from './doctor.mjs';
import { decodeEntities, headingSlug, htmlParts } from './markdown.mjs';
import { lineStarts } from './metadata.mjs';

// Keep analysis internal. In particular, a reference can name a private file
// or URL. The public report describes matches against authorized paths only.
const fileHint = /(?:^|[\s([{"'`])([^\s()[\]{}"'`<>]+\.(?:md|markdown))(?=$|[#\s)\]}"'`.,;:!?])/giu;
const identifier = /(?<![\p{L}\p{N}_])(?:[A-Z][A-Z0-9]{0,15}-\d{1,14}|[A-Z]{2,10}\d{5,14}|(?:PR |#)\d{1,14}|\d{5,14})(?![\p{L}\p{N}_])/giu;
const referenceLimit = 4096;
const idLimit = 1024;

/** Only Markdown headings receive portable anchors. The reader uses the
 * rendered inline text, including image alt text, and one sequence of slugs
 * for the whole document, even when a literal suffix is already taken. */
function visibleInline(children) {
  return children.map(child => {
    if (['text', 'code_inline'].includes(child.type)) return child.content;
    if (child.type === 'image') return visibleInline(child.children ?? []);
    return ['softbreak', 'hardbreak'].includes(child.type) ? ' ' : '';
  }).join('').replace(/\s+/gu, ' ').trim();
}

function headingIndex() {
  const seen = new Set(), counts = new Map();
  return heading => {
    const base = headingSlug(heading);
    let number = counts.get(base) ?? 0;
    let key = number ? `${base}-${number}` : base;
    while (seen.has(key)) key = `${base}-${++number}`;
    counts.set(base, number + 1);
    if (key) seen.add(key);
    return key;
  };
}

/** Shared parse with the note checker. No file lookups, rendered HTML or
 * interpretation of unknown headers. Every reference occurrence is kept,
 * including repeated targets of log entries and reference-style links. */
export function analyzeLibraryNote(bytes) {
  const { health, source, syntax, metadata, validation } = inspectNoteDetails(bytes);
  const header = metadata?.status === 'supported' ? metadata.value : null;
  const result = { health, title: null, sections: [], ids: [], references: [], gaps: [], searchText: '',
    created: header?.created ?? null, updated: header?.updated ?? null, log: header?.type === 'log' };
  for (const { code } of health.findings) {
    if (['note-unreadable', 'metadata-invalid', 'metadata-unsupported', 'note-invalid'].includes(code)) result.gaps.push(code);
  }
  // A malformed header may have an ambiguous end. Do not show any of its text.
  if (!syntax) return result;
  if (health.status === 'invalid') {
    result.health = { ...health, aliases: [], findings: health.findings.map(item => ({ ...item, items: [] })) };
    return result;
  }
  for (const [sourceIndex, item] of (header?.sources ?? []).entries()) {
    if (item.type === 'document') result.references.push({ kind: 'source', value: item.ref, sourceIndex });
  }
  // Raw-text HTML can span blocks and inline tokens. Do not turn hidden
  // markup in an unsafe document into apparent answers or dependencies.
  if (validation.diagnostics.some(item => ['unsafe-html', 'unclosed-html-block', 'source-line-limit', 'document-source-limit', 'section-limit'].includes(item.code))) {
    result.health = { ...health, aliases: [] };
    return result;
  }

  const tokens = syntax.env.sourceTokens ?? syntax.tokens;
  const starts = lineStarts(source), nextSlug = headingIndex(), text = [];
  let section = null, parent = '', comparable = false, limitReached = false;
  // A repeated reference definition can expand to far more than the source.
  let remaining = 2 * 1024 * 1024;
  function reference(kind, value, line) {
    if (limitReached) return;
    if (result.references.length >= referenceLimit || value.length > remaining) {
      result.gaps.push('reference-limit'); limitReached = true; return;
    }
    remaining -= value.length;
    result.references.push({ kind, value, line });
  }
  function hints(content, line) {
    if (inLink || limitReached) return;
    for (const match of content.matchAll(fileHint)) reference('hint', match[1], line);
  }
  function finish(end) {
    // Include the heading, dates, aliases and all authored Markdown. A section
    // that depends on definitions outside itself cannot prove an exact repeat.
    if (!section || !comparable) return;
    const start = starts[section.line - 1];
    while (end > start && ['\r', '\n'].includes(source[end - 1])) end--;
    section.fingerprint = hash('sha256', source.slice(start, end).replace(/\r\n?/g, '\n'));
  }
  let inLink = false, inFootnote = false, line = 1;
  for (const [index, token] of tokens.entries()) {
    if (token.map) line = token.map[0] + 1;
    if (token.type === 'footnote_reference_open') inFootnote = true;
    if (token.type === 'footnote_reference_close') inFootnote = false;
    if (token.type === 'heading_open') {
      const heading = visibleInline(tokens[index + 1].children ?? []), slug = nextSlug(heading);
      if (token.level === 0 && (token.tag === 'h1' || token.tag === 'h2')) {
        finish(starts[line - 1]);
        if (token.tag === 'h1') {
          result.title ??= heading;
          parent = slug;
          section = null;
        } else {
          section = { heading, line, fingerprint: null, anchors: [slug, parent].filter(Boolean) };
          result.sections.push(section);
          parent = '';
          comparable = validation.valid;
        }
      } else if (slug && section && !inFootnote) section.anchors.push(slug);
    }
    if (token.type === 'code_block' || token.type === 'fence') text.push(token.content);
    if (token.type === 'inline') text.push(visibleInline(token.children ?? []));
    if (token.type !== 'inline' && token.type !== 'html_block') continue;
    for (const child of token.children ?? [token]) {
      if (child.meta?.label || child.type === 'footnote_ref') comparable = false;
      if (child.type === 'link_open') {
        reference('link', child.attrGet('href'), line); inLink = true;
      } else if (child.type === 'link_close') inLink = false;
      else if (child.type === 'image') reference('image', child.attrGet('src'), line);
      else if (child.type === 'text' || child.type === 'code_inline') hints(child.content, line);
      else if (child.type === 'html_block' || child.type === 'html_inline') {
        for (const part of htmlParts(child.content)) {
          if (part.text?.trim()) {
            const prose = decodeEntities(part.text);
            text.push(prose); hints(prose, line);
          }
          if (!part.tag) continue;
          if (/^<a\b/i.test(part.tag)) inLink = true;
          if (/^<\/a\b/i.test(part.tag)) inLink = false;
          for (const { name, value } of part.attributes) {
            if (name === 'href' && /^<a\b/i.test(part.tag)) reference('link', decodeEntities(value), line);
            if (name === 'src' && /^<img\b/i.test(part.tag)) reference('image', decodeEntities(value), line);
          }
        }
      }
    }
  }
  finish(source.length);
  for (const { alias } of health.aliases) text.push(alias);
  result.searchText = text.join(' ');
  const ids = new Set();
  for (const [value] of result.searchText.matchAll(identifier)) {
    if (ids.size === idLimit && !ids.has(value)) { result.gaps.push('id-limit'); break; }
    ids.add(value);
  }
  result.ids = [...ids];
  return result;
}

/** Derive a candidate within the authorized destination without touching any
 * path. Only exact spelling in the inspected inventory can confirm a target.
 * Decode each component once, as Cuefluent's relativeNoteReference does. */
export function resolveLibraryReference(from, { kind, value }) {
  const unresolved = { kind: 'unresolved' };
  if (kind === 'hint' || !value || value.length > 32768 || value !== value.trim()) return unresolved;
  if (/^(?:https?:\/\/|mailto:)/i.test(value)) return { kind: 'external' };
  if (/^(?:[\/~]|file:)/i.test(value)) return unresolved;
  if (kind === 'source' && !/[\\/.#?%:]/.test(value)) return { kind: 'external' };
  const split = value.indexOf('#'), file = split === -1 ? value : value.slice(0, split);
  if (file.includes('?')) return unresolved;
  try {
    const fragment = split < 0 ? null : decodeURIComponent(value.slice(split + 1)) || null;
    if (!file) return kind === 'link' && fragment ? { kind: 'note', target: from, fragment } : unresolved;
    const parts = from.split('/').slice(0, -1);
    for (const raw of file.split('/')) {
      const part = decodeURIComponent(raw);
      if (!part || /[\\/:\p{Cc}\p{Cs}]/u.test(part) || (raw !== part && (part === '.' || part === '..'))) return unresolved;
      if (part === '.') continue;
      if (part === '..') { if (!parts.pop()) return unresolved; }
      else parts.push(part);
    }
    if (/(?:^|\/)\.{1,2}$/.test(file)) return unresolved;
    const target = parts.join('/');
    if (isMarkdownPath(target, path.posix)) return kind === 'image' ? unresolved : { kind: 'note', target, fragment };
    if (kind !== 'image' && !path.posix.extname(target)) return unresolved;
    return { kind: 'attachment', target, fragment };
  } catch { return unresolved; }
}

const anchorIndexes = new WeakMap();
export function librarySectionForFragment({ sections }, fragment) {
  if (fragment === null) return sections[0] ?? null;
  if (!anchorIndexes.has(sections)) {
    const index = new Map();
    for (const section of sections) for (const slug of section.anchors) index.set(slug, section);
    anchorIndexes.set(sections, index);
  }
  return anchorIndexes.get(sections).get(fragment) ?? null;
}
