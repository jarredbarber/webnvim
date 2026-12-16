// Adapted from jarredbarber/glint (src/widgets/task.ts)

import type { Node } from 'unist';
import type { BlockContent, ListItem, Paragraph, Text } from 'mdast';
import { CONTINUE } from 'unist-util-visit';
import type {
  WidgetHandler,
  CustomTextNode,
  CustomParagraphNode,
  HASTElement,
} from './types';

export const taskHandler: WidgetHandler = {
  match: (node: Node) => node.type === 'listItem',
  transform: (node: Node) => {
    const listItem = node as ListItem;
    const paragraph = listItem.children.find((c) => c.type === 'paragraph') as Paragraph | undefined;
    if (!paragraph) return CONTINUE;

    let state: string | undefined;
    let markerMatch: RegExpMatchArray | null = null;

    if (listItem.checked === true) {
      state = 'done';
    } else if (listItem.checked === false) {
      state = 'open';
    }

    const firstChild = paragraph.children[0];
    if (firstChild && firstChild.type === 'text') {
      const textNode = firstChild as Text;
      markerMatch = textNode.value.match(/^\[([ x/wbc])\]\s*/i);
      if (markerMatch) {
        const marker = markerMatch[1].toLowerCase();
        if (marker === ' ') state = 'open';
        else if (marker === 'x') state = 'done';
        else if (marker === '/') state = 'progress';
        else if (marker === 'w') state = 'waiting';
        else if (marker === 'b') state = 'blocked';
        else if (marker === 'c') state = 'cancelled';
        textNode.value = textNode.value.slice(markerMatch[0].length);
      }
    }

    if (!state) return CONTINUE;

    const lastChild = paragraph.children[paragraph.children.length - 1];
    const attrs: Record<string, string> = {};
    if (lastChild && lastChild.type === 'text') {
      const lastText = lastChild as Text;
      const metaMatch = lastText.value.match(/\s*\(([^)]+)\)$/);
      if (metaMatch) {
        const inner = metaMatch[1];
        const parts = inner.split(/\s+/);
        for (const part of parts) {
          if (part.startsWith('@')) {
            attrs.assignee = part.slice(1);
          } else if (part.startsWith('#')) {
            attrs.priority = part.slice(1);
          } else if (part.includes(':')) {
            const [key, value] = part.split(':');
            attrs[key] = value;
          }
        }
        lastText.value = lastText.value.slice(0, lastText.value.length - metaMatch[0].length);
      }
    }

    listItem.checked = undefined;

    const data = listItem.data || (listItem.data = {});
    data.hName = 'li';
    const hProperties = data.hProperties || (data.hProperties = {});

    hProperties.className = ['glint-task'];
    hProperties['data-state'] = state;

    for (const [key, value] of Object.entries(attrs)) {
      hProperties[`data-${key}`] = value;
    }

    const icons: Record<string, string> = {
      open: '🟦',
      done: '✅',
      progress: '🏃',
      waiting: '⌛',
      blocked: '⛔',
      cancelled: '🚫',
    };

    const checkboxNode: CustomTextNode = {
      type: 'text',
      data: {
        hName: 'span',
        hProperties: { className: ['glint-task-check'], title: 'Task state' },
        hChildren: [{ type: 'text', value: icons[state] || '🟦' }],
      },
      value: '',
    };

    const hasMeta = Boolean(
      attrs.due ||
        attrs.assignee ||
        attrs.priority ||
        attrs.created ||
        attrs.completed ||
        attrs.scheduled,
    );
    const pill = (
      className: string,
      value: string,
      extra?: Record<string, string>,
    ): HASTElement => ({
      type: 'element',
      tagName: 'span',
      properties: { className: [className], ...extra },
      children: [{ type: 'text', value }],
    });
    const metaChildren: HASTElement[] = [];
    if (attrs.priority) {
      metaChildren.push(pill('meta-priority', `#${attrs.priority}`, { dataPriority: attrs.priority }));
    }
    if (attrs.assignee) metaChildren.push(pill('meta-assignee', `@${attrs.assignee}`));
    if (attrs.due) metaChildren.push(pill('meta-due', `due:${attrs.due}`));
    if (attrs.scheduled) metaChildren.push(pill('meta-scheduled', `plan:${attrs.scheduled}`));

    const metaNode: CustomTextNode | null = hasMeta
      ? {
          type: 'text',
          data: {
            hName: 'span',
            hProperties: { className: ['glint-task-meta'] },
            hChildren: metaChildren,
          },
          value: '',
        }
      : null;

    const contentRow: CustomParagraphNode = {
      type: 'paragraph',
      data: {
        hName: 'div',
        hProperties: { className: ['glint-task-content-row'] },
      },
      children: (
        [
          {
            type: 'paragraph',
            data: { hName: 'span', hProperties: { className: ['glint-task-content'] } },
            children: paragraph.children.filter((c) => {
              if ((c as { type: string }).type === 'checkbox') return false;
              if (c.type === 'html' && (c as { value: string }).value.includes('<input')) {
                return false;
              }
              return true;
            }),
          } as CustomParagraphNode,
          metaNode,
        ] satisfies (CustomParagraphNode | CustomTextNode | null)[]
      ).filter((item): item is CustomParagraphNode | CustomTextNode => item !== null),
    };

    const headerNode: CustomParagraphNode = {
      type: 'paragraph',
      data: {
        hName: 'div',
        hProperties: { className: ['glint-task-header'] },
      },
      children: [checkboxNode, contentRow],
    };

    const subtasks = listItem.children.filter((c) => c !== paragraph);
    listItem.children = [headerNode as unknown as BlockContent, ...subtasks];

    return CONTINUE;
  },
};
