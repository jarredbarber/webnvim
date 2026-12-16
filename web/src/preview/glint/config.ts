// Adapted from jarredbarber/glint (src/config.ts)

export const AVAILABLE_COLOR_SCHEMES = [
  'catppuccin-mocha',
  'nord',
  'github-light',
] as const;

export type GlintColorScheme = (typeof AVAILABLE_COLOR_SCHEMES)[number];

export interface GlintConfig {
  colorScheme: string;
  baseFile: string;
  'latex-macros'?: Record<string, string>;
}

export function readLatexMacros(
  frontmatter: Record<string, unknown>,
): Record<string, string> | undefined {
  const value = frontmatter['latex-macros'];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;

  const entries = Object.entries(value).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string',
  );
  return entries.length ? Object.fromEntries(entries) : undefined;
}

export const DEFAULTS: GlintConfig = {
  colorScheme: 'catppuccin-mocha',
  baseFile: 'README.md',
};
