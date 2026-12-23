import { expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { runChunk } from '../helpers';
import { pluginTest } from './pins';

pluginTest('oil.nvim renames and creates files on the host', { pins: ['oil.nvim'] }, async (ctx) => {
  ctx.installStart('oil.nvim');
  ctx.writeInit(`require('oil').setup({ skip_confirm_for_simple_edits = true })
`);
  await ctx.open();
  const dir = ctx.daemon.workdir;
  await runChunk(
    ctx.page,
    ctx.daemon,
    `
require('oil').open(${JSON.stringify(dir)})
vim.wait(10000, function() return vim.bo.filetype == 'oil' and vim.fn.search('note.txt', 'nw') > 0 end, 50)
local lines = vim.api.nvim_buf_get_lines(0, 0, -1, false)
for i, l in ipairs(lines) do
  if l:find('note.txt', 1, true) then lines[i] = l:gsub('note.txt', 'renamed.txt') end
end
table.insert(lines, 'created.txt')
vim.api.nvim_buf_set_lines(0, 0, -1, false, lines)
require('oil').save({ confirm = false })
return {}
`,
    30_000,
  );
  await expect
    .poll(() => [fs.existsSync(path.join(dir, 'renamed.txt')), fs.existsSync(path.join(dir, 'created.txt')), fs.existsSync(ctx.daemon.targetFile)], {
      timeout: 20_000,
    })
    .toEqual([true, true, false]);
  expect(fs.readFileSync(path.join(dir, 'renamed.txt'), 'utf8')).toBe('hello world\n');
});
