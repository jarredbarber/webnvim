// Adapted from jarredbarber/glint (src/renderer/title.ts)

import katex from 'katex';
import { escapeHtml } from './html';

export function renderTitle(title: string, macros: Record<string, string> = {}): string {
  const keyed = Object.fromEntries(
    Object.entries(macros).map(([k, v]) => [k.startsWith('\\') ? k : `\\${k}`, v]),
  );
  return title
    .split(/(\$[^$]+\$)/)
    .map((part) => {
      const math = part.match(/^\$([^$]+)\$$/);
      if (!math) return escapeHtml(part);
      try {
        return katex.renderToString(math[1], {
          throwOnError: false,
          macros: keyed,
          strict: false,
        });
      } catch {
        return escapeHtml(part);
      }
    })
    .join('');
}
