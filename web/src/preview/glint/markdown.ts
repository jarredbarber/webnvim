// Adapted from jarredbarber/glint (src/markdown.ts) for browser-native execution.

export interface ParsedMarkdown {
  content: string;
  title: string | null;
  frontmatter: Record<string, unknown>;
  contentStartLine: number;
}

function fixDisplayMath(content: string): string {
  const lines = content.split('\n');

  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(\s*)\$\$\s*(.+?)\s*\$\$(\s*)$/);
    if (!m) continue;
    const hasBlankBefore = i > 0 && lines[i - 1].trim() === '';
    const hasBlankAfter = i < lines.length - 1 && lines[i + 1].trim() === '';
    if (hasBlankBefore && hasBlankAfter) {
      lines[i - 1] = m[1] + '$$';
      lines[i] = m[2];
      lines[i + 1] = '$$';
    }
  }

  return lines.join('\n');
}

function parseFrontmatterValue(rawValue: string): unknown {
  const unquote = (value: string) => value.replace(/^["']|["']$/g, '').trim();
  const value = rawValue.trim();
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value.startsWith('[') && value.endsWith(']')) {
    return value
      .slice(1, -1)
      .split(',')
      .map((item) => unquote(item))
      .filter(Boolean);
  }
  return unquote(value);
}

export function parseFrontmatterLite(block: string): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  let nestedMap: Record<string, unknown> | null = null;
  const lines = block.split('\n');

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const nested = line.match(/^\s+([\w-]+)\s*:\s*(.+)$/);
    if (nested && nestedMap) {
      nestedMap[nested[1]] = parseFrontmatterValue(nested[2]);
      continue;
    }

    const topLevel = line.match(/^([\w-]+)\s*:\s*(.*)$/);
    if (!topLevel) {
      nestedMap = null;
      continue;
    }

    const [, key, rawValue] = topLevel;
    const trimmed = rawValue.trim();
    if (/^[>|][-+\d]*$/.test(trimmed)) {
      const folded = trimmed[0] === '>';
      const collected: string[] = [];
      while (i + 1 < lines.length && (lines[i + 1].trim() === '' || /^\s/.test(lines[i + 1]))) {
        collected.push(lines[++i].trim());
      }
      data[key] = collected.join(folded ? ' ' : '\n').trim();
      nestedMap = null;
    } else if (trimmed === '') {
      nestedMap = {};
      data[key] = nestedMap;
    } else {
      data[key] = parseFrontmatterValue(rawValue);
      nestedMap = null;
    }
  }
  return data;
}

export function parseMarkdown(raw: string, stripH1: boolean = true): ParsedMarkdown {
  const normalized = raw.replace(/\r\n/g, '\n');
  let frontmatter: Record<string, unknown> = {};
  let content = normalized;
  let contentStartLine = 1;

  if (normalized.startsWith('---')) {
    const endOfFrontmatter = normalized.indexOf('\n---', 3);
    if (endOfFrontmatter !== -1) {
      const frontmatterText = normalized.substring(0, endOfFrontmatter + 4);
      contentStartLine = frontmatterText.split('\n').length + 1;
      frontmatter = parseFrontmatterLite(normalized.substring(3, endOfFrontmatter));
      content = normalized.substring(endOfFrontmatter + 4).replace(/^\n/, '');
    }
  }

  content = fixDisplayMath(content);

  let title: string | null = null;
  let additionalLinesStripped = 0;

  const h1Match = content.match(/^#\s+(.+)$/m);
  if (h1Match && h1Match.index !== undefined) {
    title = h1Match[1].trim();

    if (stripH1) {
      const beforeH1 = content.substring(0, h1Match.index);
      const h1LineInContent = beforeH1.split('\n').length;

      const lines = content.split('\n');
      lines.splice(h1LineInContent - 1, 1);

      let leadingBlanks = 0;
      while (leadingBlanks < lines.length && lines[leadingBlanks].trim() === '') {
        leadingBlanks++;
      }
      if (leadingBlanks > 0) {
        lines.splice(0, leadingBlanks);
      }

      content = lines.join('\n');
      additionalLinesStripped = 1 + leadingBlanks;
    }
  }

  return {
    content,
    title,
    frontmatter,
    contentStartLine: contentStartLine + additionalLinesStripped,
  };
}
