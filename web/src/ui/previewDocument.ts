/**
 * Builds the untrusted preview document. Source markup is parsed only in inert `DOMParser`
 * documents, never in the live document.
 *
 * The frame CSP stops scripts and loads. Sanitizing is for what CSP does not stop: DNS and
 * connection hints, and navigation.
 */
import MarkdownIt from 'markdown-it';
import { FS_ROUTE_PREFIX, encodeBase64 } from '../net';

export const ESCAPE_MESSAGE = 'webnvim-preview:escape';

const MAX_ASSET_BYTES = 10 * 1024 * 1024;
const MAX_RENDER_BYTES = 25 * 1024 * 1024;

const IMAGE_TYPES = new Map([
  ['png', 'image/png'],
  ['jpg', 'image/jpeg'],
  ['jpeg', 'image/jpeg'],
  ['gif', 'image/gif'],
  ['webp', 'image/webp'],
  ['avif', 'image/avif'],
  ['bmp', 'image/bmp'],
  ['ico', 'image/x-icon'],
  ['svg', 'image/svg+xml'],
]);
const STYLE_TYPES = new Map([['css', 'text/css']]);

export type PreviewFiletype = 'markdown' | 'html';

const markdown = new MarkdownIt({ html: true });
// Source line numbers, so the preview can follow the cursor.
markdown.core.ruler.push('webnvim_source_lines', (state) => {
  for (const token of state.tokens) {
    if (token.map) token.attrSet('data-line', String(token.map[0]));
  }
});

/** The `<html>` element. A document property such as `documentElement` can be clobbered by markup. */
function parse(html: string): Element {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  return Document.prototype.querySelector.call(doc, ':root') as Element;
}

/** Removes what must not reach the frame. Returns true if it changed anything. */
function sanitize(root: ParentNode): boolean {
  let changed = false;
  const remove = (el: Element): void => {
    changed = true;
    el.remove();
  };
  // `noscript` parses differently with scripting on, which the frame has and `DOMParser` has not.
  root.querySelectorAll('base, meta[http-equiv], noscript').forEach(remove);
  root.querySelectorAll('script[type]').forEach((el) => {
    if (el.getAttribute('type')!.trim().toLowerCase() === 'speculationrules') remove(el);
  });
  root.querySelectorAll('link').forEach((el) => {
    if (el.getAttribute('rel')?.trim().toLowerCase() !== 'stylesheet') remove(el);
  });
  root.querySelectorAll('*').forEach((el) => {
    // A nested `srcdoc` is markup that this pass cannot see.
    for (const name of ['srcset', 'imagesrcset', 'srcdoc', 'shadowrootmode']) {
      // Not `el.removeAttribute`: a form control with that name replaces it.
      if (Element.prototype.hasAttribute.call(el, name)) {
        changed = true;
        Element.prototype.removeAttribute.call(el, name);
      }
    }
  });
  root.querySelectorAll('template').forEach((el) => {
    const { content } = el as HTMLTemplateElement;
    if (content && sanitize(content)) changed = true;
  });
  return changed;
}

/**
 * Splits an asset reference into path segments below the document directory, or returns null if
 * the reference is not allowed. The segments are file names, not URL parts.
 */
function assetSegments(ref: string): string[] | null {
  const isUnsafe = (s: string): boolean => /^[a-z][a-z0-9+.-]*:|^\/|[\\\x00-\x1f\x7f]/i.test(s);
  const trimmed = ref.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '');
  if (isUnsafe(trimmed)) return null;
  const path = trimmed.split(/[?#]/, 1)[0].replace(/^(\.\/)+/, '');
  let segments: string[];
  try {
    segments = path.split('/').map((segment) => decodeURIComponent(segment));
  } catch {
    return null;
  }
  const allowed = segments.every((s) => s !== '' && !s.startsWith('.') && !s.includes('/'));
  return allowed && !isUnsafe(segments.join('/')) ? segments : null;
}

/** The directory of the document, if it is an absolute path inside a host filesystem root. */
export function documentDirectory(path: string, fsRoots: readonly string[]): string | null {
  const segments = path.split('/');
  if (!path.startsWith('/') || segments.includes('..') || segments.includes('.')) return null;
  if (!fsRoots.some((root) => path.startsWith(`${root.replace(/\/+$/, '')}/`))) return null;
  return segments.slice(0, -1).join('/');
}

function fsUrl(route: 'stat' | 'read', params: Record<string, string>): string {
  return `${FS_ROUTE_PREFIX}/${route}?${new URLSearchParams(params)}`;
}

/** Reads one asset as a `data:` URL, or returns null if a rule or a limit forbids it. */
async function readAsset(
  directory: string,
  ref: string,
  types: ReadonlyMap<string, string>,
  budget: { left: number },
): Promise<string | null> {
  const segments = assetSegments(ref);
  if (!segments) return null;
  const name = segments[segments.length - 1];
  const dot = name.lastIndexOf('.');
  const type = dot < 0 ? undefined : types.get(name.slice(dot + 1).toLowerCase());
  if (!type) return null;

  let path = directory;
  let size = 0;
  for (let i = 0; i < segments.length; i += 1) {
    path += `/${segments[i]}`;
    const response = await fetch(fsUrl('stat', { path, follow: '0' }), { cache: 'no-store' });
    if (!response.ok) return null;
    const stat = (await response.json()) as { mode: number; size: number };
    // A directory, then a regular file at the end. A symlink is neither.
    const expected = i < segments.length - 1 ? 0o040000 : 0o100000;
    if ((stat.mode & 0o170000) !== expected) return null;
    size = stat.size;
  }
  const limit = Math.min(MAX_ASSET_BYTES, budget.left);
  if (size > limit) return null;

  const response = await fetch(fsUrl('read', { path, length: String(limit + 1) }), {
    cache: 'no-store',
  });
  if (!response.ok) return null;
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length > Math.min(MAX_ASSET_BYTES, budget.left)) return null;
  budget.left -= bytes.length;
  return `data:${type};base64,${encodeBase64(bytes)}`;
}

/**
 * Returns the sanitized markup: the body content for Markdown, the whole document for HTML.
 * `directory` is null when nothing can be inlined.
 */
export async function buildPreviewContent(
  filetype: PreviewFiletype,
  text: string,
  directory: string | null,
  isStale: () => boolean,
): Promise<string> {
  const wrap = (html: string): string =>
    filetype === 'markdown' ? `<!doctype html><body>${html}` : html;
  const serialize = (root: Element): string =>
    filetype === 'markdown' ? root.querySelector(':scope > body')!.innerHTML : root.outerHTML;

  const root = parse(wrap(filetype === 'markdown' ? markdown.render(text) : text));
  sanitize(root);

  if (directory !== null) {
    const budget = { left: MAX_RENDER_BYTES };
    for (const el of root.querySelectorAll('img[src], link[href]')) {
      if (isStale()) return '';
      const isImage = el.localName === 'img';
      const attribute = isImage ? 'src' : 'href';
      const url = await readAsset(
        directory,
        el.getAttribute(attribute)!,
        isImage ? IMAGE_TYPES : STYLE_TYPES,
        budget,
      ).catch(() => null);
      if (url) el.setAttribute(attribute, url);
    }
  }

  // Serializing can change how markup parses. Repeat until a parse finds nothing to remove.
  let html = serialize(root);
  for (let pass = 0; pass < 4; pass += 1) {
    const again = parse(wrap(html));
    if (!sanitize(again)) return html;
    html = serialize(again);
  }
  return '';
}

/**
 * Runs in the frame, before any source markup. It uses methods taken from the prototypes because
 * element names in the source can replace `document` properties.
 */
const BOOTSTRAP = `(() => {
const host = window.parent;
const find = Document.prototype.querySelector.bind(document);
const findAll = Document.prototype.querySelectorAll.bind(document);
const scrollToElement = (el, above) => scrollTo(scrollX, el.getBoundingClientRect().top + scrollY - above);
addEventListener('keydown', (e) => {
  if (e.key === 'Escape') host.postMessage('${ESCAPE_MESSAGE}', '*');
}, true);
addEventListener('click', (e) => {
  // An SVG link counts without an attribute: \`<set attributeName="href">\` can give it a target.
  const link = e.composedPath().find((n) => n instanceof SVGAElement ||
    ((n.localName === 'a' || n.localName === 'area') && n.hasAttribute('href')));
  if (!link) return;
  e.preventDefault();
  const href = link instanceof SVGAElement ? link.href.animVal : link.getAttribute('href');
  if (!href.startsWith('#')) return;
  let id = href.slice(1);
  try { id = decodeURIComponent(id); } catch {}
  const target = find('[id="' + CSS.escape(id) + '"], a[name="' + CSS.escape(id) + '"]');
  if (target) scrollToElement(target, 0);
}, true);
const follow = (line) => {
  let block = null;
  for (const el of findAll('[data-line]')) {
    if (Number(el.getAttribute('data-line')) < line) block = el;
  }
  if (!block) return;
  const top = block.getBoundingClientRect().top;
  if (top < 0 || top > innerHeight - 40) scrollToElement(block, innerHeight / 3);
};
addEventListener('message', async (e) => {
  if (e.source !== host) return;
  const { html, line } = e.data;
  if (typeof html === 'string') {
    const x = scrollX, y = scrollY;
    find('body').innerHTML = html;
    await Promise.allSettled(Array.from(findAll('img'), (img) => img.decode()));
    scrollTo(x, y);
  }
  if (typeof line === 'number') follow(line);
});
})();`;

const MARKDOWN_STYLE = `<style>
:root { color-scheme: dark; }
body { background: #1e1e2e; color: #cdd6f4; font: 15px/1.55 system-ui, sans-serif; margin: 0 auto; max-width: 52em; padding: 16px 24px; overflow-wrap: break-word; }
a { color: #89b4fa; }
img { max-width: 100%; }
pre, code { background: #181825; font-family: ui-monospace, monospace; }
pre { padding: 10px; overflow-x: auto; }
table { border-collapse: collapse; }
th, td { border: 1px solid #45475a; padding: 4px 8px; }
blockquote { border-left: 3px solid #45475a; margin-left: 0; padding-left: 12px; }
</style>`;

/**
 * The full `srcdoc` string. The CSP comes first, before any byte of source markup: a `<head>` in
 * the source cannot move it.
 */
export function buildSrcdoc(filetype: PreviewFiletype, content: string): string {
  const isMarkdown = filetype === 'markdown';
  const nonce = encodeBase64(crypto.getRandomValues(new Uint8Array(16)));
  const csp = [
    "default-src 'none'",
    'img-src data:',
    "style-src 'unsafe-inline' data:",
    'font-src data:',
    'media-src data:',
    "base-uri 'none'",
    "form-action 'none'",
    `script-src ${isMarkdown ? `'nonce-${nonce}'` : "'unsafe-inline'"}`,
  ].join('; ');
  return (
    '<!doctype html>' +
    `<meta http-equiv="Content-Security-Policy" content="${csp}">` +
    '<meta http-equiv="x-dns-prefetch-control" content="off">' +
    (isMarkdown ? MARKDOWN_STYLE : '') +
    `<script${isMarkdown ? ` nonce="${nonce}"` : ''}>${BOOTSTRAP}</script>` +
    (isMarkdown ? `<body>${content}` : content)
  );
}
