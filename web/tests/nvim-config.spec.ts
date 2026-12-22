import { test, expect } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DAEMON_BIN,
  STATIC_DIR,
  readCanvasPixel,
  runNvimCommand,
  runNvimLua,
  waitForAnimationsSettled,
  waitForCanvasText,
  waitForSystemConnected,
} from './helpers';
import { WorkerTransport, type WorkerLike } from '../src/net';

class MockWorker implements WorkerLike {
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: ErrorEvent) => void) | null = null;
  readonly posted: unknown[] = [];

  postMessage(message: unknown): void {
    this.posted.push(message);
  }

  terminate(): void {}
}

interface ConfigDaemonHandle {
  url: string;
  workdir: string;
  initLuaFile: string;
  noteFile: string;
  stop: () => Promise<void>;
}

async function startConfiguredDaemon(): Promise<ConfigDaemonHandle> {
  if (!fs.existsSync(DAEMON_BIN)) {
    throw new Error(`Daemon binary not found at ${DAEMON_BIN}; run cargo build -p webnvim-daemon`);
  }
  if (!fs.existsSync(path.join(STATIC_DIR, 'index.html'))) {
    throw new Error(`Frontend dist not found at ${STATIC_DIR}; run npm run build`);
  }

  const rawWorkdir = fs.mkdtempSync(path.join(os.tmpdir(), 'webnvim-cfg-e2e-'));
  const workdir = fs.realpathSync(rawWorkdir);

  const dotfilesNvimDir = path.join(workdir, 'dotfiles', 'nvim', '.config', 'nvim');
  const colorsDir = path.join(dotfilesNvimDir, 'colors');
  const packLuaDir = path.join(
    workdir,
    '.local',
    'share',
    'nvim',
    'site',
    'pack',
    'webtest',
    'start',
    'hello',
    'lua',
    'hello',
  );
  const lazyLuaDir = path.join(
    workdir,
    '.local',
    'share',
    'nvim',
    'lazy',
    'lazydemo',
    'lua',
    'lazydemo',
  );

  fs.mkdirSync(colorsDir, { recursive: true });
  fs.mkdirSync(packLuaDir, { recursive: true });
  fs.mkdirSync(lazyLuaDir, { recursive: true });
  fs.mkdirSync(path.join(workdir, '.config'), { recursive: true });
  fs.symlinkSync('../dotfiles/nvim/.config/nvim', path.join(workdir, '.config', 'nvim'));

  fs.writeFileSync(
    path.join(packLuaDir, 'init.lua'),
    [
      'local M = {}',
      'function M.setup()',
      "  vim.g.pack_plugin_ok = 'pack-ok'",
      'end',
      'return M',
      '',
    ].join('\n'),
    'utf8',
  );

  fs.writeFileSync(
    path.join(lazyLuaDir, 'init.lua'),
    [
      'local M = {}',
      'function M.setup()',
      "  vim.g.lazy_plugin_ok = 'lazy-ok'",
      'end',
      'return M',
      '',
    ].join('\n'),
    'utf8',
  );

  fs.writeFileSync(
    path.join(workdir, '.local', 'share', 'nvim', 'lazy', 'lazydemo', 'lazydemo-scm-1.rockspec'),
    'package = "polluted"\n',
    'utf8',
  );

  fs.writeFileSync(
    path.join(colorsDir, 'webtest.lua'),
    [
      "vim.cmd('hi clear')",
      "vim.g.colors_name = 'webtest'",
      "vim.api.nvim_set_hl(0, 'Normal', { fg = '#abcdef', bg = '#123456' })",
      "vim.api.nvim_set_hl(0, 'MsgArea', { fg = '#abcdef', bg = '#123456' })",
      '',
    ].join('\n'),
    'utf8',
  );

  const initLuaFile = path.join(dotfilesNvimDir, 'init.lua');
  fs.writeFileSync(
    initLuaFile,
    [
      'vim.g.webnvim_env_at_init = vim.env.WEBNVIM',
      "vim.g.host_config_version = 'v1'",
      "vim.g.v1_only_flag = 'present-in-v1'",
      "vim.opt.rtp:prepend(vim.fn.stdpath('data') .. '/lazy/lazydemo')",
      "require('hello').setup()",
      "require('lazydemo').setup()",
      "vim.cmd.colorscheme('webtest')",
      '',
    ].join('\n'),
    'utf8',
  );

  const noteFile = path.join(workdir, 'note.txt');
  fs.writeFileSync(noteFile, 'host note line 1\n', 'utf8');

  const child: ChildProcess = spawn(
    DAEMON_BIN,
    [
      '--host',
      '127.0.0.1',
      '--port',
      '0',
      '--workspace',
      workdir,
      '--static-dir',
      STATIC_DIR,
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, RUST_LOG: 'info' },
    },
  );

  const url = await new Promise<string>((resolve, reject) => {
    let logs = '';
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for daemon startup. Logs:\n${logs}`));
    }, 10_000);

    const onData = (chunk: Buffer): void => {
      logs += chunk.toString('utf8');
      const match = logs.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    };

    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Daemon exited early (${code}). Logs:\n${logs}`));
    });
  });

  return {
    url,
    workdir,
    initLuaFile,
    noteFile,
    stop: async () => {
      child.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
        setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, 2_000);
      });
      fs.rmSync(workdir, { recursive: true, force: true });
    },
  };
}

test('WorkerTransport forwards nvimConfigFiles in worker init message', () => {
  const workers: MockWorker[] = [];
  const transport = new WorkerTransport({
    workspaceRoot: '/tmp/demo-ws',
    nvimConfigFiles: {
      '.config/nvim/init.lua': 'vim.g.test = 1\n',
      '.local/share/nvim/site/pack/p/start/m/lua/m.lua': 'return {}\n',
    },
    createWorker: () => {
      const w = new MockWorker();
      workers.push(w);
      return w;
    },
  });

  transport.connect();
  expect(workers).toHaveLength(1);
  const initMsg = workers[0].posted[0] as {
    type: string;
    workspaceRoot: string | null;
    nvimConfigFiles?: Record<string, string>;
  };
  expect(initMsg.type).toBe('init');
  expect(initMsg.workspaceRoot).toBe('/tmp/demo-ws');
  expect(initMsg.nvimConfigFiles).toEqual({
    '.config/nvim/init.lua': 'vim.g.test = 1\n',
    '.local/share/nvim/site/pack/p/start/m/lua/m.lua': 'return {}\n',
  });
  transport.close();
});

test('E2E: host symlinked config, pure-Lua plugins, colorscheme, VFS, Exec RPC, and reload updates', async ({
  page,
}) => {
  const daemon = await startConfiguredDaemon();
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      errors.push(`console.error: ${msg.text()}`);
    }
  });

  try {
    // Verify GET /api/nvim-config returns symlinked config and plugins with COOP/COEP headers.
    const cfgResp = await fetch(`${daemon.url}/api/nvim-config`);
    expect(cfgResp.ok).toBe(true);
    expect(cfgResp.headers.get('cross-origin-opener-policy')).toBe('same-origin');
    expect(cfgResp.headers.get('cross-origin-embedder-policy')).toBe('require-corp');
    const cfgJson = (await cfgResp.json()) as {
      workspace_root: string;
      files: Record<string, string>;
      truncated: boolean;
    };
    expect(cfgJson.workspace_root).toBe(daemon.workdir);
    expect(Object.keys(cfgJson.files).sort()).toEqual([
      '.config/nvim/colors/webtest.lua',
      '.config/nvim/init.lua',
      '.local/share/nvim/lazy/lazydemo/lazydemo-scm-1.rockspec',
      '.local/share/nvim/lazy/lazydemo/lua/lazydemo/init.lua',
      '.local/share/nvim/site/pack/webtest/start/hello/lua/hello/init.lua',
    ]);
    expect(cfgJson.truncated).toBe(false);

    await page.setViewportSize({ width: 1024, height: 700 });
    await page.goto(`${daemon.url}/?host_fs=0`, { waitUntil: 'domcontentloaded' });
    await waitForSystemConnected(page);
    await waitForAnimationsSettled(page);

    const canvas = page.locator('#editor-canvas');
    await canvas.click();

    // 1. Verify init.lua, vim.env.WEBNVIM == "1", site/pack plugin, lazy plugin, colorscheme, and :pwd == workspaceRoot.
    await runNvimCommand(
      page,
      `:echo g:webnvim_env_at_init . '|' . g:colors_name . '|' . g:pack_plugin_ok . '|' . g:lazy_plugin_ok . '|' . g:host_config_version . '|' . getcwd()`,
    );
    await waitForCanvasText(page, `1|webtest|pack-ok|lazy-ok|v1|${daemon.workdir}`);
    await runNvimCommand(page, `:pwd`);
    await waitForCanvasText(page, daemon.workdir);
    expect(daemon.workdir).not.toBe('/');

    // 1b. Verify LuaJIT compat shims (jit, ffi, bit, and Lua 5.2-style env loaders) work on Lua 5.1 WASM.
    await runNvimLua(
      page,
      [
        `local has_ffi, ffi = pcall(require, 'ffi')`,
        `local ver_ok = (has_ffi and jit and type(jit.version) == 'string' and jit.version_num == 20100 and jit.status() == false)`,
        `ffi.cdef('typedef struct { long tv_sec; long tv_nsec; } nanotime;')`,
        `local ts = ffi.new('nanotime[1]')`,
        `local rc = ffi.C.clock_gettime(0, ts)`,
        `local bit_ok = (bit.band(0xff, 0x0f) == 0x0f and bit.bor(0x10, 0x01) == 0x11 and bit.bxor(0xff, 0x0f) == 0xf0 and bit.lshift(1, 4) == 16 and bit.rshift(16, 2) == 4 and bit.arshift(-4, 1) == -2 and bit.tobit(0xffffffff) == -1 and bit.tohex(0xab, 4) == '00ab')`,
        `local ffi_ok = (rc == 0 and ffi.sizeof('nanotime') == 8 and type(ts[0].tv_sec) == 'number' and ts[0].tv_sec == ts.tv_sec and (ts[0].tv_sec > 0 or ts[0].tv_nsec > 0))`,
        `local env1 = {}; assert(loadfile(vim.fn.stdpath('data') .. '/lazy/lazydemo/lazydemo-scm-1.rockspec', nil, env1))()`,
        `local env2 = {}; assert(load("package = 'polluted2'", 't', 't', env2))()`,
        `local env3 = {}; assert(loadstring("package = 'polluted3'", 'ts', env3))()`,
        `local env_ok = (env1.package == 'polluted' and env2.package == 'polluted2' and env3.package == 'polluted3' and type(_G.package) == 'table' and type(_G.package.loaded) == 'table')`,
        `vim.g._luajit_compat = (ver_ok and ffi_ok and bit_ok and env_ok) and 'compat-ok' or 'compat-bad'`,
      ].join('; '),
    );
    await runNvimCommand(page, `:echo g:_luajit_compat`);
    await waitForCanvasText(page, 'compat-ok');

    // 1c. Verify :!echo bang-ok executes cleanly via Exec without sh error.
    await runNvimCommand(page, `:!echo bang-ok`);
    await waitForCanvasText(page, 'bang-ok');
    await waitForCanvasText(page, '[exit 0]');
    await runNvimCommand(page, `:close`);

    // Verify custom colorscheme background (#123456) rendered on the WebGL2 canvas.
    const bgPixel = await readCanvasPixel(page, 950, 20);
    expect(bgPixel[0]).toBe(0x12);
    expect(bgPixel[1]).toBe(0x34);
    expect(bgPixel[2]).toBe(0x56);

    // 2. Verify plain :e / :w and :enew + :w remote VFS against webnvim-daemon.
    await runNvimCommand(page, `:e note.txt`);
    await waitForCanvasText(page, 'host note line 1');
    await runNvimLua(page, `vim.api.nvim_buf_set_lines(0, 0, -1, false, {'edited with host cfg'})`);
    await runNvimCommand(page, `:w`);
    await expect.poll(() => fs.readFileSync(daemon.noteFile, 'utf8')).toBe('edited with host cfg\n');

    await runNvimCommand(page, `:enew`);
    await runNvimLua(page, `vim.api.nvim_buf_set_lines(0, 0, -1, false, {'new scratch file'})`);
    await runNvimCommand(page, `:w scratch.txt`);
    const scratchFile = path.join(daemon.workdir, 'scratch.txt');
    await expect.poll(() => fs.readFileSync(scratchFile, 'utf8')).toBe('new scratch file\n');

    // 3. Verify vim.fn.system, vim.system():wait(), and vim.fn.jobstart Exec RPC.
    await runNvimLua(
      page,
      `local s1 = vim.trim(vim.fn.system('echo sys-ok')); local s2 = vim.trim(vim.system({'echo', 'vim-sys-ok'}, { text = true }):wait().stdout or ''); local j_out = {}; local jid = vim.fn.jobstart({'echo', 'job-ok'}, { on_stdout = function(_, d) for _, l in ipairs(d) do if l ~= '' then table.insert(j_out, l) end end end }); vim.fn.jobwait({jid}, 5000); vim.g._exec_check = s1 .. '|' .. s2 .. '|' .. table.concat(j_out, ',')`,
    );
    await runNvimCommand(page, `:echo g:_exec_check`);
    await waitForCanvasText(page, 'sys-ok|vim-sys-ok|job-ok');

    // 4. Write state to stdpath('state') + sync IDBFS, then update host init.lua and reload.
    await runNvimLua(
      page,
      `local st = vim.fn.stdpath('state'); vim.fn.mkdir(st, 'p'); vim.fn.writefile({'state-survived'}, st .. '/marker.txt')`,
    );
    await runNvimCommand(page, `:WebnvimSyncFs`);
    await waitForCanvasText(page, 'synced persistent filesystem');

    fs.writeFileSync(
      daemon.initLuaFile,
      [
        'vim.g.webnvim_env_at_init = vim.env.WEBNVIM',
        "vim.g.host_config_version = 'v2-reloaded'",
        "vim.opt.rtp:prepend(vim.fn.stdpath('data') .. '/lazy/lazydemo')",
        "require('hello').setup()",
        "require('lazydemo').setup()",
        "vim.cmd.colorscheme('webtest')",
        '',
      ].join('\n'),
      'utf8',
    );

    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitForSystemConnected(page);
    await waitForAnimationsSettled(page);
    await page.locator('#editor-canvas').click();

    await runNvimCommand(
      page,
      `:echo g:host_config_version . '|' . exists('g:v1_only_flag') . '|' . readfile(stdpath('state') .. '/marker.txt')[0]`,
    );
    await waitForCanvasText(page, 'v2-reloaded|0|state-survived');

    expect(errors).toEqual([]);
  } finally {
    await daemon.stop();
  }
});

test('E2E: ~/.config/nvim/webnvim.lua, :WebnvimSettings, vim.g.webnvim, and configure() update renderer settings live', async ({
  page,
}) => {
  const daemon = await startConfiguredDaemon();
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      errors.push(`console.error: ${msg.text()}`);
    }
  });

  const hostWebnvimLua = path.join(path.dirname(daemon.initLuaFile), 'webnvim.lua');

  try {
    await page.setViewportSize({ width: 1024, height: 700 });
    await page.goto(daemon.url, { waitUntil: 'domcontentloaded' });
    await waitForSystemConnected(page);
    await waitForAnimationsSettled(page);
    await page.locator('#editor-canvas').click();

    // 1. Default settings before any webnvim.lua or configure()
    const defaults = await page.evaluate(() => ({
      fontSize: window.__webnvim?.fontSize(),
      lineHeight: window.__webnvim?.lineHeight(),
      backdropBlur: window.__webnvim?.isBackdropBlurEnabled(),
      cursorAnim: window.__webnvim?.animationState().cursorAnimationEnabled,
      settings: window.__webnvim?.settings(),
    }));
    expect(defaults.fontSize).toBe(14);
    expect(defaults.lineHeight).toBe(1.25);
    expect(defaults.backdropBlur).toBe(true);
    expect(defaults.cursorAnim).toBe(false);
    expect(defaults.settings).toEqual({
      fontSize: 14,
      lineHeight: 1.25,
      smoothScroll: true,
      cursorAnimation: false,
      clipboardSync: true,
      backdropBlur: true,
    });
    expect(defaults.settings).not.toHaveProperty('fontFamily');

    // 2. :WebnvimSettings populates starter template without font_family, and :w with deprecated font_family persists + live-reloads cleanly
    await runNvimCommand(page, `:WebnvimSettings`);
    await waitForCanvasText(page, 'clipboard_sync');
    const starterText = await page.evaluate(() => {
      const w = window.__webnvim;
      if (!w) return '';
      const lines: string[] = [];
      for (let r = 0; r < w.rows(); r += 1) {
        lines.push(w.getRowText(r));
      }
      return lines.join('\n');
    });
    expect(starterText).not.toContain('font_family');

    await runNvimLua(
      page,
      `vim.api.nvim_buf_set_lines(0, 0, -1, false, {'return {', '  font_size = 18,', '  font_family = "Fira Code",', '  line_height = 1.5,', '  smooth_scroll = false,', '  cursor_animation = true,', '  clipboard_sync = false,', '  backdrop_blur = false,', '}'})`,
    );
    await runNvimCommand(page, `:w`);
    await expect.poll(() => fs.existsSync(hostWebnvimLua)).toBe(true);
    expect(fs.readFileSync(hostWebnvimLua, 'utf8')).toContain('font_size = 18');

    await page.waitForFunction(
      () =>
        window.__webnvim?.fontSize() === 18 &&
        window.__webnvim?.lineHeight() === 1.5 &&
        window.__webnvim?.isBackdropBlurEnabled() === false &&
        window.__webnvim?.animationState().cursorAnimationEnabled === true,
    );
    const updatedSettings = await page.evaluate(() => window.__webnvim?.settings());
    expect(updatedSettings).toEqual({
      fontSize: 18,
      lineHeight: 1.5,
      smoothScroll: false,
      cursorAnimation: true,
      clipboardSync: false,
      backdropBlur: false,
    });
    expect(updatedSettings).not.toHaveProperty('fontFamily');

    // 3. Reload browser -> hydrated ~/.config/nvim/webnvim.lua applies settings on boot
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitForSystemConnected(page);
    await waitForAnimationsSettled(page);
    await page.locator('#editor-canvas').click();

    await page.waitForFunction(
      () =>
        window.__webnvim?.fontSize() === 18 &&
        window.__webnvim?.lineHeight() === 1.5 &&
        window.__webnvim?.isBackdropBlurEnabled() === false &&
        window.__webnvim?.animationState().cursorAnimationEnabled === true,
    );

    // 4. vim.g.webnvim overrides webnvim.lua, and require("webnvim").configure({...}) overrides both live (ignoring deprecated font_family)
    await runNvimLua(
      page,
      `vim.g.webnvim = { font_size = 20, font_family = "Fira Code" }; require('webnvim.settings').apply()`,
    );
    await page.waitForFunction(() => window.__webnvim?.fontSize() === 20);
    expect(await page.evaluate(() => window.__webnvim?.lineHeight())).toBe(1.5);
    expect(await page.evaluate(() => window.__webnvim?.settings())).not.toHaveProperty('fontFamily');

    await runNvimLua(
      page,
      `require('webnvim').configure({ font_size = 22, font_family = "Fira Code", line_height = 1.75, backdrop_blur = true, cursor_animation = false })`,
    );
    await page.waitForFunction(
      () =>
        window.__webnvim?.fontSize() === 22 &&
        window.__webnvim?.lineHeight() === 1.75 &&
        window.__webnvim?.isBackdropBlurEnabled() === true &&
        window.__webnvim?.animationState().cursorAnimationEnabled === false,
    );
    expect(await page.evaluate(() => window.__webnvim?.settings())).not.toHaveProperty('fontFamily');

    expect(errors).toEqual([]);
  } finally {
    await daemon.stop();
  }
});
