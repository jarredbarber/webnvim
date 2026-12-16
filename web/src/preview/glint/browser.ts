// Adapted from jarredbarber/glint (src/browser.ts & src/renderer/content-behavior.ts)

import { VFile } from 'vfile';
import { DEFAULTS, readLatexMacros, type GlintConfig } from './config';
import { escapeHtml } from './html';
import { parseMarkdown } from './markdown';
import { renderMetadata } from './metadata';
import { createProcessor } from './pipeline';
import { renderTitle } from './title';

const KNOWN_META_KEYS = new Set([
  'title', 'date', 'updated', 'modified', 'author', 'category', 'tags',
  'description', 'summary', 'reading-time', 'image', 'thumbnail', 'draft', 'latex-macros',
]);

function renderExtraMetadata(frontmatter: Record<string, unknown>): string {
  const rows = Object.entries(frontmatter)
    .filter(([key, value]) => !KNOWN_META_KEYS.has(key) && value != null && value !== '')
    .map(([key, value]) => {
      const shown = Array.isArray(value) ? value.join(', ') : String(value);
      return `<div class="meta-field"><dt>${escapeHtml(key)}</dt><dd>${escapeHtml(shown)}</dd></div>`;
    });
  return rows.length ? `<dl class="article-fields">${rows.join('')}</dl>` : '';
}

export interface RenderOptions {
  macros?: Record<string, string>;
  colorScheme?: string;
  knownPaths?: string[];
  resolveAssetSrc?: (src: string) => string;
}

export async function renderMarkdown(source: string, opts: RenderOptions = {}): Promise<string> {
  const { content, title, frontmatter, contentStartLine } = parseMarkdown(source);

  const config: GlintConfig = {
    ...DEFAULTS,
    colorScheme: opts.colorScheme ?? DEFAULTS.colorScheme,
    'latex-macros': { ...readLatexMacros(frontmatter), ...opts.macros },
  };

  const linkValidator =
    opts.knownPaths !== undefined
      ? (() => {
          const knownSet = new Set(opts.knownPaths);
          return (p: string) => knownSet.has(p);
        })()
      : undefined;
  const processor = createProcessor(config, linkValidator, 'portable');

  const file = new VFile({ value: content });
  const fileData = file.data as Record<string, unknown>;
  fileData.contentStartLine = contentStartLine;
  if (opts.resolveAssetSrc) {
    fileData.resolveAssetSrc = opts.resolveAssetSrc;
  }

  const result = await processor.process(file);
  const titleHtml = title
    ? `<h1 class="glint-doc-title">${renderTitle(title, config['latex-macros'] ?? {})}</h1>`
    : '';
  const metaHtml =
    renderMetadata(frontmatter, { resolveAssetSrc: opts.resolveAssetSrc }) +
    renderExtraMetadata(frontmatter);
  const header =
    titleHtml || metaHtml ? `<header class="article-header">${titleHtml}${metaHtml}</header>` : '';
  return header + String(result);
}

function paletteVar(el: Element, name: string, fallback: string): string {
  const value = getComputedStyle(el).getPropertyValue(name).trim();
  return value || fallback;
}

function paletteIsDark(el: Element): boolean {
  const hex = paletteVar(el, '--bg-color', '#1e1e2e').replace('#', '');
  const n = hex.length === 3 ? hex.split('').map((c) => c + c).join('') : hex;
  if (n.length < 6) return true;
  const r = parseInt(n.slice(0, 2), 16);
  const g = parseInt(n.slice(2, 4), 16);
  const b = parseInt(n.slice(4, 6), 16);
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 < 0.5;
}

function mermaidInitOptions(themeRoot: Element): Record<string, unknown> {
  const text = paletteVar(themeRoot, '--text-color', '#cdd6f4');
  const bg = paletteVar(themeRoot, '--bg-color', '#1e1e2e');
  return {
    theme: 'base',
    securityLevel: 'strict',
    themeVariables: {
      darkMode: paletteIsDark(themeRoot),
      fontFamily: 'system-ui, sans-serif',
      background: bg,
      mainBkg: paletteVar(themeRoot, '--bg-highlight', bg),
      primaryColor: paletteVar(themeRoot, '--bg-highlight', bg),
      primaryTextColor: text,
      primaryBorderColor: paletteVar(themeRoot, '--blue', text),
      secondaryColor: paletteVar(themeRoot, '--bg-dim', bg),
      secondaryBorderColor: paletteVar(themeRoot, '--purple', text),
      tertiaryColor: paletteVar(themeRoot, '--bg-highlight', bg),
      tertiaryBorderColor: paletteVar(themeRoot, '--green', text),
      edgeLabelBackground: paletteVar(themeRoot, '--bg-highlight', bg),
      lineColor: paletteVar(themeRoot, '--text-dim', text),
      textColor: text,
      nodeTextColor: text,
    },
  };
}

async function drawMermaid(root: Element): Promise<void> {
  const nodes = Array.from(root.querySelectorAll<HTMLElement>('.mermaid:not([data-processed])'));
  if (nodes.length === 0) return;

  const { default: mermaid } = await import('mermaid');
  mermaid.initialize({ startOnLoad: false, ...mermaidInitOptions(root) });
  try {
    await mermaid.run({ nodes });
  } catch (err) {
    console.error('[glint] mermaid render failed', err);
  }
}

function wireCodeBlocks(root: Element): void {
  const wrappers = root.querySelectorAll<HTMLElement>('.code-block-wrapper');
  for (const wrapper of wrappers) {
    const copyBtn = wrapper.querySelector<HTMLButtonElement>('.code-copy-button');
    if (copyBtn && !copyBtn.dataset.bound) {
      copyBtn.dataset.bound = '1';
      copyBtn.addEventListener('click', () => {
        const codeText = wrapper.querySelector('pre code')?.textContent ?? '';
        void navigator.clipboard?.writeText(codeText).then(() => {
          copyBtn.textContent = 'Copied';
          setTimeout(() => {
            copyBtn.textContent = 'Copy';
          }, 1500);
        });
      });
    }

    const collapseBtn = wrapper.querySelector<HTMLButtonElement>('.code-collapse-toggle');
    if (collapseBtn && !collapseBtn.dataset.bound) {
      collapseBtn.dataset.bound = '1';
      collapseBtn.addEventListener('click', () => {
        wrapper.classList.toggle('collapsed');
      });
    }
  }
}

export async function drawContentBehaviors(root: Element): Promise<void> {
  wireCodeBlocks(root);
  await drawMermaid(root);
}
