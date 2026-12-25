import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import type { Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { tags } from '@lezer/highlight';

import type { PreviewColors } from '../net/protocol';
import type { ResolvedMobileTheme } from './settingsStore';

interface MobilePalette {
  dark: boolean;
  bg: string;
  surface: string;
  surfaceAlt: string;
  border: string;
  text: string;
  muted: string;
  subtle: string;
  accent: string;
  caret: string;
  selection: string;
  activeLine: string;
  activeLineGutter: string;
  ok: string;
  warn: string;
  danger: string;
  mauve: string;
  peach: string;
  sky: string;
}

/**
 * Shared Catppuccin Mocha (dark) and Latte (light) palettes for `/mobile/`.
 * Matches the CSS custom properties in `web/mobile/index.html`.
 */
export const MOBILE_PALETTES: Record<ResolvedMobileTheme, MobilePalette> = {
  dark: {
    dark: true,
    bg: '#1e1e2e',
    surface: '#181825',
    surfaceAlt: '#313244',
    border: '#45475a',
    text: '#cdd6f4',
    muted: '#a6adc8',
    subtle: '#6c7086',
    accent: '#89b4fa',
    caret: '#f5e0dc',
    selection: 'rgba(137, 180, 250, 0.28)',
    activeLine: 'rgba(49, 50, 68, 0.45)',
    activeLineGutter: 'rgba(49, 50, 68, 0.55)',
    ok: '#a6e3a1',
    warn: '#f9e2af',
    danger: '#f38ba8',
    mauve: '#cba6f7',
    peach: '#fab387',
    sky: '#89dceb',
  },
  light: {
    dark: false,
    bg: '#eff1f5',
    surface: '#e6e9ef',
    surfaceAlt: '#ccd0da',
    border: '#bcc0cc',
    text: '#4c4f69',
    muted: '#6c6f85',
    subtle: '#8c8fa1',
    accent: '#1e66f5',
    caret: '#dc8a78',
    selection: 'rgba(30, 102, 245, 0.2)',
    activeLine: 'rgba(204, 208, 218, 0.42)',
    activeLineGutter: 'rgba(204, 208, 218, 0.6)',
    ok: '#40a02b',
    warn: '#df8e1d',
    danger: '#d20f39',
    mauve: '#8839ef',
    peach: '#fe640b',
    sky: '#04a5e5',
  },
};

function hexToInt(hex: string): number {
  return Number.parseInt(hex.slice(1), 16);
}

export function previewColorsForTheme(theme: ResolvedMobileTheme): PreviewColors {
  const p = MOBILE_PALETTES[theme];
  return {
    dark: p.dark,
    bg: hexToInt(p.bg),
    fg: hexToInt(p.text),
    heading: hexToInt(p.accent),
    link: hexToInt(p.accent),
    code_bg: hexToInt(p.surface),
    border: hexToInt(p.border),
    muted: hexToInt(p.muted),
  };
}

export function themeMetaColor(theme: ResolvedMobileTheme): string {
  return MOBILE_PALETTES[theme].bg;
}

function buildEditorTheme(theme: ResolvedMobileTheme): Extension {
  const p = MOBILE_PALETTES[theme];
  const cmTheme = EditorView.theme(
    {
      '&': {
        color: p.text,
        backgroundColor: p.bg,
      },
      '.cm-content': {
        caretColor: p.caret,
        fontFamily:
          "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', monospace",
        lineHeight: '1.55',
        padding: '12px 14px 24px',
      },
      '.cm-cursor, .cm-dropCursor': {
        borderLeftColor: p.caret,
      },
      '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
        backgroundColor: p.selection,
      },
      '.cm-activeLine': {
        backgroundColor: p.activeLine,
      },
      '.cm-gutters': {
        backgroundColor: p.surface,
        color: p.subtle,
        border: 'none',
        borderRight: `1px solid ${p.surfaceAlt}`,
      },
      '.cm-activeLineGutter': {
        backgroundColor: p.activeLineGutter,
        color: p.text,
      },
    },
    { dark: p.dark },
  );

  const highlight = HighlightStyle.define([
    { tag: tags.keyword, color: p.mauve },
    {
      tag: [tags.name, tags.deleted, tags.character, tags.propertyName, tags.macroName],
      color: p.text,
    },
    { tag: [tags.function(tags.variableName), tags.labelName], color: p.accent },
    { tag: [tags.color, tags.constant(tags.name), tags.standard(tags.name)], color: p.peach },
    { tag: [tags.definition(tags.name), tags.separator], color: p.text },
    {
      tag: [
        tags.typeName,
        tags.className,
        tags.number,
        tags.changed,
        tags.annotation,
        tags.modifier,
        tags.self,
        tags.namespace,
      ],
      color: p.warn,
    },
    {
      tag: [
        tags.operator,
        tags.operatorKeyword,
        tags.url,
        tags.escape,
        tags.regexp,
        tags.link,
        tags.special(tags.string),
      ],
      color: p.sky,
    },
    { tag: [tags.meta, tags.comment], color: p.subtle, fontStyle: 'italic' },
    { tag: tags.strong, fontWeight: 'bold', color: p.danger },
    { tag: tags.emphasis, fontStyle: 'italic', color: p.danger },
    { tag: tags.strikethrough, textDecoration: 'line-through' },
    { tag: tags.link, color: p.accent, textDecoration: 'underline' },
    { tag: tags.heading, fontWeight: 'bold', color: p.accent },
    { tag: [tags.atom, tags.bool, tags.special(tags.variableName)], color: p.peach },
    { tag: [tags.processingInstruction, tags.string, tags.inserted], color: p.ok },
    { tag: tags.invalid, color: p.danger },
  ]);

  return [cmTheme, syntaxHighlighting(highlight)];
}

const DARK_EDITOR_THEME = buildEditorTheme('dark');
const LIGHT_EDITOR_THEME = buildEditorTheme('light');

export function mobileEditorTheme(theme: ResolvedMobileTheme): Extension {
  return theme === 'light' ? LIGHT_EDITOR_THEME : DARK_EDITOR_THEME;
}

export function mobileEditorFontSize(fontSizePx: number): Extension {
  return EditorView.theme({
    '&': {
      fontSize: `${fontSizePx}px`,
    },
  });
}
