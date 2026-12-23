import { expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { runChunk } from '../helpers';
import { pluginTest } from './pins';

// The source is `cmp-nvim-lsp` with clangd as the host server. The test skips if the host has no `clangd`.
const SOURCE = 'int webnvim_unique_function(void) { return 1; }\nint main(void) {\n  return webnvim_uniq\n}\n';

pluginTest(
  'nvim-cmp completes an item from a host language server',
  { pins: ['nvim-cmp', 'cmp-nvim-lsp', 'nvim-lspconfig'], tools: ['clangd'] },
  async (ctx) => {
    ctx.installStart('nvim-lspconfig');
    ctx.installStart('nvim-cmp');
    ctx.installStart('cmp-nvim-lsp');
    ctx.writeInit(`vim.lsp.config('clangd', {
  cmd = { 'clangd', '--background-index=false' },
  capabilities = require('cmp_nvim_lsp').default_capabilities(),
})
vim.lsp.enable('clangd')
require('cmp').setup({
  completion = { autocomplete = false },
  sources = { { name = 'nvim_lsp' } },
  mapping = {},
})
`);
    const file = path.join(ctx.daemon.workdir, 'comp.c');
    fs.writeFileSync(path.join(ctx.daemon.workdir, 'compile_flags.txt'), '');
    fs.writeFileSync(file, SOURCE);
    await ctx.open();
    // A typed `:lua` command cannot run in Insert mode, so a timer inside Neovim does the completion
    // and writes the result to a file of the host.
    const out = path.join(ctx.daemon.workdir, 'cmp-result.json');
    await runChunk(
      ctx.page,
      ctx.daemon,
      `
vim.cmd.edit(${JSON.stringify(file)})
vim.wait(60000, function() return #vim.lsp.get_clients({ bufnr = 0 }) > 0 end, 100)
vim.api.nvim_win_set_cursor(0, { 3, 20 })
vim.cmd('startinsert!')
local cmp = require('cmp')
local deadline = vim.uv.now() + 60000
local timer = vim.uv.new_timer()
timer:start(500, 1000, vim.schedule_wrap(function()
  if vim.api.nvim_get_mode().mode ~= 'i' then return end
  local words = {}
  for _, e in ipairs(cmp.core.view:get_entries() or {}) do words[#words + 1] = e:get_word() end
  if #words == 0 and vim.uv.now() < deadline then
    -- The server may still parse the file, so ask again until it answers.
    cmp.complete()
    return
  end
  timer:stop()
  local client = vim.lsp.get_clients({ bufnr = 0 })[1]
  vim.fn.writefile({ vim.json.encode({ client = client and client.name, words = words }) }, ${JSON.stringify(out)})
  vim.cmd.stopinsert()
end))
return {}
`,
      90_000,
    );
    let res: { client?: string; words: string[] } | undefined;
    await expect
      .poll(
        () => {
          try {
            res = JSON.parse(fs.readFileSync(out, 'utf8')) as { client?: string; words: string[] };
          } catch {
            res = undefined;
          }
          return res !== undefined;
        },
        { timeout: 90_000 },
      )
      .toBe(true);
    expect(res?.client).toBe('clangd');
    expect(res?.words).toContain('webnvim_unique_function');
  },
);
