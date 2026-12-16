// Adapted from jarredbarber/glint (src/rehype-extract-headings.ts)

import type { Plugin } from 'unified';
import type { Root, Element, ElementContent } from 'hast';
import { visit } from 'unist-util-visit';

export interface HeadingNode {
  depth: number;
  text: string;
  id: string;
}

function headingText(node: ElementContent | Element): string {
  if (node.type === 'text') return node.value;
  if (node.type !== 'element') return '';
  const cls: unknown = node.properties?.className;
  const classes = Array.isArray(cls) ? cls : typeof cls === 'string' ? cls.split(/\s+/) : [];
  if (node.tagName === 'annotation' || classes.includes('katex-mathml')) return '';
  return node.children.map(headingText).join('');
}

export const rehypeExtractHeadings: Plugin<[], Root> = function () {
  return (tree: Root, file) => {
    const headings: HeadingNode[] = [];

    visit(tree, 'element', (node: Element) => {
      const tagName = node.tagName;
      if (/^h[1-6]$/.test(tagName)) {
        const depth = parseInt(tagName.charAt(1), 10);
        const text = headingText(node).trim();
        const id = (node.properties?.id as string) || '';

        if (text && id) {
          headings.push({ depth, text, id });
        }
      }
    });

    (file.data as Record<string, unknown>).headings = headings;
  };
};
