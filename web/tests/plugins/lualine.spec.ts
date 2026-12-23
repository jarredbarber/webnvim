import { expect } from '@playwright/test';
import { runChunk } from '../helpers';
import { pluginTest } from './pins';

pluginTest('lualine.nvim renders a custom component in the statusline', { pins: ['lualine.nvim'] }, async (ctx) => {
  ctx.installStart('lualine.nvim');
  ctx.writeInit(`require('lualine').setup({
  options = { icons_enabled = false },
  sections = { lualine_a = { function() return 'SUITE' end } },
})
`);
  await ctx.open();
  const res = await runChunk<{ statusline: string; option: string }>(
    ctx.page,
    ctx.daemon,
    `
local line = require('lualine').statusline(true)
return {
  statusline = vim.api.nvim_eval_statusline(line, {}).str,
  option = vim.o.statusline,
}
`,
  );
  expect(res.statusline).toContain('SUITE');
  expect(res.option).toContain('lualine');
});
