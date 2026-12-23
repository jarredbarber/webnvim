import { expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { runChunk } from '../helpers';
import { pluginTest } from './pins';

// clangd is the host server. The test skips if the host has no `clangd`.
const SOURCE = 'int main(void) {\n  int x = undefined_name;\n  return x;\n}\n';

pluginTest('nvim-lspconfig attaches clangd and gets diagnostics', { pins: ['nvim-lspconfig'], tools: ['clangd'] }, async (ctx) => {
  ctx.installStart('nvim-lspconfig');
  ctx.writeInit(`vim.lsp.config('clangd', { cmd = { 'clangd', '--background-index=false' } })
vim.lsp.enable('clangd')
`);
  const file = path.join(ctx.daemon.workdir, 'main.c');
  fs.writeFileSync(path.join(ctx.daemon.workdir, 'compile_flags.txt'), '');
  fs.writeFileSync(file, SOURCE);
  await ctx.open();
  const res = await runChunk<{ client?: string; messages: string[] }>(
    ctx.page,
    ctx.daemon,
    `
vim.cmd.edit(${JSON.stringify(file)})
local bufnr = vim.api.nvim_get_current_buf()
vim.wait(60000, function() return #vim.diagnostic.get(bufnr) > 0 end, 100)
local client = vim.lsp.get_clients({ bufnr = bufnr })[1]
local messages = {}
for _, d in ipairs(vim.diagnostic.get(bufnr)) do messages[#messages + 1] = d.message end
return { client = client and client.name, messages = messages }
`,
    90_000,
  );
  expect(res.client).toBe('clangd');
  expect(res.messages.join('\n')).toContain('undefined_name');
});
