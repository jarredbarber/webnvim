import { expect, type Locator, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
export const DAEMON_BIN = path.join(REPO_ROOT, 'target', 'debug', 'webnvim-daemon');
export const STATIC_DIR = path.join(REPO_ROOT, 'web', 'dist');

export interface DaemonOptions {
  extraArgs?: string[];
  configPath?: string;
  keepWorkdirOnStop?: boolean;
  initialContent?: string;
}

export interface DaemonHandle {
  url: string;
  workdir: string;
  targetFile: string;
  configPath: string;
  stop: () => Promise<void>;
}

export async function startDaemon(options: DaemonOptions = {}): Promise<DaemonHandle> {
  if (!fs.existsSync(DAEMON_BIN)) {
    throw new Error(`Daemon binary not found at ${DAEMON_BIN}; run cargo build -p webnvim-daemon`);
  }
  if (!fs.existsSync(path.join(STATIC_DIR, 'index.html'))) {
    throw new Error(`Frontend dist not found at ${STATIC_DIR}; run npm run build`);
  }

  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'webnvim-e2e-'));
  const targetFile = path.join(workdir, 'note.txt');
  fs.writeFileSync(targetFile, options.initialContent ?? 'hello world\n', 'utf8');
  const configPath = options.configPath ?? path.join(workdir, 'webnvim-settings.json');

  const child: ChildProcess = spawn(
    DAEMON_BIN,
    [
      '--host',
      '127.0.0.1',
      '--port',
      '0',
      '--static-dir',
      STATIC_DIR,
      '--config',
      configPath,
      '--clean-nvim',
      '--workdir',
      workdir,
      '--file',
      targetFile,
      ...(options.extraArgs ?? []),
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
    configPath,
    stop: async () => {
      child.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
        setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, 2000);
      });
      if (!options.keepWorkdirOnStop) {
        fs.rmSync(workdir, { recursive: true, force: true });
      }
    },
  };
}

export interface WaitForCanvasTextOptions {
  row?: number;
}

export async function waitForCanvasText(
  page: Page,
  needle: string,
  options: WaitForCanvasTextOptions = {},
): Promise<void> {
  await page.waitForFunction(
    ({ text, row }) => {
      const w = window.__webnvim;
      if (!w || !w.isConnected()) return false;
      if (typeof row === 'number') {
        return w.getRowText(row).includes(text);
      }
      for (let r = 0; r < w.rows(); r += 1) {
        if (w.getRowText(r).includes(text)) return true;
      }
      return false;
    },
    { text: needle, row: options.row },
  );
}

export interface OpenEditorOptions {
  sessionId?: string;
  width?: number;
  height?: number;
  expectedText?: string;
  expectedRow?: number;
  focusCanvas?: boolean;
}

export async function openEditor(
  page: Page,
  baseUrl: string,
  options: OpenEditorOptions = {},
): Promise<void> {
  if (options.width !== undefined || options.height !== undefined) {
    await page.setViewportSize({
      width: options.width ?? 1024,
      height: options.height ?? 700,
    });
  }
  const sessionId = options.sessionId ?? 'default';
  await page.goto(`${baseUrl}/s/${encodeURIComponent(sessionId)}`);
  await page.waitForFunction(() => window.__webnvim?.isConnected() === true);
  if (options.expectedText !== undefined) {
    await waitForCanvasText(page, options.expectedText, { row: options.expectedRow });
  }
  if (options.focusCanvas !== false) {
    await page.locator('#editor-canvas').click();
  }
}

export async function assertMinTouchHeight(locator: Locator, minPx = 44): Promise<void> {
  await expect(locator.first()).toBeVisible();
  const count = await locator.count();
  expect(count).toBeGreaterThan(0);
  for (let i = 0; i < count; i += 1) {
    const item = locator.nth(i);
    await expect(item).toBeVisible();
    const box = await item.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.height).toBeGreaterThanOrEqual(minPx);
  }
}

export interface CellRect {
  colStart: number;
  rowStart: number;
  cols: number;
  rows: number;
}

export interface CanvasRectStats {
  avgR: number;
  avgG: number;
  avgB: number;
  whitePixels: number;
  greenBgPixels: number;
}

type CanvasReadRequest =
  | { kind: 'pixel'; px: number; py: number }
  | { kind: 'cellRects'; rects: Record<string, CellRect> };

async function readWebglCanvas(
  page: Page,
  request: CanvasReadRequest,
): Promise<
  | { kind: 'pixel'; rgba: [number, number, number, number] }
  | { kind: 'cellRects'; glError: number; rects: Record<string, CanvasRectStats> }
> {
  return page.evaluate(async (req) => {
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
    const canvas = document.getElementById('editor-canvas') as HTMLCanvasElement | null;
    if (!canvas) throw new Error('missing #editor-canvas');
    const gl = canvas.getContext('webgl2');
    if (!gl) throw new Error('missing webgl2 context');

    const readTopLeftRect = (
      topLeftX: number,
      topLeftY: number,
      w: number,
      h: number,
    ): Uint8Array => {
      const x = Math.max(0, Math.min(canvas.width - 1, Math.floor(topLeftX)));
      const yTop = Math.max(0, Math.min(canvas.height - 1, Math.floor(topLeftY)));
      const clampedW = Math.max(1, Math.min(canvas.width - x, w));
      const clampedH = Math.max(1, Math.min(canvas.height - yTop, h));
      const yBottom = Math.max(0, canvas.height - (yTop + clampedH));
      const buf = new Uint8Array(clampedW * clampedH * 4);
      gl.readPixels(x, yBottom, clampedW, clampedH, gl.RGBA, gl.UNSIGNED_BYTE, buf);
      return buf;
    };

    if (req.kind === 'pixel') {
      const buf = readTopLeftRect(req.px, req.py, 1, 1);
      return {
        kind: 'pixel' as const,
        rgba: [buf[0], buf[1], buf[2], buf[3]] as [number, number, number, number],
      };
    }

    const api = window.__webnvim;
    if (!api) throw new Error('missing window.__webnvim');
    const cw = api.cellWidth();
    const ch = api.cellHeight();
    const out: Record<string, CanvasRectStats> = {};

    for (const [name, rect] of Object.entries(req.rects)) {
      const x = Math.max(0, Math.floor(rect.colStart * cw) + 2);
      const yTop = Math.max(0, Math.floor(rect.rowStart * ch) + 2);
      const w = Math.max(1, Math.min(canvas.width - x, Math.floor(rect.cols * cw) - 4));
      const h = Math.max(1, Math.min(canvas.height - yTop, Math.floor(rect.rows * ch) - 4));
      const buf = readTopLeftRect(x, yTop, w, h);

      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let whitePixels = 0;
      let greenBgPixels = 0;
      const count = buf.length / 4;

      for (let i = 0; i < buf.length; i += 4) {
        const r = buf[i];
        const g = buf[i + 1];
        const b = buf[i + 2];
        sumR += r;
        sumG += g;
        sumB += b;
        if (r > 160 && g > 160 && b > 160) whitePixels += 1;
        if (g > 150 && r < 40 && b < 40) greenBgPixels += 1;
      }

      out[name] = {
        avgR: sumR / count,
        avgG: sumG / count,
        avgB: sumB / count,
        whitePixels,
        greenBgPixels,
      };
    }

    return {
      kind: 'cellRects' as const,
      glError: gl.getError(),
      rects: out,
    };
  }, request);
}

/** Execute a `:lua ...` command in the focused Neovim session. */
export async function runNvimLua(page: Page, luaCode: string): Promise<void> {
  const escaped = luaCode.replace(/\n/g, ' ');
  await page.keyboard.type(`:lua ${escaped}`, { delay: 2 });
  await page.keyboard.press('Enter');
}

/** Read a single RGBA pixel from `#editor-canvas` using top-left pixel coordinates. */
export async function readCanvasPixel(
  page: Page,
  topLeftX: number,
  topLeftY: number,
): Promise<[number, number, number, number]> {
  const res = await readWebglCanvas(page, { kind: 'pixel', px: topLeftX, py: topLeftY });
  if (res.kind !== 'pixel') throw new Error('unexpected canvas read result');
  return res.rgba;
}

/** Sample WebGL2 pixel stats for named cell rectangles on `#editor-canvas`. */
export async function sampleCanvasCellRects<K extends string>(
  page: Page,
  rects: Record<K, CellRect>,
): Promise<{ glError: number; rects: Record<K, CanvasRectStats> }> {
  const res = await readWebglCanvas(page, { kind: 'cellRects', rects });
  if (res.kind !== 'cellRects') throw new Error('unexpected canvas read result');
  return {
    glError: res.glError,
    rects: res.rects as Record<K, CanvasRectStats>,
  };
}

export interface MockVisualViewportUpdate {
  width?: number;
  height?: number;
  offsetTop?: number;
  offsetLeft?: number;
}

export async function setMockVisualViewport(
  page: Page,
  next: MockVisualViewportUpdate,
): Promise<void> {
  await page.evaluate((update) => {
    (
      window as unknown as {
        __setMockVisualViewport: (v: MockVisualViewportUpdate) => void;
      }
    ).__setMockVisualViewport(update);
  }, next);
}

export async function installMockVisualViewport(
  page: Page,
  initial: { width: number; height: number; offsetTop?: number; offsetLeft?: number },
): Promise<void> {
  await page.addInitScript((init) => {
    const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
    const state = {
      width: init.width,
      height: init.height,
      offsetTop: init.offsetTop ?? 0,
      offsetLeft: init.offsetLeft ?? 0,
      pageTop: init.offsetTop ?? 0,
      pageLeft: init.offsetLeft ?? 0,
      scale: 1,
    };

    const mockVv = {
      get width() {
        return state.width;
      },
      get height() {
        return state.height;
      },
      get offsetTop() {
        return state.offsetTop;
      },
      get offsetLeft() {
        return state.offsetLeft;
      },
      get pageTop() {
        return state.pageTop;
      },
      get pageLeft() {
        return state.pageLeft;
      },
      get scale() {
        return state.scale;
      },
      addEventListener(type: string, cb: EventListenerOrEventListenerObject) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(cb);
      },
      removeEventListener(type: string, cb: EventListenerOrEventListenerObject) {
        listeners.get(type)?.delete(cb);
      },
      dispatchEvent(ev: Event) {
        for (const cb of listeners.get(ev.type) ?? []) {
          if (typeof cb === 'function') {
            cb.call(mockVv, ev);
          } else {
            cb.handleEvent(ev);
          }
        }
        return true;
      },
    };

    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      get() {
        return mockVv;
      },
    });

    (
      window as unknown as {
        __setMockVisualViewport: (next: MockVisualViewportUpdate) => void;
      }
    ).__setMockVisualViewport = (next) => {
      if (typeof next.width === 'number') state.width = next.width;
      if (typeof next.height === 'number') state.height = next.height;
      if (typeof next.offsetTop === 'number') {
        state.offsetTop = next.offsetTop;
        state.pageTop = next.offsetTop;
      }
      if (typeof next.offsetLeft === 'number') {
        state.offsetLeft = next.offsetLeft;
        state.pageLeft = next.offsetLeft;
      }
      mockVv.dispatchEvent(new Event('resize'));
      mockVv.dispatchEvent(new Event('scroll'));
    };
  }, initial);
}
