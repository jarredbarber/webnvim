// Adapted from jarredbarber/glint (src/remark-wiki-link-glint.ts)

import { visit } from 'unist-util-visit';
import type { Plugin } from 'unified';
import type { Root, Text, PhrasingContent } from 'mdast';

export interface WikiLinkOptions {
  validateLink?: (target: string) => boolean;
}

export const remarkWikiLinkGlint: Plugin<[WikiLinkOptions?], Root> = function (options = {}) {
  const { validateLink } = options;

  return (tree: Root) => {
    visit(tree, 'text', (node: Text, index, parent) => {
      if (!parent || index === undefined) return;

      const value = node.value;
      const regex = /\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g;

      let match: RegExpExecArray | null;
      const newNodes: PhrasingContent[] = [];
      let lastIndex = 0;

      while ((match = regex.exec(value)) !== null) {
        if (match.index > lastIndex) {
          newNodes.push({
            type: 'text',
            value: value.slice(lastIndex, match.index),
          });
        }

        const target = match[1].trim();
        const label = (match[2] || target).trim();
        const targetFile = target.endsWith('.md') ? target : `${target}.md`;
        const encodedPath = targetFile
          .split('/')
          .filter((seg) => seg.length > 0)
          .map((seg) => encodeURIComponent(seg))
          .join('/');
        const url = `/p/${encodedPath}`;
        const exists = validateLink ? validateLink(targetFile) : true;

        newNodes.push({
          type: 'link',
          url,
          title: null,
          children: [{ type: 'text', value: label }],
          data: {
            hProperties: {
              className: ['internal-link', !exists ? 'broken-link' : ''].filter(Boolean),
            },
          },
        });

        lastIndex = regex.lastIndex;
      }

      if (newNodes.length > 0) {
        if (lastIndex < value.length) {
          newNodes.push({
            type: 'text',
            value: value.slice(lastIndex),
          });
        }
        parent.children.splice(index, 1, ...newNodes);
        return index + newNodes.length;
      }
    });
  };
};
