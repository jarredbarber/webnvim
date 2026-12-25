import { expect, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
export const DAEMON_BIN = path.join(REPO_ROOT, 'target', 'debug', 'webnvim-daemon');
export const STATIC_DIR = path.join(REPO_ROOT, 'web', 'dist');

/**
 * Read a file that Neovim may be saving. `:w` renames the file away before it writes the new
 * one (#273), so a missing file reads as '' to let `expect.poll` try again.
 */
export function readFileDuringSave(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw err;
  }
}

export interface DaemonOptions {
  extraArgs?: string[];
  keepWorkdirOnStop?: boolean;
  initialContent?: string;
  daemonBin?: string;
  staticDir?: string;
  env?: Record<string, string>;
}

export interface DaemonHandle {
  url: string;
  workdir: string;
  targetFile: string;
  stop: () => Promise<void>;
}

export async function startDaemon(options: DaemonOptions = {}): Promise<DaemonHandle> {
  const daemonBin = options.daemonBin ?? DAEMON_BIN;
  const staticDir = options.staticDir ?? STATIC_DIR;
  if (!fs.existsSync(daemonBin)) {
    throw new Error(`Daemon binary not found at ${daemonBin}; run cargo build -p webnvim-daemon`);
  }
  if (!fs.existsSync(path.join(staticDir, 'index.html'))) {
    throw new Error(`Frontend dist not found at ${staticDir}; run npm run build`);
  }

  const rawWorkdir = fs.mkdtempSync(path.join(os.tmpdir(), 'webnvim-e2e-'));
  const workdir = fs.realpathSync(rawWorkdir);
  const targetFile = path.join(workdir, 'note.txt');
  fs.writeFileSync(targetFile, options.initialContent ?? 'hello world\n', 'utf8');

  const child: ChildProcess = spawn(
    daemonBin,
    [
      '--host',
      '127.0.0.1',
      '--port',
      '0',
      '--workspace',
      workdir,
      '--static-dir',
      staticDir,
      ...(options.extraArgs ?? []),
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      // `'shell'` comes from `$SHELL`, so the shell of the developer must not decide.
      env: { ...process.env, RUST_LOG: 'info', SHELL: '/bin/sh', ...(options.env ?? {}) },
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
      if (!options.keepWorkdirOnStop) {
        fs.rmSync(workdir, { recursive: true, force: true });
      }
    },
  };
}

export interface WaitForCanvasTextOptions {
  row?: number;
  timeout?: number;
}

export interface WaitForAnimationsSettledOptions {
  mode?: string | null;
  timeout?: number;
}

export async function waitForEditorConnected(page: Page, timeout?: number): Promise<void> {
  await page.waitForFunction(
    () => window.__webnvim?.isConnected() === true,
    undefined,
    timeout !== undefined ? { timeout } : undefined,
  );
}

export async function waitForSystemConnected(page: Page, timeout = 15_000): Promise<void> {
  await page.waitForFunction(
    () =>
      window.__webnvim?.isConnected() === true &&
      window.__webnvim?.isSystemConnected() === true &&
      typeof window.__webnvim?.workspaceRoot() === 'string',
    undefined,
    { timeout },
  );
}

/** Wait for `count` consecutive `requestAnimationFrame` ticks (default 2). */
export async function waitForAnimationFrames(page: Page, count = 2): Promise<void> {
  await page.evaluate(
    (n) =>
      new Promise<void>((resolve) => {
        const step = (remaining: number) => {
          if (remaining <= 0) {
            resolve();
            return;
          }
          requestAnimationFrame(() => step(remaining - 1));
        };
        step(n);
      }),
    count,
  );
}

/**
 * Wait for Neovim to settle in the expected mode (default `'normal'`), WASM scroll/cursor
 * springs to finish (`hasActiveAnimations === false`), and two `rAF` frames to render.
 */
export async function waitForAnimationsSettled(
  page: Page,
  options: WaitForAnimationsSettledOptions = {},
): Promise<void> {
  const expectedMode = options.mode === undefined ? 'normal' : options.mode;
  await page.waitForFunction(
    (mode) => {
      const w = window.__webnvim;
      if (!w || !w.isConnected()) return false;
      if (mode !== null && w.mode() !== mode) return false;
      return w.animationState().hasActiveAnimations === false;
    },
    expectedMode,
    options.timeout !== undefined ? { timeout: options.timeout } : undefined,
  );
  await waitForAnimationFrames(page);
}

export async function hasCanvasText(
  page: Page,
  needle: string,
  options: { row?: number } = {},
): Promise<boolean> {
  return page.evaluate(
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

export async function waitForCanvasText(
  page: Page,
  needle: string | string[],
  options: WaitForCanvasTextOptions = {},
): Promise<void> {
  const needles = Array.isArray(needle) ? needle : [needle];
  await page.waitForFunction(
    ({ texts, row }) => {
      const w = window.__webnvim;
      if (!w || !w.isConnected()) return false;
      if (typeof row === 'number') {
        const line = w.getRowText(row);
        return texts.every((t) => line.includes(t));
      }
      return texts.every((t) => {
        for (let r = 0; r < w.rows(); r += 1) {
          if (w.getRowText(r).includes(t)) return true;
        }
        return false;
      });
    },
    { texts: needles, row: options.row },
    options.timeout !== undefined ? { timeout: options.timeout } : undefined,
  );
}

export interface OpenEditorOptions {
  width?: number;
  height?: number;
  expectedText?: string;
  expectedRow?: number;
  focusCanvas?: boolean;
  openFile?: string | false;
}

/**
 * Preserves the WebGL2 drawing buffer for tests that call `gl.readPixels` outside `render()`.
 * Keeps production `WebGL2Renderer` on `preserveDrawingBuffer: false`.
 */
export async function enableReadPixels(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const origGetContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (
      this: HTMLCanvasElement,
      type: string,
      attrs?: Record<string, unknown>,
    ) {
      if (type === 'webgl2') {
        return origGetContext.call(this, type, {
          ...attrs,
          preserveDrawingBuffer: true,
        });
      }
      return origGetContext.call(this, type, attrs);
    } as typeof HTMLCanvasElement.prototype.getContext;
  });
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
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await waitForEditorConnected(page);
  await waitForSystemConnected(page);
  await waitForAnimationsSettled(page);
  if (options.openFile !== false) {
    const fileToOpen = options.openFile ?? 'note.txt';
    await runNvimCommand(page, `:edit ${fileToOpen}`);
  }
  if (options.expectedText !== undefined) {
    await waitForCanvasText(page, options.expectedText, { row: options.expectedRow });
  }
  await waitForAnimationsSettled(page);
  if (options.focusCanvas !== false) {
    await page.locator('#editor-canvas').click();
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

export interface CanvasUniqueColorsOptions {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  maxColors?: number;
}

export interface CanvasUniqueColorsResult {
  width: number;
  height: number;
  glError: number;
  uniqueColors: number;
  glyphCount: number;
  primitiveCount: number;
}

type CanvasReadRequest =
  | { kind: 'pixel'; px: number; py: number }
  | { kind: 'uniqueColors'; x: number; y: number; width: number; height: number; maxColors: number }
  | { kind: 'cellRects'; rects: Record<string, CellRect> };

async function readWebglCanvas(
  page: Page,
  request: CanvasReadRequest,
): Promise<
  | { kind: 'pixel'; rgba: [number, number, number, number] }
  | ({ kind: 'uniqueColors' } & CanvasUniqueColorsResult)
  | { kind: 'cellRects'; glError: number; rects: Record<string, CanvasRectStats> }
> {
  await waitForAnimationFrames(page);
  return page.evaluate((req) => {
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
      const clampedW = Math.max(1, Math.min(canvas.width - x, Math.floor(w)));
      const clampedH = Math.max(1, Math.min(canvas.height - yTop, Math.floor(h)));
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

    if (req.kind === 'uniqueColors') {
      const buf = readTopLeftRect(req.x, req.y, req.width, req.height);
      const uniqueColors = new Set<string>();
      for (let i = 0; i < buf.length; i += 4) {
        uniqueColors.add(`${buf[i]},${buf[i + 1]},${buf[i + 2]}`);
        if (uniqueColors.size >= req.maxColors) break;
      }
      const api = window.__webnvim;
      return {
        kind: 'uniqueColors' as const,
        width: canvas.width,
        height: canvas.height,
        glError: gl.getError(),
        uniqueColors: uniqueColors.size,
        glyphCount: api?.glyphCount() ?? 0,
        primitiveCount: api?.primitiveCount() ?? 0,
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

/** Execute an Ex command (e.g. `:lua ...`) and wait for Normal mode. */
export async function runNvimCommand(
  page: Page,
  command: string,
  options: { polling?: 'raf' | number } = {},
): Promise<void> {
  const text = command.startsWith(':') ? command : `:${command}`;
  await page.keyboard.type(text, { delay: 2 });
  await page.waitForFunction(
    () => (window.__webnvim?.mode() ?? '').startsWith('cmdline'),
    undefined,
    options.polling !== undefined ? { polling: options.polling } : undefined,
  );
  await page.keyboard.press('Enter');
  await page.waitForFunction(
    () => window.__webnvim?.mode() === 'normal',
    undefined,
    options.polling !== undefined ? { polling: options.polling } : undefined,
  );
}

/** Execute a `:lua ...` command in the focused Neovim session and wait for it to commit. */
export async function runNvimLua(
  page: Page,
  luaCode: string,
  options: { polling?: 'raf' | number } = {},
): Promise<void> {
  const escaped = luaCode.replace(/\n/g, ' ');
  await runNvimCommand(page, `:lua ${escaped}`, options);
}

/** Execute a Lua file from the daemon workspace inside `nvim-wasm` via `dofile` on `HOSTFS`. */
export async function runNvimRemoteLuaFile(page: Page, luaPath: string): Promise<void> {
  await runNvimLua(
    page,
    `require('webnvim.vfs').clear_all(); dofile(${JSON.stringify(luaPath)})`,
  );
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

/** Sample WebGL2 unique RGB colors and grid stats for a top-left `#editor-canvas` region. */
export async function sampleCanvasUniqueColors(
  page: Page,
  options: CanvasUniqueColorsOptions = {},
): Promise<CanvasUniqueColorsResult> {
  const res = await readWebglCanvas(page, {
    kind: 'uniqueColors',
    x: options.x ?? 0,
    y: options.y ?? 0,
    width: options.width ?? 400,
    height: options.height ?? 200,
    maxColors: options.maxColors ?? 8,
  });
  if (res.kind !== 'uniqueColors') throw new Error('unexpected canvas read result');
  return {
    width: res.width,
    height: res.height,
    glError: res.glError,
    uniqueColors: res.uniqueColors,
    glyphCount: res.glyphCount,
    primitiveCount: res.primitiveCount,
  };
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

import { RpcClient, type RpcClientOptions, type RpcTransport, type WorkerLike } from '../src/net';

export class MockRpcTransport implements RpcTransport {
  readonly sent: Uint8Array[] = [];
  rejectNextSend = false;
  lastOnFailure: ((err: Error) => void) | null = null;
  private open = false;
  private readyHandlers = new Set<() => void>();
  private bytesHandlers = new Set<(bytes: Uint8Array) => void>();
  private exitHandlers = new Set<(code: number) => void>();
  private statusHandlers = new Set<(text: string) => void>();
  private errorHandlers = new Set<(message: string) => void>();

  connect(): void {
    // Callers drive open/exit explicitly via emitReady() / emitExit()
  }

  isOpen(): boolean {
    return this.open;
  }

  send(bytes: Uint8Array, onFailure?: (err: Error) => void): boolean {
    if (!this.open) return false;
    if (this.rejectNextSend) {
      this.rejectNextSend = false;
      return false;
    }
    this.sent.push(bytes.slice());
    if (onFailure) {
      this.lastOnFailure = onFailure;
    }
    return true;
  }

  close(): void {
    this.open = false;
  }

  emitReady(): void {
    this.open = true;
    for (const h of this.readyHandlers) h();
  }

  emitBytes(bytes: Uint8Array): void {
    for (const h of this.bytesHandlers) h(bytes);
  }

  emitExit(code = 0): void {
    this.open = false;
    for (const h of this.exitHandlers) h(code);
  }

  emitError(message: string, fatal = true): void {
    if (fatal) {
      this.open = false;
    }
    for (const h of this.errorHandlers) h(message);
  }

  onReady(handler: () => void): () => void {
    this.readyHandlers.add(handler);
    return () => this.readyHandlers.delete(handler);
  }

  onBytes(handler: (bytes: Uint8Array) => void): () => void {
    this.bytesHandlers.add(handler);
    return () => this.bytesHandlers.delete(handler);
  }

  onExit(handler: (code: number) => void): () => void {
    this.exitHandlers.add(handler);
    return () => this.exitHandlers.delete(handler);
  }

  onStatus(handler: (text: string) => void): () => void {
    this.statusHandlers.add(handler);
    return () => this.statusHandlers.delete(handler);
  }

  onError(handler: (message: string) => void): () => void {
    this.errorHandlers.add(handler);
    return () => this.errorHandlers.delete(handler);
  }
}

export class MockWorker implements WorkerLike {
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: ErrorEvent) => void) | null = null;
  readonly posted: unknown[] = [];
  terminated = false;

  postMessage(message: unknown): void {
    this.posted.push(message);
  }

  emitMessage(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent);
  }

  emitError(message: string): void {
    this.onerror?.({ message } as ErrorEvent);
  }

  terminate(): void {
    this.terminated = true;
  }
}

/**
 * `RpcClient` over a mock transport. The mocks emit one whole frame per call, so each chunk goes
 * straight to the control-frame dispatcher that production feeds from the Rust slicer.
 */
export function createMockRpcClient(options: Omit<RpcClientOptions, 'onStreamBytes'>): RpcClient {
  const rpc: RpcClient = new RpcClient({
    ...options,
    onStreamBytes: (frame) => rpc.dispatchControlFrame(frame),
  });
  return rpc;
}

let chunkId = 0;

/** Runs a Lua chunk from a file in the workspace, and returns the table that the chunk returns. */
export async function runChunk<R = Record<string, unknown>>(
  page: Page,
  daemon: DaemonHandle,
  body: string,
  timeout = 15_000,
): Promise<R> {
  chunkId += 1;
  const chunk = path.join(daemon.workdir, `.chunk-${chunkId}.lua`);
  const out = path.join(daemon.workdir, `.chunk-${chunkId}.json`);
  fs.writeFileSync(chunk, body, 'utf8');
  // The host wrote the chunk, so the workspace listing in the HOSTFS cache may not have it.
  await runNvimLua(
    page,
    `require('webnvim.vfs').clear_path(${JSON.stringify(chunk)}); local ok, res = xpcall(function() return dofile(${JSON.stringify(chunk)}) end, debug.traceback); vim.fn.writefile({ vim.json.encode(ok and res or { chunk_error = res }) }, ${JSON.stringify(out)}); vim.cmd('redraw!')`,
  );
  let parsed: unknown;
  await expect
    .poll(
      () => {
        try {
          parsed = JSON.parse(fs.readFileSync(out, 'utf8'));
          return true;
        } catch {
          return false;
        }
      },
      { timeout },
    )
    .toBe(true);
  expect((parsed as { chunk_error?: string }).chunk_error).toBeUndefined();
  return parsed as R;
}
