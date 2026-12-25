export const MAX_MOBILE_FILE_BYTES = 1024 * 1024;

export interface DecodedTextFile {
  text: string;
  hasBom: boolean;
  eol: '\n' | '\r\n';
}

export type DecodeFileResult = { ok: true; file: DecodedTextFile } | { ok: false; error: string };

const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const utf8Encoder = new TextEncoder();
const LINE_BREAK_RE = /\r\n|\n|\r/g;

function detectDominantEol(text: string): '\n' | '\r\n' {
  let crlf = 0;
  let lf = 0;
  for (const match of text.matchAll(LINE_BREAK_RE)) {
    if (match[0] === '\r\n') crlf += 1;
    else if (match[0] === '\n') lf += 1;
  }
  return crlf > lf ? '\r\n' : '\n';
}

export function decodeHostFile(bytes: Uint8Array): DecodeFileResult {
  if (bytes.byteLength > MAX_MOBILE_FILE_BYTES) {
    return { ok: false, error: 'Files larger than 1 MiB cannot be opened on mobile.' };
  }
  if (bytes.includes(0)) {
    return { ok: false, error: 'Binary files cannot be opened in the mobile editor.' };
  }
  let raw: string;
  try {
    raw = utf8Decoder.decode(bytes);
  } catch {
    return { ok: false, error: 'This file is not valid UTF-8 and cannot be opened.' };
  }
  const hasBom = raw.startsWith('\uFEFF');
  const body = hasBom ? raw.slice(1) : raw;
  const eol = detectDominantEol(body);
  const text = body.replace(LINE_BREAK_RE, eol);
  return { ok: true, file: { text, hasBom, eol } };
}

export function encodeHostFile(docText: string, hasBom: boolean): Uint8Array {
  return utf8Encoder.encode(hasBom ? `\uFEFF${docText}` : docText);
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function isDirectoryMode(mode: number): boolean {
  return (mode & 0o170000) === 0o040000;
}

export function isReadOnlyMode(mode: number): boolean {
  return (mode & 0o222) === 0;
}

function fileName(filePath: string): string {
  const idx = filePath.lastIndexOf('/');
  return idx >= 0 ? filePath.slice(idx + 1) : filePath;
}

export function isMarkdownFile(filePath: string): boolean {
  return /\.(md|markdown|mkd|mdx)$/i.test(fileName(filePath));
}

export function isProseFile(filePath: string): boolean {
  return /\.(md|markdown|mkd|mdx|txt|text)$/i.test(fileName(filePath));
}

export function copyCandidatePath(filePath: string, attempt: number): string {
  const suffix = attempt <= 1 ? '.conflict' : `.conflict-${attempt}`;
  const slashIdx = filePath.lastIndexOf('/');
  const dir = slashIdx >= 0 ? filePath.slice(0, slashIdx + 1) : '';
  const name = slashIdx >= 0 ? filePath.slice(slashIdx + 1) : filePath;
  const dotIdx = name.lastIndexOf('.');
  if (dotIdx > 0) {
    return `${dir}${name.slice(0, dotIdx)}${suffix}${name.slice(dotIdx)}`;
  }
  return `${dir}${name}${suffix}`;
}
