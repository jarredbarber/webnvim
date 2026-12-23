import { expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { runChunk } from '../helpers';
import { pluginTest } from './pins';

pluginTest('gitsigns.nvim finds a hunk with the host git', { pins: ['gitsigns.nvim'], fixme: 'yield across pcall fails in Lua 5.1, see #427' }, async (ctx) => {
  const repo = path.join(ctx.daemon.workdir, 'repo');
  fs.mkdirSync(repo);
  const git = (...args: string[]): void => {
    execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
      stdio: 'pipe',
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
    });
  };
  git('init', '-q');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\ntwo\nthree\n');
  git('add', 'a.txt');
  git('commit', '-q', '-m', 'init');

  ctx.installStart('gitsigns.nvim');
  ctx.writeInit(`require('gitsigns').setup({})
`);
  await ctx.open();
  const res = await runChunk<{ attached: boolean; hunks: number; type: string; head: string }>(
    ctx.page,
    ctx.daemon,
    `
vim.cmd('edit ' .. vim.fn.fnameescape(${JSON.stringify(path.join(repo, 'a.txt'))}))
vim.wait(15000, function() return vim.b.gitsigns_status_dict ~= nil and vim.b.gitsigns_status_dict.head ~= nil end, 50)
vim.api.nvim_buf_set_lines(0, 1, 2, false, { 'TWO' })
vim.wait(15000, function()
  local h = require('gitsigns').get_hunks()
  return h ~= nil and #h > 0
end, 50)
local hunks = require('gitsigns').get_hunks() or {}
local d = vim.b.gitsigns_status_dict or {}
return { attached = d.head ~= nil, hunks = #hunks, type = hunks[1] and hunks[1].type or '', head = d.head or '' }
`,
    40_000,
  );
  expect(res.attached).toBe(true);
  expect(res.hunks).toBe(1);
  expect(res.type).toBe('change');
});
