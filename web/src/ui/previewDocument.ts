/**
 * Builds the untrusted preview document. Source markup is parsed only in inert `DOMParser`
 * documents, never in the live document.
 *
 * The frame CSP stops scripts and loads. Sanitizing is for what CSP does not stop: DNS and
 * connection hints, and navigation.
 */
import markdownItKatex from '@vscode/markdown-it-katex';
import katexCss from 'katex/dist/katex.min.css?raw';
import MarkdownIt from 'markdown-it';
import { encodeBase64 } from '../net/base64';
import { FS_ROUTE_PREFIX, type PreviewColors } from '../net/protocol';

export interface PreviewAssetReader {
  stat(path: string, follow: boolean): Promise<{ mode: number; size: number } | null>;
  read(path: string, limit: number): Promise<Uint8Array | null>;
}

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

const markdown = new MarkdownIt({ html: true });
// KaTeX runs here, in the parent. Its output is sanitized like all other markup.
markdown.use(markdownItKatex, { throwOnError: false, trust: false, maxSize: 50 });
// YAML frontmatter, shown as text.
markdown.block.ruler.before('table', 'webnvim_frontmatter', (state, start, end, silent) => {
  const line = (n: number): string => state.src.slice(state.bMarks[n], state.eMarks[n]).trimEnd();
  if (start !== 0 || state.level !== 0 || line(0) !== '---') return false;
  let close = 1;
  while (close < end && line(close) !== '---' && line(close) !== '...') close += 1;
  if (close === end) return false;
  if (silent) return true;
  const token = state.push('code_block', 'code', 0);
  token.content = state.getLines(1, close, 0, true);
  token.map = [0, close + 1];
  token.attrSet('class', 'frontmatter');
  state.line = close + 1;
  return true;
});
function slugifyHeading(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

// Heading `id` slugs, so `#heading` links scroll inside the frame.
markdown.core.ruler.push('webnvim_heading_ids', (state) => {
  const used = new Set<string>();
  for (const token of state.tokens) {
    if (token.type === 'heading_open') {
      const existing = token.attrGet('id');
      if (existing) used.add(existing);
    }
  }
  for (let i = 0; i < state.tokens.length; i += 1) {
    const token = state.tokens[i];
    if (token.type !== 'heading_open' || token.attrGet('id')) continue;
    const inline = state.tokens[i + 1];
    if (!inline || inline.type !== 'inline' || !inline.children) continue;
    let text = '';
    for (const child of inline.children) {
      if (child.type === 'text' || child.type === 'code_inline') {
        text += child.content;
      }
    }
    const base = slugifyHeading(text);
    if (!base) continue;
    let slug = base;
    let suffix = 1;
    while (used.has(slug)) {
      slug = `${base}-${suffix}`;
      suffix += 1;
    }
    used.add(slug);
    token.attrSet('id', slug);
  }
});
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

/** The directory of the document, if its path is absolute and has no `.` or `..`. */
export function documentDirectory(path: string): string | null {
  const segments = path.split('/');
  if (!path.startsWith('/') || segments.includes('..') || segments.includes('.')) return null;
  return segments.slice(0, -1).join('/');
}

function fsUrl(route: 'stat' | 'read', params: Record<string, string>): string {
  return `${FS_ROUTE_PREFIX}/${route}?${new URLSearchParams(params)}`;
}

const defaultAssetReader: PreviewAssetReader = {
  async stat(path: string, follow: boolean): Promise<{ mode: number; size: number } | null> {
    const response = await fetch(fsUrl('stat', { path, follow: follow ? '1' : '0' }), {
      cache: 'no-store',
    });
    if (!response.ok) return null;
    return (await response.json()) as { mode: number; size: number };
  },
  async read(path: string, limit: number): Promise<Uint8Array | null> {
    const response = await fetch(fsUrl('read', { path, length: String(limit) }), {
      cache: 'no-store',
    });
    if (!response.ok) return null;
    return new Uint8Array(await response.arrayBuffer());
  },
};

/** Reads one asset as a `data:` URL, or returns null if a rule or a limit forbids it. */
async function readAsset(
  directory: string,
  ref: string,
  types: ReadonlyMap<string, string>,
  budget: { left: number },
  assetReader: PreviewAssetReader,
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
    const stat = await assetReader.stat(path, false);
    if (!stat) return null;
    // A directory, then a regular file at the end. A symlink is neither.
    const expected = i < segments.length - 1 ? 0o040000 : 0o100000;
    if ((stat.mode & 0o170000) !== expected) return null;
    size = stat.size;
  }
  const limit = Math.min(MAX_ASSET_BYTES, budget.left);
  if (size > limit) return null;

  const bytes = await assetReader.read(path, limit + 1);
  if (!bytes || bytes.length > Math.min(MAX_ASSET_BYTES, budget.left)) return null;
  budget.left -= bytes.length;
  return `data:${type};base64,${encodeBase64(bytes)}`;
}

/**
 * Returns the sanitized body content for the Markdown source.
 * `directory` is null when nothing can be inlined.
 */
export async function buildPreviewContent(
  text: string,
  directory: string | null,
  isStale: () => boolean,
  assetReader: PreviewAssetReader = defaultAssetReader,
): Promise<string> {
  const wrap = (html: string): string => `<!doctype html><body>${html}`;
  const serialize = (root: Element): string => root.querySelector(':scope > body')!.innerHTML;

  const root = parse(wrap(markdown.render(text)));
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
        assetReader,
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
const getAttr = Element.prototype.getAttribute;
const getRect = Element.prototype.getBoundingClientRect;
let programmaticY = null;
let programmaticTimer = null;
let scrollTimer = null;
const setProgrammatic = (y) => {
  const root = find(':root');
  const maxScroll = root ? Math.max(0, root.scrollHeight - innerHeight) : 0;
  programmaticY = Math.max(0, Math.min(maxScroll, Math.round(y)));
  if (programmaticTimer !== null) clearTimeout(programmaticTimer);
  programmaticTimer = setTimeout(() => { programmaticTimer = null; programmaticY = null; }, 120);
};
const visibleLine = () => {
  let first = null;
  for (const el of findAll('[data-line]')) {
    const raw = getAttr.call(el, 'data-line');
    if (raw === null) continue;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0) continue;
    const rect = getRect.call(el);
    if (rect.bottom > 0) {
      first = n;
      if (rect.top >= -4) break;
    }
  }
  return first;
};
const postVisibleLine = () => {
  scrollTimer = null;
  const line = visibleLine();
  if (line !== null) host.postMessage({ line }, '*');
};
const scrollToElement = (el, above, report) => {
  const target = getRect.call(el).top + scrollY - above;
  if (!report) setProgrammatic(target);
  scrollTo(scrollX, target);
  if (report) {
    if (scrollTimer !== null) clearTimeout(scrollTimer);
    scrollTimer = setTimeout(postVisibleLine, 0);
  }
};
addEventListener('keydown', (e) => {
  if (e.key === 'Escape') host.postMessage('${ESCAPE_MESSAGE}', '*');
}, true);
addEventListener('click', (e) => {
  // An SVG link counts without an attribute: \`<set attributeName="href">\` can give it a target.
  const link = e.composedPath().find((n) => n instanceof SVGAElement ||
    ((n.localName === 'a' || n.localName === 'area') && Element.prototype.hasAttribute.call(n, 'href')));
  if (!link) return;
  e.preventDefault();
  const href = link instanceof SVGAElement ? link.href.animVal : getAttr.call(link, 'href');
  if (!href.startsWith('#')) return host.postMessage({ link: href }, '*');
  let id = href.slice(1);
  try { id = decodeURIComponent(id); } catch {}
  const target = find('[id="' + CSS.escape(id) + '"], a[name="' + CSS.escape(id) + '"]');
  if (target) scrollToElement(target, 0, true);
}, true);
addEventListener('scroll', () => {
  if (programmaticY !== null && Math.abs(Math.round(scrollY) - programmaticY) <= 2) {
    programmaticY = null;
    if (programmaticTimer !== null) { clearTimeout(programmaticTimer); programmaticTimer = null; }
    return;
  }
  programmaticY = null;
  if (scrollTimer === null) scrollTimer = setTimeout(postVisibleLine, 50);
}, { passive: true });
const follow = (line) => {
  let block = null;
  for (const el of findAll('[data-line]')) {
    if (Number(getAttr.call(el, 'data-line')) < line) block = el;
  }
  if (!block) return;
  const top = getRect.call(block).top;
  if (top < 0 || top > innerHeight - 40) scrollToElement(block, innerHeight / 3, false);
};
// The scroll position from before the first of the updates that still decode, and their line.
let saved = null, savedLine = null, updates = 0;
addEventListener('message', async (e) => {
  if (e.source !== host || !e.data || typeof e.data !== 'object') return;
  const { html } = e.data;
  let { line } = e.data;
  if (typeof html === 'string') {
    // Images with no size yet can clamp the scroll position, so a second update must not read it.
    saved ??= { x: scrollX, y: scrollY };
    if (typeof line === 'number') savedLine = line;
    const update = ++updates;
    setProgrammatic(saved.y);
    find('body').innerHTML = html;
    await Promise.allSettled(Array.from(findAll('img'), (img) => img.decode()));
    if (update !== updates) return;
    const { x, y } = saved;
    line = savedLine;
    saved = savedLine = null;
    setProgrammatic(y);
    scrollTo(x, y);
  }
  if (typeof line === 'number') follow(line);
});
})();`;

const MARKDOWN_STYLE = `<style>
body { background: var(--bg, #1e1e2e); color: var(--fg, #cdd6f4); font: 15px/1.55 system-ui, sans-serif; margin: 0 auto; max-width: 52em; padding: 16px 24px; overflow-wrap: break-word; }
h1, h2, h3, h4, h5, h6 { color: var(--heading, inherit); }
a { color: var(--link, #89b4fa); }
img { max-width: 100%; }
pre, code { background: var(--code_bg, #181825); font-family: ui-monospace, monospace; }
pre { padding: 10px; overflow-x: auto; }
.frontmatter { border: 1px solid var(--border, #45475a); color: var(--muted, inherit); }
table { border-collapse: collapse; }
th, td { border: 1px solid var(--border, #45475a); padding: 4px 8px; }
blockquote { border-left: 3px solid var(--border, #45475a); color: var(--muted, inherit); margin-left: 0; padding-left: 12px; }
</style>`;

const KATEX_FONTS = import.meta.glob<string>('../../node_modules/katex/dist/fonts/*.woff2', {
  query: '?inline',
  import: 'default',
  eager: true,
});
// The frame has no access to the app files: each font goes into the style as a `data:` URL.
const KATEX_STYLE = `<style>${katexCss.replace(
  /url\(fonts\/([\w-]+\.woff2)\)[^;}]*/g,
  (_, name: string) =>
    `url(${KATEX_FONTS[`../../node_modules/katex/dist/fonts/${name}`]}) format("woff2")`,
)}</style>`;

/** Only numbers go into the CSS, never a string from Neovim. */
function colorStyle({ dark, ...colors }: PreviewColors): string {
  const variables = Object.entries(colors).map(
    ([name, color]) => `--${name}: #${color.toString(16).padStart(6, '0')};`,
  );
  return `<style>:root { color-scheme: ${dark ? 'dark' : 'light'}; ${variables.join(' ')} }</style>`;
}

/**
 * The full `srcdoc` string. The CSP comes first, before any byte of source markup: a `<head>` in
 * the source cannot move it.
 */
export function buildSrcdoc(content: string, colors: PreviewColors): string {
  const nonce = encodeBase64(crypto.getRandomValues(new Uint8Array(16)));
  const csp = [
    "default-src 'none'",
    'img-src data:',
    "style-src 'unsafe-inline' data:",
    'font-src data:',
    'media-src data:',
    "base-uri 'none'",
    "form-action 'none'",
    `script-src 'nonce-${nonce}'`,
  ].join('; ');
  return (
    '<!doctype html>' +
    `<meta http-equiv="Content-Security-Policy" content="${csp}">` +
    '<meta http-equiv="x-dns-prefetch-control" content="off">' +
    colorStyle(colors) +
    MARKDOWN_STYLE +
    KATEX_STYLE +
    `<script nonce="${nonce}">${BOOTSTRAP}</script>` +
    `<body>${content}`
  );
}
