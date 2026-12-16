// Adapted from jarredbarber/glint (src/rehype-glint-image.ts)

import { visit } from 'unist-util-visit';
import type { Root, Element, Text } from 'hast';
import type { VFile } from 'vfile';

function parseAltWithWidth(alt: string): { caption: string; width: string | null } {
  const match = alt.match(/^(.+?)\|(\d+)(%?)$/);
  if (!match) return { caption: alt, width: null };
  const size = Number(match[2]);
  const maximum = match[3] === '%' ? 100 : 4096;
  if (size < 1 || size > maximum) return { caption: alt, width: null };
  return { caption: match[1], width: `${size}${match[3]}` };
}

function createFigure(imgNode: Element, altText: string): Element {
  const figcaption: Element = {
    type: 'element',
    tagName: 'figcaption',
    properties: { className: ['image-caption'] },
    children: [{ type: 'text', value: altText } as Text],
  };

  return {
    type: 'element',
    tagName: 'figure',
    properties: {
      className: ['image-figure'],
      'data-source-line': imgNode.properties?.['data-source-line'],
    },
    children: [{ ...imgNode }, figcaption],
    position: imgNode.position,
  };
}

export function rehypeGlintImage() {
  return (tree: Root, file: VFile) => {
    const resolveAssetSrc = (file.data as Record<string, unknown>).resolveAssetSrc as
      | ((src: string) => string)
      | undefined;

    visit(tree, 'element', (node: Element, index, parent) => {
      if (node.tagName !== 'img') return;

      const rawAlt = node.properties?.alt ? String(node.properties.alt) : '';
      const { caption, width } = parseAltWithWidth(rawAlt);

      node.properties = node.properties || {};
      if (width) {
        node.properties.width = width;
      }
      node.properties.alt = caption;

      if (typeof node.properties.src === 'string') {
        const originalSrc = node.properties.src;
        node.properties['data-glint-src'] = originalSrc;
        if (resolveAssetSrc) {
          node.properties.src = resolveAssetSrc(originalSrc);
        }
      }

      if (caption.trim() && parent && 'tagName' in parent && parent.tagName !== 'figure') {
        if (index !== undefined && 'children' in parent) {
          parent.children[index] = createFigure(node, caption.trim());
        }
      } else if (caption.trim() && parent && parent.type === 'root' && index !== undefined) {
        parent.children[index] = createFigure(node, caption.trim());
      }
    });
  };
}
