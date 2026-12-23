import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { runChunk } from '../helpers';
import { pluginTest } from './pins';

// The unmodified release asset of tree-sitter-json v0.24.8, as in `treesitter-grammars.spec.ts`.
const JSON_GRAMMAR = path.join(import.meta.dirname, '..', 'fixtures', 'tree-sitter-json.wasm');

pluginTest('nvim-treesitter queries highlight with a wasm grammar', { pins: ['nvim-treesitter'] }, async (ctx) => {
  ctx.installStart('nvim-treesitter');
  const parser = path.join(ctx.daemon.workdir, '.config', 'nvim', 'parser');
  fs.mkdirSync(parser, { recursive: true });
  fs.copyFileSync(JSON_GRAMMAR, path.join(parser, 'json.so'));
  ctx.writeInit(`require('nvim-treesitter.configs').setup({ highlight = { enable = true } })
`);
  await ctx.open();
  const res = await runChunk<{ key: string; number: string; query: string }>(
    ctx.page,
    ctx.daemon,
    `
vim.api.nvim_buf_set_lines(0, 0, -1, false, { '{"answer": 42}' })
vim.bo.filetype = 'json'
vim.wait(5000, function() return require('vim.treesitter.highlighter').active[vim.api.nvim_get_current_buf()] ~= nil end, 50)
local p, perr = vim.treesitter.get_parser(0, 'json', { error = false })
if not p then return { key = tostring(perr), number = '', query = '' } end
p:parse(true)
local function at(col)
  local c = vim.treesitter.get_captures_at_pos(0, 0, col)
  return c[#c] and c[#c].capture or 'none'
end
-- The query file is the one of nvim-treesitter, not of Neovim.
local files = vim.treesitter.query.get_files('json', 'highlights')
return { key = at(2), number = at(11), query = files[1] or '' }
`,
  );
  expect(res.query).toContain('nvim-treesitter');
  expect(res.key).not.toBe('none');
  expect(res.number).toBe('number');
});

// A native parser is a host `.so` or `.dylib`, which `nvim.wasm` cannot load (#406). The test shows
// that `:TSInstall` runs on the host and builds a file, and that Neovim then cannot load it. If it
// loads one day, this test fails, and the README must lose the limit.
pluginTest(
  'nvim-treesitter :TSInstall builds a native parser that cannot load (#406)',
  { pins: ['nvim-treesitter'], tools: ['cc', 'curl', 'tar'], timeout: 180_000 },
  async (ctx) => {
    ctx.installStart('nvim-treesitter');
    ctx.writeInit(`require('nvim-treesitter.install').prefer_git = false
`);
    await ctx.open();
    const res = await runChunk<{ built: boolean; load: string }>(
      ctx.page,
      ctx.daemon,
      `
vim.cmd('TSInstallSync json')
local files = vim.api.nvim_get_runtime_file('parser/json.so', true)
local ok, err = pcall(vim.treesitter.language.add, 'json')
return { built = #files > 0, load = ok and 'loaded' or tostring(err) }
`,
      150_000,
    );
    test.skip(!res.built, `:TSInstall built no parser, possibly no network: ${res.load.split('\n')[0]}`);
    expect(res.load).toContain('need to see wasm magic number');
  },
);
