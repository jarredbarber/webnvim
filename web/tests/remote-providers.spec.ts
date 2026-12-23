import { test, expect, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { openEditor, runNvimLua, startDaemon, type DaemonHandle } from './helpers';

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

/** Runs a Lua chunk that fills `out`, and returns `out`. */
async function runChunk(page: Page, daemon: DaemonHandle, name: string, body: string) {
  const chunk = path.join(daemon.workdir, `${name}.lua`);
  const out = path.join(daemon.workdir, `${name}.json`);
  fs.writeFileSync(
    chunk,
    `local out = {}\n${body}\nvim.bo.modified = false\nvim.fn.writefile({ vim.json.encode(out) }, ${JSON.stringify(out)})`,
  );
  await runNvimLua(page, `require('webnvim.vfs').clear_all(); dofile(${JSON.stringify(chunk)})`);
  let result: Record<string, unknown> = {};
  await expect
    .poll(
      () => {
        try {
          result = JSON.parse(fs.readFileSync(out, 'utf8'));
          return true;
        } catch {
          return false;
        }
      },
      { timeout: 45_000 },
    )
    .toBe(true);
  return result;
}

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
    await runChunk(page, daemon, 'update', "vim.cmd('UpdateRemotePlugins')");

    // A new Neovim loads the manifest from the host at startup.
    await openEditor(page, daemon.url, viewport);
    const res = await runChunk(
      page,
      daemon,
      'call',
      `
out.python = { vim.fn.FromPython(), vim.api.nvim_get_current_line() }
out.node = { vim.fn.FromNode(), vim.api.nvim_get_current_line() }
vim.cmd('checkhealth vim.provider')
-- The report arrives after the checks of the host end.
vim.wait(30000, function() return vim.fn.search('Ruby provider', 'nw') > 0 end)
out.health = table.concat(vim.api.nvim_buf_get_lines(0, 0, -1, false), '\\n')
`,
    );
    expect(res.python).toEqual([2, 'from python']);
    expect(res.node).toEqual([4, 'from node']);
    const health = String(res.health);
    for (const provider of ['Python 3', 'Node.js']) {
      const section = health.split(`${provider} provider`)[1]?.split(' provider (')[0];
      expect(section).toContain('OK');
      expect(section).not.toMatch(/ERROR|WARNING/);
    }
  } finally {
    await daemon.stop();
  }
});
