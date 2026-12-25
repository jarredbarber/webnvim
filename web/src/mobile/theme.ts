import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import type { Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { tags } from '@lezer/highlight';

const catppuccinTheme = EditorView.theme(
  {
    '&': {
      color: '#cdd6f4',
      backgroundColor: '#1e1e2e',
      fontSize: '16px',
    },
    '.cm-content': {
      caretColor: '#f5e0dc',
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', monospace",
      lineHeight: '1.55',
      padding: '12px 14px 24px',
    },
    '.cm-cursor, .cm-dropCursor': {
      borderLeftColor: '#f5e0dc',
    },
    '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
      backgroundColor: 'rgba(137, 180, 250, 0.28)',
    },
    '.cm-activeLine': {
      backgroundColor: 'rgba(49, 50, 68, 0.45)',
    },
    '.cm-gutters': {
      backgroundColor: '#181825',
      color: '#6c7086',
      border: 'none',
      borderRight: '1px solid #313244',
    },
    '.cm-activeLineGutter': {
      backgroundColor: 'rgba(49, 50, 68, 0.55)',
      color: '#cdd6f4',
    },
  },
  { dark: true },
);

const catppuccinHighlight = HighlightStyle.define([
  { tag: tags.keyword, color: '#cba6f7' },
  { tag: [tags.name, tags.deleted, tags.character, tags.propertyName, tags.macroName], color: '#cdd6f4' },
  { tag: [tags.function(tags.variableName), tags.labelName], color: '#89b4fa' },
  { tag: [tags.color, tags.constant(tags.name), tags.standard(tags.name)], color: '#fab387' },
  { tag: [tags.definition(tags.name), tags.separator], color: '#cdd6f4' },
  { tag: [tags.typeName, tags.className, tags.number, tags.changed, tags.annotation, tags.modifier, tags.self, tags.namespace], color: '#f9e2af' },
  { tag: [tags.operator, tags.operatorKeyword, tags.url, tags.escape, tags.regexp, tags.link, tags.special(tags.string)], color: '#89dceb' },
  { tag: [tags.meta, tags.comment], color: '#6c7086', fontStyle: 'italic' },
  { tag: tags.strong, fontWeight: 'bold', color: '#f38ba8' },
  { tag: tags.emphasis, fontStyle: 'italic', color: '#f38ba8' },
  { tag: tags.strikethrough, textDecoration: 'line-through' },
  { tag: tags.link, color: '#89b4fa', textDecoration: 'underline' },
  { tag: tags.heading, fontWeight: 'bold', color: '#89b4fa' },
  { tag: [tags.atom, tags.bool, tags.special(tags.variableName)], color: '#fab387' },
  { tag: [tags.processingInstruction, tags.string, tags.inserted], color: '#a6e3a1' },
  { tag: tags.invalid, color: '#f38ba8' },
]);

export const mobileEditorTheme: Extension = [
  catppuccinTheme,
  syntaxHighlighting(catppuccinHighlight),
];
