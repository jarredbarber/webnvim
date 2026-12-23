import { expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { runChunk } from '../helpers';
import { pluginTest } from './pins';

pluginTest('neo-tree.nvim shows a directory and opens a file', { pins: ['neo-tree.nvim', 'plenary.nvim', 'nui.nvim'] }, async (ctx) => {
  ctx.installStart('plenary.nvim');
  ctx.installStart('nui.nvim');
  ctx.installStart('neo-tree.nvim');
  ctx.writeInit(`require('neo-tree').setup({
  enable_git_status = false,
  enable_diagnostics = false,
  default_component_configs = { icon = { folder_closed = '+', folder_open = '-', folder_empty = '=', default = '*' }, git_status = { symbols = {} } },
})
`);
  await ctx.open();
  const dir = ctx.daemon.workdir;
  const file = path.join(dir, 'neotree-needle-408.txt');
  fs.writeFileSync(file, 'found by neo-tree\n');
  const res = await runChunk<{ tree: boolean; name: string }>(
    ctx.page,
    ctx.daemon,
    `
require('neo-tree.command').execute({ action = 'focus', dir = ${JSON.stringify(dir)}, source = 'filesystem' })
local function find() return vim.fn.search('neotree-needle-408', 'w') end
local tree = vim.wait(15000, function() return vim.bo.filetype == 'neo-tree' and vim.fn.search('neotree-needle-408', 'w') > 0 end, 50)
if tree then
  vim.api.nvim_feedkeys(vim.keycode('<CR>'), 'x', false)
  vim.wait(10000, function() return vim.api.nvim_buf_get_name(0):find('neotree-needle-408', 1, true) ~= nil end, 50)
end
return { tree = tree, name = vim.api.nvim_buf_get_name(0) }
`,
    60_000,
  );
  expect(res.tree).toBe(true);
  expect(res.name).toBe(file);
});
