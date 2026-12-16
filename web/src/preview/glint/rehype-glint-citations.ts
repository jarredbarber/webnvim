// Adapted from jarredbarber/glint (src/rehype-glint-citations.ts)

import { visit } from 'unist-util-visit';
import type { Plugin } from 'unified';
import type { Root, Element, Text, ElementContent } from 'hast';
import type { VFile } from 'vfile';
import type { CitationData, Reference } from './remark-glint-citations';

function createHoverCard(ref: Reference): Element {
  const children: (Element | Text)[] = [];

  children.push({
    type: 'element',
    tagName: 'strong',
    properties: { className: ['cite-title'] },
    children: [{ type: 'text', value: ref.title }],
  });

  if (ref.author || ref.year) {
    const meta: string[] = [];
    if (ref.author) meta.push(ref.author);
    if (ref.year) meta.push(`(${ref.year})`);
    children.push({
      type: 'element',
      tagName: 'div',
      properties: { className: ['cite-meta'] },
      children: [{ type: 'text', value: meta.join(' ') }],
    });
  }

  if (ref.url) {
    children.push({
      type: 'element',
      tagName: 'a',
      properties: {
        className: ['cite-url'],
        href: ref.url,
        target: '_blank',
        rel: ['noopener'],
      },
      children: [{ type: 'text', value: ref.url }],
    });
  }

  return {
    type: 'element',
    tagName: 'div',
    properties: { className: ['glint-cite-card'], 'data-ref': ref.id },
    children,
  };
}

export const rehypeGlintCitations: Plugin<[], Root> = function () {
  return (tree: Root, file: VFile) => {
    const citationData = (file.data as Record<string, unknown>).citations as
      | CitationData
      | undefined;
    if (!citationData) return;

    const hoverCards: Element[] = [];

    visit(tree, 'element', (node: Element) => {
      if (node.tagName !== 'cite') return;
      const classNames = node.properties?.className;
      if (!Array.isArray(classNames) || !classNames.includes('glint-cite')) return;

      const refId = node.properties['dataRef'] as string;
      if (!refId) return;

      const ref = citationData.references.get(refId);
      if (ref) {
        node.properties['tabIndex'] = 0;
        hoverCards.push(createHoverCard(ref));
      }
    });

    visit(tree, 'element', (node: Element, index, parent) => {
      if (!parent || index === undefined || node.tagName !== 'h2') return;

      const extractText = (children: ElementContent[]): string =>
        children
          .map((c) => {
            if (c.type === 'text') return c.value;
            if (c.type === 'element' && c.children) return extractText(c.children);
            return '';
          })
          .join('');

      if (extractText(node.children).trim().toLowerCase() !== 'references') return;

      let nextIndex = index + 1;
      while (nextIndex < parent.children.length) {
        const sibling = parent.children[nextIndex];
        if (sibling.type === 'text' && !sibling.value.trim()) {
          nextIndex++;
          continue;
        }
        break;
      }
      const nextSibling = parent.children[nextIndex] as Element | undefined;
      if (!nextSibling || nextSibling.type !== 'element' || nextSibling.tagName !== 'ul') return;

      nextSibling.properties = { className: ['glint-bibliography'] };
      nextSibling.tagName = 'ol';

      for (const li of nextSibling.children) {
        if (li.type !== 'element' || li.tagName !== 'li') continue;
        const liText = extractText(li.children);
        const idMatch = liText.match(/\[ref:([^\]]+)\]/);
        if (idMatch) {
          const refId = idMatch[1].trim();
          const ref = citationData.references.get(refId);
          if (ref) {
            li.properties = {
              className: ['glint-bib-entry'],
              id: `ref-${refId}`,
              'data-ref': refId,
            };
            li.children = [
              {
                type: 'element',
                tagName: 'span',
                properties: { className: ['bib-title'] },
                children: [{ type: 'text', value: ref.title }],
              },
              ...(ref.author
                ? [
                    {
                      type: 'element',
                      tagName: 'span',
                      properties: { className: ['bib-author'] },
                      children: [{ type: 'text', value: ` ${ref.author}` }],
                    } satisfies Element,
                  ]
                : []),
              ...(ref.year
                ? [
                    {
                      type: 'element',
                      tagName: 'span',
                      properties: { className: ['bib-year'] },
                      children: [{ type: 'text', value: ` (${ref.year})` }],
                    } satisfies Element,
                  ]
                : []),
              ...(ref.url
                ? [
                    {
                      type: 'element',
                      tagName: 'a',
                      properties: {
                        className: ['bib-url'],
                        href: ref.url,
                        target: '_blank',
                        rel: ['noopener'],
                      },
                      children: [{ type: 'text', value: ref.url }],
                    } satisfies Element,
                  ]
                : []),
            ];
          }
        }
      }
    });

    if (hoverCards.length > 0) {
      tree.children.push({
        type: 'element',
        tagName: 'div',
        properties: { className: ['glint-cite-cards'], 'aria-hidden': 'true' },
        children: hoverCards,
      });
    }
  };
};
