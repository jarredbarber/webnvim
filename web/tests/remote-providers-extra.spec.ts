import { expect } from '@playwright/test';
import { runChunk } from './helpers';
import { pluginTest, succeeds } from './plugins/pins';

const RUBY_PLUGIN = `Neovim.plugin do |plug|
  plug.function(:FromRuby, sync: true) do |nvim|
    nvim.current.line = 'from ruby'
    nvim.eval('1 + 2')
  end
end
`;

pluginTest(
  'Ruby remote plugin runs on the host and calls back',
  {
    tools: ['ruby', 'neovim-ruby-host'],
  },
  async (ctx) => {
    ctx.writeConfigFile('rplugin/ruby/plugin.rb', RUBY_PLUGIN);
    ctx.writeInit('');
    await ctx.open();
    await runChunk(ctx.page, ctx.daemon, "vim.cmd('UpdateRemotePlugins') return {}", 45_000);
    await ctx.open();
    const res = await runChunk<{ result: number; line: string; eval: number }>(
      ctx.page,
      ctx.daemon,
      `return { result = vim.fn.FromRuby(), line = vim.api.nvim_get_current_line(), eval = vim.fn.rubyeval('1 + 1') }`,
      45_000,
    );
    expect(res).toEqual({ result: 3, line: 'from ruby', eval: 2 });
  },
);

// The Perl provider test has no `rplugin` file. `perleval()` is a request to the host.
pluginTest(
  'Perl provider evaluates code on the host',
  {
    tools: ['perl'],
    needs: () => (succeeds('perl', ['-MNeovim::Ext', '-e', '1']) ? undefined : 'needs the Perl module `Neovim::Ext`'),
  },
  async (ctx) => {
    ctx.writeInit('');
    await ctx.open();
    const res = await runChunk<{ eval: number }>(
      ctx.page,
      ctx.daemon,
      `return { eval = vim.fn.perleval('1 + 2') }`,
      45_000,
    );
    expect(res.eval).toBe(3);
  },
);
