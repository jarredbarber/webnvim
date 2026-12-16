// Adapted from jarredbarber/glint (src/remark-mermaid-glint.ts)

import type { Plugin } from 'unified';
import type { Root, Code, Html } from 'mdast';
import { visit } from 'unist-util-visit';
import { escapeHtml } from './html';

export const remarkMermaidGlint: Plugin<[], Root> = function () {
  return (tree: Root) => {
    visit(tree, 'code', (node: Code, index, parent) => {
      if (node.lang === 'mermaid' && parent && index !== undefined) {
        const htmlNode: Html = {
          type: 'html',
          value: `<div class="mermaid">${escapeHtml(node.value)}</div>`,
        };
        parent.children.splice(index, 1, htmlNode);
      }
    });
  };
};
