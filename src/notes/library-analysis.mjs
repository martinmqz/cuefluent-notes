import { hash } from 'node:crypto';
import path from 'node:path';
import { isMarkdownPath, parseLogArchiveHref } from '../core/note-path.mjs';
import { inspectNoteDetails } from './doctor.mjs';
import { decodeEntities, headingSlug, htmlParts, matchAliasComment } from './markdown.mjs';
import { isLocalSourceReference, lineStarts } from './metadata.mjs';

// Keep analysis internal. In particular, a reference can name a private file
// or URL. The public report describes matches against authorized paths only.
const fileHint = /(?:^|[\s([{"'`])([^\s()[\]{}"'`<>]+\.(?:md|markdown))(?=$|[#\s)\]}"'`.,;:!?])/giu;
const identifier = /(?<![\p{L}\p{N}_])(?:[A-Z][A-Z0-9]{0,15}-\d{1,14}|[A-Z]{2,10}\d{5,14}|(?:PR |#)\d{1,14}|\d{5,14})(?![\p{L}\p{N}_])/giu;
const referenceLimit = 4096;
const idLimit = 1024;

// Inline tokens and HTML parts arrive in source order. Walk each normalized
// block once, counting physical breaks before decoding any HTML entities.
function sourceLines(content, first) {
  let line = first, next = content.indexOf('\n');
  return offset => {
    while (next !== -1 && next < offset) {
      line++;
      next = content.indexOf('\n', next + 1);
    }
    return line;
  };
}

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
  const inlineOffsets = new WeakMap();
  const { health, source, visible, syntax, metadata, validation } = inspectNoteDetails(bytes, { inlineOffsets });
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

  // A citation without a fragment covers all authored Markdown, including
  // later sections and reference definitions. Keep the digest internal.
  result.documentAnswer = hash('sha256', visible.replace(/\r\n?/g, '\n'));
  const tokens = syntax.env.sourceTokens ?? syntax.tokens;
  const starts = lineStarts(source), nextSlug = headingIndex(), text = [];
  let section = null, parent = '', topic = '', bodyStart = 0, comparable = false, limitReached = false;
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
  function hints(content, line, position) {
    if (inLink || limitReached) return;
    for (const match of content.matchAll(fileHint)) {
      const start = match.index + match[0].length - match[1].length;
      reference('hint', match[1], position ? position(start) : line);
      if (limitReached) break;
    }
  }
  function finish(end) {
    // Include the heading, dates, aliases and all authored Markdown. A section
    // that depends on definitions outside itself cannot prove an exact repeat.
    if (!section || !comparable) return;
    const start = starts[section.line - 1];
    while (end > start && ['\r', '\n'].includes(source[end - 1])) end--;
    section.fingerprint = hash('sha256', source.slice(start, end).replace(/\r\n?/g, '\n'));
    // Preserve table cells, strikethroughs and other meaningful structure.
    // Omit just the heading, leading blank lines and active alias directive.
    while (bodyStart < end && ['\r', '\n'].includes(source[bodyStart])) bodyStart++;
    section.answer = hash('sha256', source.slice(bodyStart, end).replace(/\r\n?/g, '\n'));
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
          topic = heading;
          parent = slug;
          section = null;
        } else {
          // The H1 stays active for all child paths. Only its first H2
          // receives the parent's navigable fragment.
          const validated = validation.sections[result.sections.length];
          section = { topic, heading, line, aliases: validated?.aliasOccurrences ?? [],
            fingerprint: null, answer: null, anchors: [slug, parent].filter(Boolean) };
          bodyStart = starts[token.map[1]] ?? source.length;
          result.sections.push(section);
          parent = '';
          comparable = validation.valid;
        }
      } else if (slug && section && !inFootnote) section.anchors.push(slug);
    }
    if (section && token.type === 'html_block' && token.level === 0 && token.map && matchAliasComment(token.content))
      bodyStart = starts[token.map[1]] ?? source.length;
    if (token.type === 'code_block' || token.type === 'fence') text.push(token.content);
    if (token.type === 'inline') text.push(visibleInline(token.children ?? []));
    if (token.type !== 'inline' && token.type !== 'html_block') continue;
    const lineAt = sourceLines(token.content, line);
    for (const child of token.children ?? [token]) {
      const offset = inlineOffsets.get(child) ?? 0;
      const childLine = lineAt(offset);
      if (child.meta?.label || child.type === 'footnote_ref') comparable = false;
      if (child.type === 'link_open') {
        reference('link', child.attrGet('href'), childLine); inLink = true;
      } else if (child.type === 'link_close') inLink = false;
      else if (child.type === 'image') reference('image', child.attrGet('src'), childLine);
      else if (child.type === 'text') hints(child.content, childLine);
      else if (child.type === 'code_inline') {
        // CommonMark folds each break into one space and can trim one
        // padding space from both ends. Locate the matching closing run.
        const start = offset + child.markup.length;
        const padding = token.content.startsWith(child.markup, start + child.content.length) ? 0 : 1;
        hints(child.content, childLine, index => lineAt(start + padding + index));
      } else if (child.type === 'html_block' || child.type === 'html_inline') {
        const htmlLine = sourceLines(child.content, childLine);
        for (const part of htmlParts(child.content)) {
          if (part.text?.trim()) {
            const first = htmlLine(part.offset);
            const lines = part.text.split('\n').map(decodeEntities);
            text.push(lines.join('\n'));
            for (const [i, prose] of lines.entries()) hints(prose, first + i);
          }
          if (!part.tag) continue;
          if (/^<a\b/i.test(part.tag)) inLink = true;
          if (/^<\/a\b/i.test(part.tag)) inLink = false;
          for (const { name, value, offset } of part.attributes) {
            if (name === 'href' && /^<a\b/i.test(part.tag)) reference('link', decodeEntities(value), htmlLine(offset));
            if (name === 'src' && /^<img\b/i.test(part.tag)) reference('image', decodeEntities(value), htmlLine(offset));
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

// Archive checks disclose only the requested index and match status. Never
// turn the archive into a set of ordinary targets or return its headings.
function archiveCheck(entry, kind, fragment) {
  if (entry.status === 'missing') return { status: 'unresolved', reason: 'missing-target' };
  if (entry.status !== 'read') return { status: 'unchecked', reason: 'unavailable' };
  if (!fragment && kind === 'source') return { status: 'resolved' };
  if (librarySectionForFragment(entry.analysis, fragment)) return { status: 'resolved' };
  return fragment ? { status: 'unresolved', reason: 'missing-heading' } : { status: 'unchecked', reason: 'unavailable' };
}

/** Derive a candidate without touching any path. Only exact spelling in the
 * inspected inventory can confirm a target. Decode each component once, as
 * Cuefluent's relativeNoteReference does. */
export function resolveLibraryReference(from, { kind, value }, archive) {
  const unresolved = { kind: 'unresolved' };
  if (kind === 'hint' || !value || value.length > 32768 || value !== value.trim()) return unresolved;
  if (/^(?:https?:\/\/|mailto:)/i.test(value)) return { kind: 'external' };
  if (isLocalSourceReference(value)) return unresolved;
  const split = value.indexOf('#'), file = split === -1 ? value : value.slice(0, split);
  // A document ref may just describe supplied material. Only path syntax,
  // an encoded component or a filename suffix suggests a local dependency.
  if (kind === 'source' && file && !/[\\/]|%[\da-f]{2}|^\.\.?$|\.[\p{L}\p{N}_+-]+$/iu.test(file.split('?', 1)[0]))
    return { kind: 'external' };
  if (file.includes('?')) return unresolved;
  try {
    const fragment = split < 0 ? null : decodeURIComponent(value.slice(split + 1)) || null;
    if (!file) return kind === 'link' && fragment ? { kind: 'note', target: from, fragment } : unresolved;
    const parts = from.split('/').slice(0, -1);
    // A sibling reference must climb straight to the destination's parent.
    // No intermediate descent, encoded traversal or extra ascent is allowed.
    const prefix = archive && (kind === 'link' || kind === 'source') ? '../'.repeat(parts.length + 1) : '';
    const sibling = prefix.length > 0 && file.startsWith(prefix);
    if (sibling) parts.length = 0;
    // Only canonical annual log links can carry a literal /./ boundary.
    // Keep all other sibling links subject to the ordinary traversal rules.
    const redirected = sibling && kind === 'link' && /^logs\/[1-9]\d{3}\.md$/.test(from) && parseLogArchiveHref(value);
    for (const raw of (sibling ? file.slice(prefix.length) : file).split('/')) {
      if (redirected && raw === '.') continue;
      const part = decodeURIComponent(raw);
      if (!part || /[\\/:\p{Cc}\p{Cs}]/u.test(part)) return unresolved;
      if ((sibling || raw !== part) && (part === '.' || part === '..')) return unresolved;
      if (part === '.') continue;
      if (part === '..') { if (!parts.pop()) return unresolved; }
      else parts.push(part);
    }
    if (/(?:^|\/)\.{1,2}$/.test(file)) return unresolved;
    const target = parts.join('/');
    if (sibling) {
      const entry = isMarkdownPath(target, path.posix) && archive.get(target);
      return entry ? { kind: 'archive', archiveIndex: entry.index, check: archiveCheck(entry, kind, fragment) } : unresolved;
    }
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
