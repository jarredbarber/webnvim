import { expect } from '@playwright/test';
import { runChunk } from '../helpers';
import { pluginTest } from './pins';

// The formatter is `tr`, so the host needs no formatter such as `stylua` or `prettier`.
pluginTest('conform.nvim formats the buffer with a host tool', { pins: ['conform.nvim'], tools: ['tr'] }, async (ctx) => {
  ctx.installStart('conform.nvim');
  ctx.writeInit(`require('conform').setup({
  formatters_by_ft = { text = { 'upper' } },
  formatters = { upper = { command = 'tr', args = { 'a-z', 'A-Z' }, stdin = true } },
})
`);
  await ctx.open();
  const res = await runChunk<{ ok: boolean; line: string }>(
    ctx.page,
    ctx.daemon,
    `
local ok = require('conform').format({ async = false, timeout_ms = 20000, lsp_format = 'never' })
return { ok = ok, line = vim.api.nvim_buf_get_lines(0, 0, 1, false)[1] }
`,
    30_000,
  );
  expect(res.ok).toBe(true);
  expect(res.line).toBe('HELLO WORLD');
});
