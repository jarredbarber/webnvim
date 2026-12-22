import { test, expect } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import {
  runNvimLua,
  sampleCanvasUniqueColors,
  waitForAnimationsSettled,
  waitForCanvasText,
  waitForEditorConnected,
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

  const child: ChildProcess = spawn(viteBin, args, {
    cwd: WEB_DIR,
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
      if (logs.includes(`127.0.0.1:${port}`)) {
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
