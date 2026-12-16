// Adapted from jarredbarber/glint (src/remark-glint-widgets.ts)

import { visit } from 'unist-util-visit';
import type { Root } from 'mdast';
import type { Node, Parent } from 'unist';
import type { VFile } from 'vfile';
import { widgets } from './widgets/index';

export function remarkGlintWidgets() {
  return (tree: Root, file: VFile) => {
    const contentStartLine = (file.data.contentStartLine as number) || 1;
    const offset = contentStartLine - 1;

    visit(tree, (node: Node, index: number | undefined, parent: Parent | undefined) => {
      for (const handler of widgets) {
        if (handler.match(node)) {
          if (!node.data) node.data = {};
          Object.assign(node.data, { sourceLineOffset: offset });

          const result = handler.transform(node, index, parent);
          if (result !== undefined) {
            return result;
          }
        }
      }
    });
  };
}
