import { expect, test } from '@playwright/test';
import { decodeHostFile, encodeHostFile } from '../src/mobile/text';

const encoder = new TextEncoder();
const BOM = [0xef, 0xbb, 0xbf];

function withBom(text: string): Uint8Array {
  const body = encoder.encode(text);
  const out = new Uint8Array(BOM.length + body.byteLength);
  out.set(BOM, 0);
  out.set(body, BOM.length);
  return out;
}

function expectDecoded(bytes: Uint8Array) {
  const res = decodeHostFile(bytes);
  expect(res.ok).toBe(true);
  if (!res.ok) throw new Error(res.error);
  return res.file;
}

test('round-trips pure CRLF and pure LF byte-for-byte with and without BOM and trailing newline', () => {
  const cases: Array<{ bytes: Uint8Array; hasBom: boolean; eol: '\n' | '\r\n' }> = [
    { bytes: encoder.encode(''), hasBom: false, eol: '\n' },
    { bytes: withBom(''), hasBom: true, eol: '\n' },
    { bytes: encoder.encode('single'), hasBom: false, eol: '\n' },
    { bytes: encoder.encode('a\nb'), hasBom: false, eol: '\n' },
    { bytes: encoder.encode('a\nb\n'), hasBom: false, eol: '\n' },
    { bytes: withBom('a\nb'), hasBom: true, eol: '\n' },
    { bytes: withBom('a\nb\n'), hasBom: true, eol: '\n' },
    { bytes: encoder.encode('a\r\nb'), hasBom: false, eol: '\r\n' },
    { bytes: encoder.encode('a\r\nb\r\n'), hasBom: false, eol: '\r\n' },
    { bytes: withBom('a\r\nb'), hasBom: true, eol: '\r\n' },
    { bytes: withBom('a\r\nb\r\n'), hasBom: true, eol: '\r\n' },
    { bytes: encoder.encode('single\r\n'), hasBom: false, eol: '\r\n' },
  ];

  for (const c of cases) {
    const file = expectDecoded(c.bytes);
    expect(file.hasBom).toBe(c.hasBom);
    expect(file.eol).toBe(c.eol);
    expect(Buffer.from(encodeHostFile(file.text, file.hasBom))).toEqual(Buffer.from(c.bytes));
  }
});

test('selects dominant EOL without double-counting CRLF and normalizes mixed endings', () => {
  // CRLF majority (2 CRLF vs 1 LF) -> CRLF
  const crlfMajority = expectDecoded(encoder.encode('a\r\nb\r\nc\nd'));
  expect(crlfMajority.eol).toBe('\r\n');
  expect(crlfMajority.text).toBe('a\r\nb\r\nc\r\nd');

  // LF majority (1 CRLF vs 2 LF) -> LF
  const lfMajority = expectDecoded(encoder.encode('a\r\nb\nc\nd'));
  expect(lfMajority.eol).toBe('\n');
  expect(lfMajority.text).toBe('a\nb\nc\nd');

  // Exact tie (1 CRLF vs 1 LF) -> LF
  const tie = expectDecoded(encoder.encode('a\r\nb\nc'));
  expect(tie.eol).toBe('\n');
  expect(tie.text).toBe('a\nb\nc');

  // Single CRLF with BOM and mixed LF -> preserves BOM, normalizes to LF on tie
  const bomTie = expectDecoded(withBom('a\r\nb\nc\n'));
  expect(bomTie.hasBom).toBe(true);
  expect(bomTie.eol).toBe('\n');
  expect(bomTie.text).toBe('a\nb\nc\n');
  expect(Buffer.from(encodeHostFile(bomTie.text, bomTie.hasBom))).toEqual(
    Buffer.from(withBom('a\nb\nc\n')),
  );
});

test('normalizes bare CR line endings consistently', () => {
  // Bare CR only -> defaults to LF
  const crOnly = expectDecoded(encoder.encode('a\rb\rc'));
  expect(crOnly.eol).toBe('\n');
  expect(crOnly.text).toBe('a\nb\nc');

  // CRLF majority with bare CR -> CRLF
  const crlfWithCr = expectDecoded(encoder.encode('a\r\nb\rc'));
  expect(crlfWithCr.eol).toBe('\r\n');
  expect(crlfWithCr.text).toBe('a\r\nb\r\nc');

  // LF majority with bare CR -> LF
  const lfWithCr = expectDecoded(encoder.encode('a\nb\rc'));
  expect(lfWithCr.eol).toBe('\n');
  expect(lfWithCr.text).toBe('a\nb\nc');
});
