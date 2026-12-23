import { expect } from '@playwright/test';
import { runChunk } from '../helpers';
import { pluginTest } from './pins';

pluginTest('mini.nvim: mini.surround and mini.ai edit the buffer', { pins: ['mini.nvim'] }, async (ctx) => {
  ctx.installStart('mini.nvim');
  ctx.writeInit(`require('mini.surround').setup()
require('mini.ai').setup()
`);
  await ctx.open();
  const res = await runChunk<{ surround: string; ai: string }>(
    ctx.page,
    ctx.daemon,
    `
local function line() return vim.api.nvim_get_current_line() end
vim.api.nvim_buf_set_lines(0, 0, -1, false, { 'foo bar' })
vim.api.nvim_win_set_cursor(0, { 1, 0 })
vim.cmd('normal saiw"')
local surround = line()
-- mini.ai: the argument text object, which Neovim does not have.
vim.api.nvim_buf_set_lines(0, 0, -1, false, { 'f(one, two)' })
vim.api.nvim_win_set_cursor(0, { 1, 3 })
vim.cmd('normal dia')
return { surround = surround, ai = line() }
`,
  );
  expect(res.surround).toBe('"foo" bar');
  expect(res.ai).toBe('f(, two)');
});
