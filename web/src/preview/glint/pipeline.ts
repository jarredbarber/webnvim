// Adapted from jarredbarber/glint (src/pipeline.ts)

import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkMath from 'remark-math';
import remarkGfm from 'remark-gfm';
import remarkRehype from 'remark-rehype';
import rehypeHighlight from 'rehype-highlight';
import { common } from 'lowlight';
import haskell from 'highlight.js/lib/languages/haskell';
import lisp from 'highlight.js/lib/languages/lisp';
import scheme from 'highlight.js/lib/languages/scheme';
import rehypeSlug from 'rehype-slug';
import rehypeAutolinkHeadings from 'rehype-autolink-headings';
import rehypeStringify from 'rehype-stringify';
import rehypeRaw from 'rehype-raw';
import rehypeKatex from 'rehype-katex';
import { rehypeExtractHeadings } from './rehype-extract-headings';
import { remarkMermaidGlint } from './remark-mermaid-glint';
import { remarkCsvGlint } from './remark-csv-glint';
import { remarkWikiLinkGlint } from './remark-wiki-link-glint';
import { remarkGlintWidgets } from './remark-glint-widgets';
import { rehypeSourceLines } from './rehype-source-lines';
import { rehypeGlintSections } from './rehype-glint-sections';
import { rehypeGlintImage } from './rehype-glint-image';
import { rehypeGlintCodeBlocks } from './rehype-glint-code-blocks';
import { remarkGlintCitations } from './remark-glint-citations';
import { rehypeGlintCitations } from './rehype-glint-citations';
import { remarkGlintEqrefs } from './remark-glint-eqrefs';
import { rehypeGlintEqrefs } from './rehype-glint-eqrefs';
import {
  rawHtmlOptions,
  rehypeClassifyAuthorHtml,
  rehypeCustomEmbeds,
  rehypeSanitizeAuthorHtml,
  type CustomEmbedMode,
} from './rehype-content-policy';
import type { GlintConfig } from './config';

function getProcessedMacros(config: GlintConfig): Record<string, string> {
  const rawMacros = config['latex-macros'] ?? {};
  const processed: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawMacros)) {
    processed[key.startsWith('\\') ? key : `\\${key}`] = value;
  }
  return processed;
}

export function createProcessor(
  config: GlintConfig,
  linkValidator?: (path: string) => boolean,
  customEmbedMode: CustomEmbedMode = 'spa',
) {
  const macros = getProcessedMacros(config);

  return unified()
    .use(remarkParse)
    .use(remarkMath)
    .use(remarkGfm)
    .use(remarkGlintWidgets)
    .use(remarkGlintEqrefs)
    .use(remarkGlintCitations)
    .use(remarkWikiLinkGlint, linkValidator ? { validateLink: linkValidator } : undefined)
    .use(remarkMermaidGlint)
    .use(remarkCsvGlint)
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(rehypeClassifyAuthorHtml)
    .use(rehypeRaw, rawHtmlOptions)
    .use(rehypeSanitizeAuthorHtml)
    .use(rehypeCustomEmbeds, customEmbedMode)
    .use(rehypeSourceLines)
    .use(rehypeGlintSections)
    .use(rehypeGlintImage)
    .use(rehypeGlintCitations)
    .use(rehypeKatex, { macros, throwOnError: false, trust: false, strict: false })
    .use(rehypeGlintEqrefs)
    .use(rehypeHighlight, {
      detect: false,
      languages: { ...common, haskell, lisp, scheme },
    })
    .use(rehypeGlintCodeBlocks)
    .use(rehypeSlug)
    .use(rehypeExtractHeadings)
    .use(rehypeAutolinkHeadings, {
      behavior: 'prepend',
      properties: { className: ['heading-anchor'] },
      content: { type: 'text', value: '#' },
    })
    .use(rehypeStringify, { allowDangerousHtml: true });
}
