/**
 * Resolves an untrusted preview link against the absolute path of the shown document.
 * Kept in sync with `M.resolve_link` in `lua/webnvim/lua/webnvim/preview.lua`; both are tested
 * against `web/tests/fixtures/preview-links.json`.
 */

const ASCII_TRIM_RE = /^[\t\n\f\r ]+|[\t\n\f\r ]+$/g;
const SCHEME_OR_PROTOCOL_REL_RE = /^[a-z][a-z0-9+.-]*:|^\/\//i;
const CONTROL_OR_BACKSLASH_RE = /[\x00-\x1f\x7f\\]/;
const MARKDOWN_LINK_EXT_RE = /\.(md|markdown)$/i;

function hasInvalidPercentEscape(value: string): boolean {
  return value.replace(/%[0-9a-fA-F]{2}/g, '').includes('%');
}

function normalizePosixAbsolute(absPath: string): string {
  const parts: string[] = [];
  for (const segment of absPath.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      parts.pop();
    } else {
      parts.push(segment);
    }
  }
  return `/${parts.join('/')}`;
}

function dirnamePosix(absPath: string): string {
  const idx = absPath.lastIndexOf('/');
  if (idx <= 0) return '/';
  return absPath.slice(0, idx);
}

export function resolvePreviewLink(from: string, href: string): string | null {
  if (typeof from !== 'string' || typeof href !== 'string') {
    return null;
  }
  const trimmed = href.replace(ASCII_TRIM_RE, '');
  let path = trimmed.split(/[?#]/, 1)[0];
  if (!path || CONTROL_OR_BACKSLASH_RE.test(path) || SCHEME_OR_PROTOCOL_REL_RE.test(path)) {
    return null;
  }
  if (hasInvalidPercentEscape(path)) {
    return null;
  }
  try {
    path = decodeURIComponent(path);
  } catch {
    return null;
  }
  if (
    !path ||
    CONTROL_OR_BACKSLASH_RE.test(path) ||
    SCHEME_OR_PROTOCOL_REL_RE.test(path) ||
    path.endsWith('/')
  ) {
    return null;
  }
  if (!path.startsWith('/')) {
    if (!from.startsWith('/')) {
      return null;
    }
    path = `${dirnamePosix(from)}/${path}`;
  }
  const normalized = normalizePosixAbsolute(path);
  return MARKDOWN_LINK_EXT_RE.test(normalized) ? normalized : null;
}
