import path from 'node:path';

/** One lexical filename contract for settings, discovery and publication.
 * extname excludes bare .md/.markdown dotfiles; extension case folding is ASCII. */
export function isMarkdownPath(value, paths = path) {
  return typeof value === 'string' && /^\.(?:md|markdown)$/i.test(paths.extname(value));
}

export const NOTE_DIRECTORY_DEPTH = 16;
const portableLogName = value => typeof value === 'string' && value.length > 0 && value.length <= 2048 &&
  value.trim() === value && !/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(value);

/** Match the same decoded archive location in a log entry and its reviewed run.
 * The caller supplies the fixed parent traversal separately. */
export function isLogArchivePath(folder, target) {
  if (!portableLogName(folder) || !portableLogName(target) ||
      folder.length + 1 + target.length > 4096 || !isMarkdownPath(target, path.posix)) return false;
  const parts = `${folder}/${target}`.split('/');
  return parts.length <= NOTE_DIRECTORY_DEPTH + 1 && parts.every(part => part && !/[\\:*?"<>|]|[. ]$/.test(part) &&
    !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part) &&
    !/^(?:logs|\.git|\.hg|\.svn|\.trash|\.trashes|\$recycle\.bin)$/i.test(part));
}

const encodedSegment = value => encodeURIComponent(value).replace(/[!'()*]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
export const encodedLogPath = value => value.split('/').map(encodedSegment).join('/');

// A single literal current-directory component marks the start of the
// historical target without changing the resolved file or the event marker.
export const logArchiveHref = (folder, target) => `../../${encodedLogPath(folder)}/./${encodedLogPath(target)}`;

export function parseLogArchiveHref(href) {
  if (!href.startsWith('../../')) return null;
  const parts = href.slice(6).split('/./');
  if (parts.length !== 2) return null;
  try {
    const [folder, target] = parts.map(decodeURIComponent);
    if (!isLogArchivePath(folder, target) || logArchiveHref(folder, target) !== href) return null;
    return { target, archivePath: `${folder}/${target}` };
  } catch { return null; }
}
