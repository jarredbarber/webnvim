// Adapted from jarredbarber/glint (src/rehype-glint-sections.ts)

import type { Root, Element, ElementContent, RootContent } from 'hast';

export function rehypeGlintSections() {
  return (tree: Root) => {
    const newChildren: RootContent[] = [];
    const stack: { level: number; section: Element }[] = [];
    let preamble: ElementContent[] = [];
    let sawSection = false;

    const flushPreamble = () => {
      if (!preamble.length) return;
      newChildren.push({
        type: 'element',
        tagName: 'section',
        properties: { className: ['glint-section', 'level-1', 'glint-preamble'] },
        children: preamble,
      });
      preamble = [];
    };

    const getLevel = (tagName: string): number => {
      switch (tagName) {
        case 'h1': return 1;
        case 'h2': return 2;
        case 'h3': return 3;
        case 'h4': return 4;
        case 'h5': return 5;
        case 'h6': return 6;
        default: return 0;
      }
    };

    const createSection = (heading?: Element): Element => {
      const level = heading ? getLevel(heading.tagName) : 0;
      const properties: Element['properties'] = {
        className: ['glint-section', `level-${level}`],
      };
      if (heading?.properties?.['data-source-line']) {
        properties['data-section-line'] = heading.properties['data-source-line'];
      }
      return {
        type: 'element',
        tagName: 'section',
        properties,
        children: heading ? [heading] : [],
      };
    };

    const emitTop = (node: ElementContent) => {
      if (sawSection) newChildren.push(node);
      else preamble.push(node);
    };

    for (const child of tree.children) {
      if (child.type === 'doctype') continue;
      if (child.type !== 'element') {
        if (stack.length > 0) {
          stack[stack.length - 1].section.children.push(child);
        } else {
          emitTop(child);
        }
        continue;
      }

      const level = getLevel(child.tagName);
      if (level === 0 || level === 1) {
        if (stack.length > 0) {
          stack[stack.length - 1].section.children.push(child);
        } else {
          emitTop(child);
        }
        continue;
      }

      if (!sawSection) {
        flushPreamble();
        sawSection = true;
      }

      while (stack.length > 0 && stack[stack.length - 1].level >= level) {
        stack.pop();
      }

      const newSection = createSection(child);
      if (stack.length > 0) {
        stack[stack.length - 1].section.children.push(newSection);
      } else {
        newChildren.push(newSection);
      }
      stack.push({ level, section: newSection });
    }

    flushPreamble();
    tree.children = newChildren;
  };
}
