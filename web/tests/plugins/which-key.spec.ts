import { expect } from '@playwright/test';
import { runChunk } from '../helpers';
import { pluginTest } from './pins';

pluginTest('which-key.nvim lists a mapping in its popup', { pins: ['which-key.nvim'] }, async (ctx) => {
  ctx.installStart('which-key.nvim');
  ctx.writeInit(`vim.g.mapleader = ' '
require('which-key').setup({})
vim.keymap.set('n', '<leader>q', function() end, { desc = 'Suite mapping' })
`);
  await ctx.open();
  const res = await runChunk<{ popup: string }>(
    ctx.page,
    ctx.daemon,
    `
local text
local esc = vim.api.nvim_replace_termcodes('<Esc>', true, false, true)
-- show() reads keys in a loop until a key closes the popup, so a timer checks it and sends Escape.
local timer = vim.uv.new_timer()
local started = vim.uv.now()
timer:start(200, 200, vim.schedule_wrap(function()
  for _, win in ipairs(vim.api.nvim_list_wins()) do
    local buf = vim.api.nvim_win_get_buf(win)
    if vim.bo[buf].filetype == 'wk' then
      text = table.concat(vim.api.nvim_buf_get_lines(buf, 0, -1, false), '\\n')
    end
  end
  if text or vim.uv.now() - started > 15000 then
    timer:stop()
    vim.api.nvim_feedkeys(esc, 't', false)
  end
end))
require('which-key').show({ keys = '<leader>' })
return { popup = text or '' }
`,
    30_000,
  );
  expect(res.popup).toContain('Suite mapping');
});
