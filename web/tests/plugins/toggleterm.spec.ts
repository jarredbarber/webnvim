import { expect } from '@playwright/test';
import { runChunk } from '../helpers';
import { pluginTest } from './pins';

pluginTest('toggleterm.nvim runs a command in a pty job on the host', { pins: ['toggleterm.nvim'], tools: ['sh'] }, async (ctx) => {
  ctx.installStart('toggleterm.nvim');
  ctx.writeInit(`require('toggleterm').setup({ shell = 'sh' })
`);
  await ctx.open();
  const res = await runChunk<{ text: string; tty: boolean }>(
    ctx.page,
    ctx.daemon,
    `
local Terminal = require('toggleterm.terminal').Terminal
local term = Terminal:new({ cmd = 'echo toggle-$((20+22)); test -t 1 && echo is-a-tty', close_on_exit = false })
term:open()
local buf = term.bufnr
vim.wait(15000, function()
  return table.concat(vim.api.nvim_buf_get_lines(buf, 0, -1, false), '\\n'):find('is%-a%-tty') ~= nil
end, 50)
local text = table.concat(vim.api.nvim_buf_get_lines(buf, 0, -1, false), '\\n')
return { text = text, tty = text:find('is%-a%-tty') ~= nil }
`,
    30_000,
  );
  expect(res.text).toContain('toggle-42');
  expect(res.tty).toBe(true);
});
