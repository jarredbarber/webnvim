import { test, expect } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {
  enableReadPixels,
  openEditor,
  runNvimLua,
  sampleCanvasUniqueColors,
  startDaemon,
  STATIC_DIR,
  waitForAnimationsSettled,
  waitForCanvasText,
  waitForEditorConnected,
  waitForSystemConnected,
} from './helpers';

const WEB_DIR = path.resolve(import.meta.dirname, '..');

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        reject(new Error('failed to allocate port'));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function startViteServer(mode: 'preview' | 'dev'): Promise<{
  url: string;
  stop: () => Promise<void>;
}> {
  const port = await getFreePort();
  const viteBin = path.join(WEB_DIR, 'node_modules', '.bin', 'vite');
  const args =
    mode === 'preview'
      ? ['preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort']
      : ['--host', '127.0.0.1', '--port', String(port), '--strictPort'];

  const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: '1' };
  delete env.FORCE_COLOR;

  const child: ChildProcess = spawn(viteBin, args, {
    cwd: WEB_DIR,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const url = `http://127.0.0.1:${port}`;
  await new Promise<void>((resolve, reject) => {
    let logs = '';
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for vite ${mode}. Logs:\n${logs}`));
    }, 15_000);

    const onData = (chunk: Buffer): void => {
      logs += chunk.toString('utf8');
      const plainLogs = logs.replace(/\x1b\[[0-9;]*m/g, '');
      if (plainLogs.includes(`127.0.0.1:${port}`)) {
        clearTimeout(timer);
        resolve();
      }
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`vite ${mode} exited early (${code}). Logs:\n${logs}`));
    });
  });

  return {
    url,
    stop: async () => {
      child.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
        setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, 2000);
      });
    },
  };
}

for (const mode of ['preview', 'dev'] as const) {
  test(`nvim-wasm boots under COOP/COEP in vite ${mode}, renders WebGL2View + float, and handles local keystrokes`, async ({
    page,
  }) => {
    const server = await startViteServer(mode);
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
      await page.goto(server.url, { waitUntil: 'domcontentloaded' });

      const isolated = await page.evaluate(() => window.crossOriginIsolated);
      expect(isolated).toBe(true);

      await waitForEditorConnected(page, 15_000);
      await waitForAnimationsSettled(page);

      const canvas = page.locator('#editor-canvas');
      await canvas.click();

      // Type text in insert mode and verify local buffer + WebGL2 rendering
      await page.keyboard.type('ihello nvim-wasm');
      await page.keyboard.press('Escape');
      await waitForAnimationsSettled(page);
      await waitForCanvasText(page, 'hello nvim-wasm', { row: 0 });

      const stats = await page.evaluate(() => window.__webnvim?.latencyStats());
      expect(stats).toBeDefined();
      expect(stats!.sampleCount).toBeGreaterThan(0);
      expect(stats!.lastWasmMs).toBeLessThan(20);

      // Without a daemon, temp files stay in MEMFS.
      await runNvimLua(page, "assert(vim.startswith(vim.fn.tempname(), '/webnvim/tmp/'), vim.fn.tempname())");

      // Open an ext_multigrid floating window and verify floating layer renders
      await runNvimLua(
        page,
        `local b=vim.api.nvim_create_buf(false,true); vim.api.nvim_buf_set_lines(b,0,-1,false,{"float-ok"}); vim.api.nvim_open_win(b,true,{relative="editor",row=2,col=4,width=20,height=3,border="rounded"})`,
      );
      await waitForAnimationsSettled(page);

      const layers = await page.evaluate(() => window.__webnvim?.getLayers() ?? []);
      expect(layers.some((l) => l.isFloating)).toBe(true);

      const glSample = await sampleCanvasUniqueColors(page);
      expect(glSample.glError).toBe(0);
      expect(glSample.glyphCount).toBeGreaterThan(0);
      expect(glSample.uniqueColors).toBeGreaterThan(1);

      expect(errors).toEqual([]);
    } finally {
      await server.stop();
    }
  });
}

test('webnvim-daemon serves COOP/COEP headers, achieves crossOriginIsolated, and sustains <10ms local nvim_input -> redraw flush latency', async ({
  page,
}) => {
  const daemon = await startDaemon();
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      errors.push(`console.error: ${msg.text()}`);
    }
  });

  try {
    // 1. Verify HTTP COOP/COEP headers and Cache-Control policy across HTML, worker/WASM static assets, and /api/health
    const nvimWasmDirs = fs
      .readdirSync(path.join(STATIC_DIR, 'assets'))
      .filter((name) => /^nvim-wasm-[0-9a-f]{64}$/.test(name));
    expect(nvimWasmDirs).toHaveLength(1);
    const nvimWasmRoute = `/assets/${nvimWasmDirs[0]}/nvim.wasm`;
    for (const route of ['/', '/nvim-worker.js', nvimWasmRoute, '/api/health']) {
      const resp = await fetch(`${daemon.url}${route}`, { headers: { 'Accept-Encoding': 'gzip' } });
      expect(resp.ok, `GET ${route} should succeed (${resp.status})`).toBe(true);
      expect(resp.headers.get('cross-origin-opener-policy')).toBe('same-origin');
      expect(resp.headers.get('cross-origin-embedder-policy')).toBe('require-corp');
      if (route === nvimWasmRoute) {
        expect(resp.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
        expect(resp.headers.get('content-encoding')).toBe('gzip');
        expect(resp.headers.get('content-type')).toBe('application/wasm');
      } else {
        expect(resp.headers.get('cache-control')).toBe('no-cache');
      }
    }

    // Track worker script requests to verify ?v=<buildId> cache-buster on defaultWorkerUrl()
    const workerUrls: string[] = [];
    page.on('request', (req) => {
      if (req.url().includes('/nvim-worker.js')) {
        workerUrls.push(req.url());
      }
    });

    await page.setViewportSize({ width: 1024, height: 700 });
    const mainResp = await page.goto(daemon.url, { waitUntil: 'domcontentloaded' });
    expect(mainResp?.headers()['cross-origin-opener-policy']).toBe('same-origin');
    expect(mainResp?.headers()['cross-origin-embedder-policy']).toBe('require-corp');

    const isolated = await page.evaluate(() => window.crossOriginIsolated);
    expect(isolated).toBe(true);

    await waitForSystemConnected(page);
    expect(workerUrls.some((u) => /\/nvim-worker\.js\?v=[0-9a-f]{12}/.test(u))).toBe(true);
    await waitForAnimationsSettled(page);

    await page.locator('#editor-canvas').click();

    // 2. Warm up Insert mode & ASCII glyph cache, then measure multiple paced real keystrokes in headless Chromium
    await page.keyboard.press('i');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'insert');
    await page.keyboard.type('warm', { delay: 15 });
    await waitForCanvasText(page, 'warm', { row: 0 });
    await waitForAnimationsSettled(page, { mode: 'insert' });

    const baselineCount = await page.evaluate(
      () => window.__webnvim!.latencyStats().sampleCount,
    );

    const probeChars = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l'];
    let expectedPrefix = 'warm';
    const perKeyInputToRedrawMs: number[] = [];

    for (const ch of probeChars) {
      expectedPrefix += ch;
      const prevCount = await page.evaluate(
        () => window.__webnvim!.latencyStats().sampleCount,
      );
      await page.keyboard.press(ch);
      await page.waitForFunction(
        ({ prev, text }) => {
          const w = window.__webnvim;
          return (
            w !== undefined &&
            w.latencyStats().sampleCount > prev &&
            w.getRowText(0).includes(text)
          );
        },
        { prev: prevCount, text: expectedPrefix },
      );
      const lastMs = await page.evaluate(
        () => window.__webnvim!.latencyStats().lastInputToRedrawMs,
      );
      perKeyInputToRedrawMs.push(lastMs);
    }

    await page.keyboard.press('Escape');
    await waitForAnimationsSettled(page);

    const stats = await page.evaluate(() => window.__webnvim!.latencyStats());
    expect(stats.sampleCount - baselineCount).toBeGreaterThanOrEqual(probeChars.length);

    const sortedSamples = [...perKeyInputToRedrawMs].sort((a, b) => a - b);
    const medianMs = sortedSamples[Math.floor(sortedSamples.length / 2)];
    expect(medianMs).toBeLessThan(15);
    expect(stats.p50InputToRedrawMs).toBeLessThan(10);

    expect(errors).toEqual([]);
  } finally {
    await daemon.stop();
  }
});

test('uv.new_work, uv.new_thread, and async getaddrinfo/random do not deadlock the editor', async ({
  page,
}) => {
  const daemon = await startDaemon();
  try {
    await openEditor(page, daemon.url);

    await runNvimLua(
      page,
      `vim.uv.new_work(function(a, b, c) return a, b, c end, function(...)
        print('work-fn', select('#', ...), ...)
      end):queue(1, nil, nil)`,
    );
    await waitForCanvasText(page, 'work-fn 3 1 nil nil');

    await runNvimLua(
      page,
      `local ok = vim.loop.new_work('return ... * 2', function(r) print('work-str', r) end):queue(21)
      assert(ok == true)`,
    );
    await waitForCanvasText(page, 'work-str 42');

    await runNvimLua(
      page,
      `local ok, err = pcall(vim.uv.new_thread, function() end)
      print('thread', ok, err)`,
    );
    await waitForCanvasText(page, 'threads are not supported in webnvim');

    await runNvimLua(
      page,
      `vim.uv.getaddrinfo('localhost', nil, nil, function(err, res) print('addr', err, type(res)) end)`,
    );
    await waitForCanvasText(page, 'addr nil table');

    await runNvimLua(
      page,
      `vim.uv.random(8, 0, function(err, bytes) print('random', err, #bytes) end)`,
    );
    await waitForCanvasText(page, 'random nil 8');

    await runNvimLua(page, `print('still-alive')`);
    await waitForCanvasText(page, 'still-alive');
  } finally {
    await daemon.stop();
  }
});
