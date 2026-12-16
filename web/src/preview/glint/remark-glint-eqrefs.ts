// Adapted from jarredbarber/glint (src/remark-glint-eqrefs.ts)

import { visit } from 'unist-util-visit';
import type { Plugin } from 'unified';
import type { Root, Text, PhrasingContent } from 'mdast';
import type { VFile } from 'vfile';
import { escapeHtml } from './html';

export interface EqLabelData {
  numbers: Map<string, number>;
  anchors: Map<number, string>;
}

const LABEL_RE = /\\label\s*\{([^}]+)\}/;

function setMathTex(node: { value?: string; data?: { hChildren?: Array<{ children?: Array<{ value?: string }> }> } }, tex: string): void {
  node.value = tex;
  const textNode = node.data?.hChildren?.[0]?.children?.[0];
  if (textNode && typeof textNode.value === 'string') textNode.value = tex;
}

export const remarkGlintEqrefs: Plugin<[], Root> = function () {
  return (tree: Root, file: VFile) => {
    const data: EqLabelData = { numbers: new Map(), anchors: new Map() };
    let nextNumber = 1;
    let displayIndex = -1;

    visit(tree, 'math' as 'code', (node: unknown) => {
      const mathNode = node as {
        value?: string;
        data?: { hChildren?: Array<{ children?: Array<{ value?: string }> }> };
      };
      displayIndex++;
      const value = mathNode.value ?? '';
      const match = value.match(LABEL_RE);
      if (!match) return;

      const key = match[1].trim().replace(/^eq:/, '');
      const stripped = value.replace(LABEL_RE, '').trim();

      const isEnvironment = /\\begin\s*\{/.test(stripped);
      if (isEnvironment || data.numbers.has(key)) {
        setMathTex(mathNode, stripped);
        return;
      }

      const number = nextNumber++;
      data.numbers.set(key, number);
      data.anchors.set(displayIndex, key);
      setMathTex(mathNode, `${stripped} \\tag{${number}}`);
    });

    visit(tree, 'text', (node: Text, index, parent) => {
      if (!parent || index === undefined) return;

      const value = node.value;
      const regex = /\[\[#eq:([^\]]+)\]\]/g;
      const newNodes: PhrasingContent[] = [];
      let lastIndex = 0;
      let match: RegExpExecArray | null;

      while ((match = regex.exec(value)) !== null) {
        if (match.index > lastIndex) {
          newNodes.push({ type: 'text', value: value.slice(lastIndex, match.index) });
        }
        const key = match[1].trim().replace(/^eq:/, '');
        const number = data.numbers.get(key);
        const safeKey = escapeHtml(key);
        newNodes.push({
          type: 'html',
          value: number
            ? `<a class="glint-eqref" href="#eq-${safeKey}">(${number})</a>`
            : '<a class="glint-eqref broken-link">(?)</a>',
        });
        lastIndex = regex.lastIndex;
      }

      if (newNodes.length > 0) {
        if (lastIndex < value.length) {
          newNodes.push({ type: 'text', value: value.slice(lastIndex) });
        }
        parent.children.splice(index, 1, ...newNodes);
        return index + newNodes.length;
      }
    });

    (file.data as Record<string, unknown>).eqLabels = data;
  };
};
