import { expect } from '@playwright/test';
import { runChunk } from '../helpers';
import { pluginTest } from './pins';

pluginTest('snacks.nvim opens a scratch buffer and a notification', { pins: ['snacks.nvim'] }, async (ctx) => {
  ctx.installStart('snacks.nvim');
  ctx.writeInit(`require('snacks').setup({ scratch = { enabled = true }, notifier = { enabled = true } })
`);
  await ctx.open();
  const res = await runChunk<{ scratch: boolean; notified: boolean }>(
    ctx.page,
    ctx.daemon,
    `
local Snacks = require('snacks')
local win = Snacks.scratch.open({ ft = 'lua', name = 'smoke' })
vim.api.nvim_buf_set_lines(win.buf, 0, -1, false, { 'print(1)' })
local scratch = vim.api.nvim_buf_get_lines(win.buf, 0, -1, false)[1] == 'print(1)' and vim.bo[win.buf].filetype == 'lua'
Snacks.notifier.notify('smoke-notice', 'info')
vim.wait(5000, function() return #Snacks.notifier.get_history() > 0 end, 50)
local notified = false
for _, n in ipairs(Snacks.notifier.get_history()) do
  if n.msg == 'smoke-notice' then notified = true end
end
return { scratch = scratch, notified = notified }
`,
    30_000,
  );
  expect(res.scratch).toBe(true);
  expect(res.notified).toBe(true);
});
