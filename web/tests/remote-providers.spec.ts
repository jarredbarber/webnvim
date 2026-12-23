import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { openEditor, runChunk, startDaemon } from './helpers';

/** The daemon inherits the environment of the test, so it sees the same packages. */
function hostHasProviders(): boolean {
  try {
    execFileSync('pynvim-python', ['-c', 'import pynvim'], { stdio: 'ignore' });
    const root = execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim();
    return fs.existsSync(path.join(root, 'neovim', 'bin', 'cli.js'));
  } catch {
    return false;
  }
}

test.skip(!hostHasProviders(), 'needs `pynvim-python` on PATH and the global npm package `neovim`');

const PYTHON_PLUGIN = `import pynvim

@pynvim.plugin
class Plugin:
    def __init__(self, nvim):
        self.nvim = nvim

    @pynvim.function('FromPython', sync=True)
    def run(self, args):
        self.nvim.current.line = 'from python'
        return self.nvim.eval('1 + 1')
`;

const NODE_PLUGIN = `module.exports = (plugin) => {
  plugin.registerFunction('FromNode', async () => {
    await plugin.nvim.setLine('from node');
    return await plugin.nvim.eval('2 + 2');
  }, { sync: true });
};
`;

test('Python and Node remote plugins run on the host and call back', async ({ page }) => {
  test.setTimeout(120_000);
  const daemon = await startDaemon();
  try {
    const config = path.join(daemon.workdir, '.config', 'nvim');
    fs.mkdirSync(path.join(config, 'rplugin', 'python3'), { recursive: true });
    fs.mkdirSync(path.join(config, 'rplugin', 'node'), { recursive: true });
    fs.writeFileSync(path.join(config, 'init.lua'), "vim.o.messagesopt = 'wait:0,history:500'\n");
    fs.writeFileSync(path.join(config, 'rplugin', 'python3', 'plugin.py'), PYTHON_PLUGIN);
    fs.writeFileSync(path.join(config, 'rplugin', 'node', 'plugin.js'), NODE_PLUGIN);
    const viewport = { width: 1024, height: 700 };
    await openEditor(page, daemon.url, viewport);
    await runChunk(page, daemon, "vim.cmd('UpdateRemotePlugins') return {}", 45_000);

    // A new Neovim loads the manifest from the host at startup.
    await openEditor(page, daemon.url, viewport);
    const res = await runChunk(
      page,
      daemon,
      `
local out = {}
out.python = { vim.fn.FromPython(), vim.api.nvim_get_current_line() }
out.node = { vim.fn.FromNode(), vim.api.nvim_get_current_line() }
vim.cmd('checkhealth vim.provider')
-- The report arrives after the checks of the host end.
vim.wait(30000, function() return vim.fn.search('Ruby provider', 'nw') > 0 end)
out.health = table.concat(vim.api.nvim_buf_get_lines(0, 0, -1, false), '\\n')
return out
`,
      45_000,
    );
    expect(res.python).toEqual([2, 'from python']);
    expect(res.node).toEqual([4, 'from node']);
    // The detection results. The report also asks PyPI and npm for the latest releases, so its
    // warnings depend on the network and on the age of the host packages.
    expect(res.health).toMatch(/pynvim version: \d/);
    expect(res.health).toMatch(/Nvim node\.js host: \S+cli\.js/);
  } finally {
    await daemon.stop();
  }
});
