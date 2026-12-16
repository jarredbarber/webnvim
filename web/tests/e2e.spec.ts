import { test, expect } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { encodeKeyboardEvent } from '../src/input/keyEncode';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const DAEMON_BIN = path.join(REPO_ROOT, 'target', 'debug', 'webnvim-daemon');
const STATIC_DIR = path.join(REPO_ROOT, 'web', 'dist');

interface DaemonHandle {
  url: string;
  workdir: string;
  targetFile: string;
  stop: () => Promise<void>;
}

async function startDaemon(extraArgs: string[] = []): Promise<DaemonHandle> {
  if (!fs.existsSync(DAEMON_BIN)) {
    throw new Error(`Daemon binary not found at ${DAEMON_BIN}; run cargo build -p webnvim-daemon`);
  }
  if (!fs.existsSync(path.join(STATIC_DIR, 'index.html'))) {
    throw new Error(`Frontend dist not found at ${STATIC_DIR}; run npm run build`);
  }

  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'webnvim-e2e-'));
  const targetFile = path.join(workdir, 'note.txt');
  fs.writeFileSync(targetFile, 'hello world\n', 'utf8');

  const child: ChildProcess = spawn(
    DAEMON_BIN,
    [
      '--host',
      '127.0.0.1',
      '--port',
      '0',
      '--static-dir',
      STATIC_DIR,
      '--clean-nvim',
      '--workdir',
      workdir,
      '--file',
      targetFile,
      ...extraArgs,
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
    targetFile,
    stop: async () => {
      child.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
        setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, 2000);
      });
      fs.rmSync(workdir, { recursive: true, force: true });
    },
  };
}

test('keyEncode unit expectations', () => {
  expect(
    encodeKeyboardEvent({ key: 'a', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false }),
  ).toBe('a');
  expect(
    encodeKeyboardEvent({ key: '<', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false }),
  ).toBe('<lt>');
  expect(
    encodeKeyboardEvent({ key: 'Enter', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false }),
  ).toBe('<CR>');
  expect(
    encodeKeyboardEvent({ key: 'Escape', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false }),
  ).toBe('<Esc>');
  expect(
    encodeKeyboardEvent({ key: 'Backspace', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false }),
  ).toBe('<BS>');
  expect(
    encodeKeyboardEvent({ key: 'w', ctrlKey: true, altKey: false, shiftKey: false, metaKey: false }),
  ).toBe('<C-w>');
  expect(
    encodeKeyboardEvent({ key: 'Shift', ctrlKey: false, altKey: false, shiftKey: true, metaKey: false }),
  ).toBeNull();
});

test('renders Neovim via WebGL2, edits in Normal/Insert modes, saves to disk, and resizes', async ({
  page,
}) => {
  const daemon = await startDaemon();
  try {
    await page.setViewportSize({ width: 1024, height: 700 });
    await page.goto(daemon.url);

    await page.waitForFunction(() => window.__webnvim?.isConnected() === true);
    await page.waitForFunction(() =>
      window.__webnvim?.getRowText(0).includes('hello world'),
    );

    // Verify WebGL2 rendered non-blank pixels (background + foreground glyph colors)
    const pixelStats = await page.evaluate(() => {
      const canvas = document.getElementById('editor-canvas') as HTMLCanvasElement | null;
      if (!canvas) throw new Error('missing canvas');
      const gl = canvas.getContext('webgl2');
      if (!gl) throw new Error('missing webgl2 context');
      const w = Math.min(canvas.width, 400);
      const h = Math.min(canvas.height, 200);
      const buf = new Uint8Array(w * h * 4);
      gl.readPixels(0, canvas.height - h, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf);
      const uniqueColors = new Set<string>();
      for (let i = 0; i < buf.length; i += 4) {
        uniqueColors.add(`${buf[i]},${buf[i + 1]},${buf[i + 2]}`);
        if (uniqueColors.size >= 8) break;
      }
      return {
        width: canvas.width,
        height: canvas.height,
        uniqueColors: uniqueColors.size,
        glyphCount: window.__webnvim?.glyphCount() ?? 0,
      };
    });

    expect(pixelStats.width).toBeGreaterThan(200);
    expect(pixelStats.height).toBeGreaterThan(200);
    expect(pixelStats.glyphCount).toBeGreaterThan(5);
    expect(pixelStats.uniqueColors).toBeGreaterThanOrEqual(2);

    // Focus canvas and edit in Insert mode + Normal mode :w
    await page.locator('#editor-canvas').click();
    await page.keyboard.press('o');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'insert');

    await page.keyboard.type('from playwright', { delay: 10 });
    await page.keyboard.press('Backspace');
    await page.keyboard.type('t', { delay: 10 });
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');

    await page.keyboard.type(':w', { delay: 10 });
    await page.keyboard.press('Enter');

    await page.waitForFunction(() =>
      window.__webnvim?.getRowText(1).includes('from playwright'),
    );

    await expect
      .poll(
        () => {
          try {
            return fs.readFileSync(daemon.targetFile, 'utf8');
          } catch {
            return '';
          }
        },
        { timeout: 5000 },
      )
      .toBe('hello world\nfrom playwright\n');

    // Resize viewport and confirm grid reflows
    const beforeDims = await page.evaluate(() => ({
      cols: window.__webnvim!.cols(),
      rows: window.__webnvim!.rows(),
    }));

    await page.setViewportSize({ width: 600, height: 400 });
    await page.waitForFunction(
      ({ prevCols, prevRows }) => {
        const w = window.__webnvim;
        return w !== undefined && w.cols() < prevCols && w.rows() < prevRows;
      },
      { prevCols: beforeDims.cols, prevRows: beforeDims.rows },
    );

    const row0AfterResize = await page.evaluate(() => window.__webnvim!.getRowText(0));
    expect(row0AfterResize).toContain('hello world');
  } finally {
    await daemon.stop();
  }
});
