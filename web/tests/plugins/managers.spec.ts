import { expect } from '@playwright/test';
import { runChunk } from '../helpers';
import { pluginTest } from './pins';

// Both managers clone with the `git` of the host. The source is the pinned checkout in the cache,
// so that the test needs the network only once.

pluginTest('lazy.nvim loads a plugin and runs its config', { pins: ['lazy.nvim', 'mini.nvim'] }, async (ctx) => {
  const lazy = ctx.installStart('lazy.nvim');
  const mini = ctx.installStart('mini.nvim');
  ctx.writeInit(`vim.opt.rtp:prepend(${JSON.stringify(lazy)})
require('lazy').setup({
  { dir = ${JSON.stringify(mini)}, name = 'mini.nvim', config = function() require('mini.surround').setup() end },
}, { lockfile = vim.fn.stdpath('state') .. '/lazy-lock.json', install = { missing = false }, checker = { enabled = false }, change_detection = { enabled = false }, rocks = { enabled = false } })
`);
  await ctx.open();
  const res = await runChunk<{ surround: string; loaded: boolean }>(
    ctx.page,
    ctx.daemon,
    `
vim.api.nvim_buf_set_lines(0, 0, -1, false, { 'foo bar' })
vim.api.nvim_win_set_cursor(0, { 1, 0 })
vim.cmd('normal saiw"')
return { surround = vim.api.nvim_get_current_line(), loaded = require('lazy.core.config').plugins['mini.nvim']._.loaded ~= nil }
`,
  );
  expect(res).toEqual({ surround: '"foo" bar', loaded: true });
});

// Known limit, #417: the clone task of lazy.nvim yields across a C-call boundary on Lua 5.1.
pluginTest(
  'lazy.nvim installs a plugin with host git and loads it',
  { pins: ['lazy.nvim', 'mini.nvim'], fixme: 'lazy.nvim cannot install on Lua 5.1, see #417' },
  async (ctx) => {
  const lazy = ctx.installStart('lazy.nvim');
  const mini = ctx.checkout('mini.nvim');
  ctx.writeInit(`vim.opt.rtp:prepend(${JSON.stringify(lazy)})
require('lazy').setup({
  { name = 'mini.nvim', url = ${JSON.stringify(`file://${mini}`)}, commit = '0ba9b9911720938f22d7c0bbdd6fd116888f6ddd', lazy = true },
}, { lockfile = vim.fn.stdpath('state') .. '/lazy-lock.json', install = { missing = false }, checker = { enabled = false }, change_detection = { enabled = false }, rocks = { enabled = false } })
`);
  await ctx.open();
  const res = await runChunk<{ installed: boolean; surround: string; head: string }>(
    ctx.page,
    ctx.daemon,
    `
local lazy = require('lazy')
lazy.install({ wait = true, show = false, plugins = { 'mini.nvim' } })
lazy.load({ plugins = { 'mini.nvim' } })
require('mini.surround').setup()
vim.api.nvim_buf_set_lines(0, 0, -1, false, { 'foo bar' })
vim.api.nvim_win_set_cursor(0, { 1, 0 })
vim.cmd('normal saiw"')
local dir = require('lazy.core.config').plugins['mini.nvim'].dir
return {
  installed = vim.uv.fs_stat(dir .. '/.git') ~= nil,
  surround = vim.api.nvim_get_current_line(),
  head = vim.trim(vim.fn.system({ 'git', '-C', dir, 'rev-parse', 'HEAD' })),
}
`,
    90_000,
  );
  expect(res.installed).toBe(true);
  expect(res.head).toBe('0ba9b9911720938f22d7c0bbdd6fd116888f6ddd');
  expect(res.surround).toBe('"foo" bar');
  },
);

pluginTest('vim.pack installs a pinned plugin with host git and loads it', { pins: ['mini.nvim'] }, async (ctx) => {
  const mini = ctx.checkout('mini.nvim');
  ctx.writeInit('');
  await ctx.open();
  const res = await runChunk<{ rev: string; surround: string }>(
    ctx.page,
    ctx.daemon,
    `
vim.pack.add({ { src = ${JSON.stringify(`file://${mini}`)}, name = 'mini.nvim', version = '0ba9b9911720938f22d7c0bbdd6fd116888f6ddd' } }, { confirm = false })
require('mini.surround').setup()
vim.api.nvim_buf_set_lines(0, 0, -1, false, { 'foo bar' })
vim.api.nvim_win_set_cursor(0, { 1, 0 })
vim.cmd('normal saiw"')
local info = vim.pack.get({ 'mini.nvim' })[1]
return { rev = info.rev, surround = vim.api.nvim_get_current_line() }
`,
    90_000,
  );
  expect(res.rev).toBe('0ba9b9911720938f22d7c0bbdd6fd116888f6ddd');
  expect(res.surround).toBe('"foo" bar');
});
