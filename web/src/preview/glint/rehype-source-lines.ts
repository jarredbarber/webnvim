// Adapted from jarredbarber/glint (src/rehype-source-lines.ts)

import { visit } from 'unist-util-visit';
import type { Root, Element } from 'hast';
import type { VFile } from 'vfile';

const BLOCK_TAGS = new Set([
  'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'pre', 'ul', 'ol', 'li', 'blockquote',
  'table', 'hr', 'div', 'figure', 'details', 'section',
]);

export function rehypeSourceLines() {
  return (tree: Root, file: VFile) => {
    const contentStartLine = (file.data.contentStartLine as number) || 1;
    const offset = contentStartLine - 1;

    visit(tree, 'element', (node: Element) => {
      if (!BLOCK_TAGS.has(node.tagName)) return;
      if (node.properties?.['dataSourceLine'] || node.properties?.['data-source-line']) return;

      if (node.position?.start) {
        if (!node.properties) node.properties = {};
        const originalLine = node.position.start.line + offset;
        node.properties['data-source-line'] = originalLine;
        if (!node.properties.id) {
          node.properties.id = `L${originalLine}`;
        }
      }
    });
  };
}
