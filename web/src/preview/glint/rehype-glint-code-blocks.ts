// Adapted from jarredbarber/glint (src/rehype-glint-code-blocks.ts)

import { visit } from 'unist-util-visit';
import type { Root, Element } from 'hast';

export function rehypeGlintCodeBlocks() {
  const LINE_THRESHOLD = 15;

  return (tree: Root) => {
    visit(tree, 'element', (node: Element, index, parent) => {
      if (node.tagName !== 'pre' || !parent || index === undefined) return;

      const code = node.children.find(
        (c): c is Element => c.type === 'element' && c.tagName === 'code',
      );
      if (!code) return;

      let lineCount = 0;
      const visitText = (child: { type: string; value?: string; children?: unknown[] }) => {
        if (child.type === 'text' && child.value) {
          lineCount += (child.value.match(/\n/g) || []).length;
        } else if (Array.isArray(child.children)) {
          for (const nested of child.children) {
            visitText(nested as { type: string; value?: string; children?: unknown[] });
          }
        }
      };
      for (const child of code.children) {
        visitText(child as { type: string; value?: string; children?: unknown[] });
      }

      const children: Element[] = [{ ...node }];

      const classes = (code.properties?.className as string[] | undefined) || [];
      const langClass = classes.find((c) => c.startsWith('language-'));
      const lang = langClass?.slice('language-'.length);
      if (lang) {
        children.push({
          type: 'element',
          tagName: 'div',
          properties: { className: ['code-lang-label'] },
          children: [{ type: 'text', value: lang }],
        });
      }

      children.push({
        type: 'element',
        tagName: 'button',
        properties: { type: 'button', className: ['code-copy-button'] },
        children: [{ type: 'text', value: 'Copy' }],
      });

      const isLong = lineCount > LINE_THRESHOLD;
      if (isLong) {
        children.push({
          type: 'element',
          tagName: 'button',
          properties: { type: 'button', className: ['code-collapse-toggle'] },
          children: [],
        });
      }

      const wrapper: Element = {
        type: 'element',
        tagName: 'div',
        properties: {
          className: ['code-block-wrapper', isLong ? 'collapsible' : ''].filter(Boolean),
          'data-line-count': lineCount.toString(),
        },
        children,
      };

      parent.children[index] = wrapper;
    });
  };
}
