import { test, expect } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DAEMON_BIN,
  STATIC_DIR,
  enableReadPixels,
  readCanvasPixel,
  runNvimCommand,
  runNvimLua,
  waitForAnimationsSettled,
  waitForCanvasText,
  waitForSystemConnected,
} from './helpers';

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

test('E2E: host symlinked config, pure-Lua plugins, colorscheme, luajit_compat, and vim.g.webnvim settings', async ({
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
    await page.setViewportSize({ width: 1024, height: 700 });
    await enableReadPixels(page);
    await page.goto(daemon.url, { waitUntil: 'domcontentloaded' });
    await waitForSystemConnected(page);
    await waitForAnimationsSettled(page);
    await page.locator('#editor-canvas').click();

    // 1. Host symlinked init.lua, site/pack plugin, lazy plugin, colorscheme, and LuaJIT compat shims
    await runNvimCommand(
      page,
      `:echo g:webnvim_env_at_init . '|' . g:colors_name . '|' . g:pack_plugin_ok . '|' . g:lazy_plugin_ok . '|' . g:host_config_version . '|' . getcwd()`,
    );
    await waitForCanvasText(page, `1|webtest|pack-ok|lazy-ok|v1|${daemon.workdir}`);

    const bgPixel = await readCanvasPixel(page, 950, 20);
    expect(bgPixel[0]).toBe(0x12);
    expect(bgPixel[1]).toBe(0x34);
    expect(bgPixel[2]).toBe(0x56);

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

    // 2. Default settings before vim.g.webnvim or configure()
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

    // The system preference applies until the user sets backdrop_blur.
    const blurEnabled = (): Promise<boolean | undefined> =>
      page.evaluate(() => window.__webnvim?.isBackdropBlurEnabled());
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect.poll(blurEnabled).toBe(false);
    await runNvimLua(page, `require('webnvim').configure({ backdrop_blur = true })`);
    await expect.poll(blurEnabled).toBe(true);
    await runNvimLua(
      page,
      `local s = require('webnvim.settings'); s._configured = {}; s.apply()`,
    );
    await expect.poll(blurEnabled).toBe(false);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await expect.poll(blurEnabled).toBe(true);

    // A <C-S-x> mapping fires, and without a mapping the key acts as <C-x>, mapped or not.
    await runNvimCommand(page, `:nnoremap <C-g> :echo 'ctrl-' . 'g'<CR>`);
    await page.keyboard.press('Control+Shift+G');
    await waitForCanvasText(page, 'ctrl-g');
    await runNvimCommand(page, `:new | call setline(1, ['one', 'two words']) | normal! G$`);
    await page.keyboard.press('Control+Shift+P');
    await page.keyboard.type('A');
    await page.keyboard.press('Control+Shift+E');
    await page.keyboard.type('X');
    await waitForCanvasText(page, 'one X');
    await page.keyboard.press('Escape');
    await runNvimCommand(page, `:bwipeout!`);
    await runNvimCommand(page, `:nnoremap <C-S-p> :echo 'ctrl-shift-' . 'p'<CR>`);
    await page.keyboard.press('Control+Shift+P');
    await waitForCanvasText(page, 'ctrl-shift-p');
    await page.keyboard.type(':echo "keep dropped');
    await page.keyboard.press('Control+Shift+W');
    await page.keyboard.type('word"');
    await waitForCanvasText(page, ':echo "keep word"');
    await page.keyboard.press('Escape');

    // 3. vim.g.webnvim in the host init.lua applies at boot (deprecated font_family is ignored,
    // and a webnvim.lua file is not read)
    fs.writeFileSync(
      path.join(path.dirname(daemon.initLuaFile), 'webnvim.lua'),
      'return { line_height = 2 }\n',
      'utf8',
    );
    fs.appendFileSync(
      daemon.initLuaFile,
      'vim.g.webnvim = { font_size = 18, font_family = "Fira Code", smooth_scroll = false, cursor_animation = true, clipboard_sync = false, backdrop_blur = false }\n',
      'utf8',
    );
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitForSystemConnected(page);
    await waitForAnimationsSettled(page);
    await page.locator('#editor-canvas').click();

    await page.waitForFunction(() => window.__webnvim?.fontSize() === 18);
    await expect
      .poll(() => page.evaluate(() => window.__webnvim?.settings()))
      .toEqual({
        fontSize: 18,
        lineHeight: 1.25,
        smoothScroll: false,
        cursorAnimation: true,
        clipboardSync: false,
        backdropBlur: false,
      });

    // 4. require("webnvim").configure({...}) overrides vim.g.webnvim live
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
