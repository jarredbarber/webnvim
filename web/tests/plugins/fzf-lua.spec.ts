import { expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { runChunk } from '../helpers';
import { pluginTest } from './pins';

pluginTest('fzf-lua finds a file with fzf and opens it', { pins: ['fzf-lua'], fixme: 'the host shell cannot read the script in tempname(), see #432' }, async (ctx) => {
  ctx.installStart('fzf-lua');
  ctx.writeInit(`require('fzf-lua').setup({})
`);
  await ctx.open();
  const dir = ctx.daemon.workdir;
  const file = path.join(dir, 'fzflua-needle-408.txt');
  fs.writeFileSync(file, 'found by fzf-lua\n');
  // `--select-1` makes fzf pick the only match and exit, so that no key input is needed.
  await runChunk(
    ctx.page,
    ctx.daemon,
    `
require('fzf-lua').files({ cwd = ${JSON.stringify(dir)}, query = 'fzflua-needle-408', fzf_opts = { ['--select-1'] = true, ['--exit-0'] = true } })
vim.wait(30000, function() return vim.api.nvim_buf_get_name(0):find('fzflua-needle-408', 1, true) ~= nil end, 50)
return {}
`,
    60_000,
  );
  const name = await runChunk<{ name: string }>(ctx.page, ctx.daemon, `return { name = vim.api.nvim_buf_get_name(0) }`);
  expect(name.name).toBe(file);
});
