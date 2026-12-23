import { expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { runChunk } from '../helpers';
import { pluginTest } from './pins';

pluginTest('telescope.nvim finds a file with rg and opens it', { pins: ['telescope.nvim', 'plenary.nvim'], fixme: 'the finder returns no entry (first seen as a Lua 5.1 yield failure; still fails after #430), see #431' }, async (ctx) => {
  ctx.installStart('plenary.nvim');
  ctx.installStart('telescope.nvim');
  ctx.writeInit(`require('telescope').setup({})
`);
  await ctx.open();
  const dir = ctx.daemon.workdir;
  const file = path.join(dir, 'telescope-needle-408.txt');
  fs.writeFileSync(file, 'found by telescope\n');
  const res = await runChunk<{ name: string; status: string }>(
    ctx.page,
    ctx.daemon,
    `
require('telescope.builtin').find_files({ cwd = ${JSON.stringify(dir)}, find_command = { 'rg', '--files' } })
vim.wait(10000, function() return vim.bo.filetype == 'TelescopePrompt' end, 50)
local prompt = vim.api.nvim_get_current_buf()
vim.api.nvim_feedkeys('telescope-needle-408', 'nx', false)
local picker = require('telescope.actions.state').get_current_picker(prompt)
vim.wait(15000, function()
  local e = picker:get_selection()
  return e ~= nil and tostring(e[1] or e.value):find('telescope-needle-408', 1, true) ~= nil
end, 50)
local e = picker:get_selection()
local status = e and tostring(e[1] or e.value) or 'none'
require('telescope.actions').select_default(prompt)
vim.wait(5000, function() return vim.api.nvim_buf_get_name(0):find('telescope-needle-408', 1, true) ~= nil end, 50)
return { name = vim.api.nvim_buf_get_name(0), status = status }
`,
    60_000,
  );
  expect(res.status).toContain('telescope-needle-408.txt');
  expect(res.name).toBe(file);
});
