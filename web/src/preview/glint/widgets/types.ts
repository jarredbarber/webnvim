// Adapted from jarredbarber/glint (src/widgets/types.ts)

import type { Node, Parent } from 'unist';
import type { VisitorResult } from 'unist-util-visit';
import type { Text, Paragraph } from 'mdast';
import type { Element as HASTElement, Text as HASTText } from 'hast';

export interface WidgetHandler {
  match: (node: Node) => boolean;
  transform: (
    node: Node,
    index: number | undefined,
    parent: Parent | undefined,
  ) => VisitorResult | void;
}

export type { HASTElement, HASTText };
export type CustomTextNode = Text;

export interface CustomParagraphNode extends Omit<Paragraph, 'children'> {
  children: Node[];
}
