import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { runNvimCommand, runNvimLua, startDaemon, waitForSystemConnected } from './helpers';

// `fixtures/tree-sitter-json.wasm` is the unmodified asset of the official release:
// https://github.com/tree-sitter/tree-sitter-json/releases/tag/v0.24.8 (MIT)
const JSON_GRAMMAR = path.join(import.meta.dirname, 'fixtures', 'tree-sitter-json.wasm');

/** A module that imports `env.memory` and a function `env.nope`, which `nvim.wasm` does not have. */
const MISSING_SYMBOL_MODULE = Buffer.from([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  // dylink.0: no memory and no table
  0x00, 0x0f, 0x08, 0x64, 0x79, 0x6c, 0x69, 0x6e, 0x6b, 0x2e, 0x30, 0x01, 0x04, 0, 0, 0, 0,
  // types: () -> ()
  0x01, 0x04, 0x01, 0x60, 0x00, 0x00,
  // imports
  0x02, 0x1a, 0x02,
  0x03, 0x65, 0x6e, 0x76, 0x04, 0x6e, 0x6f, 0x70, 0x65, 0x00, 0x00,
  0x03, 0x65, 0x6e, 0x76, 0x06, 0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 0x02, 0x00, 0x00,
]);

test('E2E: a grammar .wasm from the host config parses, and a bad file gives a Lua error', async ({
  page,
}) => {
  const daemon = await startDaemon();
  const config = path.join(daemon.workdir, '.config', 'nvim');
  const parserDir = path.join(config, 'parser');
  const queryDir = path.join(config, 'queries', 'json');
  fs.mkdirSync(parserDir, { recursive: true });
  fs.mkdirSync(queryDir, { recursive: true });
  fs.copyFileSync(JSON_GRAMMAR, path.join(parserDir, 'json.so'));
  fs.writeFileSync(path.join(parserDir, 'garbage.so'), 'not a wasm module\n');
  fs.writeFileSync(path.join(parserDir, 'missing.so'), MISSING_SYMBOL_MODULE);
  fs.writeFileSync(
    path.join(queryDir, 'highlights.scm'),
    '(pair key: (_) @property)\n(number) @number\n',
  );
  fs.writeFileSync(path.join(daemon.workdir, 'data.json'), '{"answer": 42}\n');

  const out = path.join(daemon.workdir, 'out.txt');
  const result = async (): Promise<string> => {
    await expect.poll(() => fs.existsSync(out) && fs.readFileSync(out, 'utf8')).toBeTruthy();
    const text = fs.readFileSync(out, 'utf8').trim();
    fs.rmSync(out);
    return text;
  };
  const writeResult = `vim.fn.writefile({ r }, ${JSON.stringify(out)})`;
  // The captures of the key and of the number.
  const captures = [
    `local function at(col) local c = vim.treesitter.get_captures_at_pos(0, 0, col)`,
    `return c[1] and c[1].capture or 'none' end`,
    `vim.treesitter.get_parser(0, 'json'):parse(true)`,
    `local r = at(2) .. ' ' .. at(11)`,
    writeResult,
  ].join(' ');

  try {
    await page.goto(daemon.url, { waitUntil: 'domcontentloaded' });
    await waitForSystemConnected(page);
    await page.locator('#editor-canvas').click();
    await runNvimCommand(page, ':edit data.json');

    await runNvimLua(page, `vim.treesitter.start(0, 'json') ${captures}`);
    expect(await result()).toBe('property number');

    for (const [lang, message] of [
      ['garbage', 'uv_dlopen'],
      ['missing', 'does not provide: nope'],
    ]) {
      // A second load reports the same error.
      for (let attempt = 0; attempt < 2; attempt++) {
        await runNvimLua(
          page,
          `local ok, err = pcall(vim.treesitter.language.add, '${lang}') local r = tostring(ok) .. ' ' .. tostring(err):gsub('\\n', ' ') ${writeResult}`,
        );
        const text = await result();
        expect(text).toMatch(/^false /);
        expect(text).toContain(message);
      }
    }

    await runNvimLua(page, captures);
    expect(await result()).toBe('property number');
  } finally {
    await daemon.stop();
  }
});
