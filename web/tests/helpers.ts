import { expect, type Locator, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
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
 * Wait for local-echo speculative predictions to reconcile (`pendingPredictionCount() === 0`)
 * and two `rAF` frames to render.
 */
export async function waitForPredictionsReconciled(page: Page): Promise<void> {
  await page.waitForFunction(
    () => window.__webnvim?.isConnected() === true && window.__webnvim.pendingPredictionCount() === 0,
  );
  await waitForAnimationFrames(page);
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
  await waitForEditorConnected(page);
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

/** Execute an Ex command (e.g. `:lua ...` or `:luafile ...`) and wait for Normal mode. */
export async function runNvimCommand(page: Page, command: string): Promise<void> {
  const text = command.startsWith(':') ? command : `:${command}`;
  await page.keyboard.type(text, { delay: 2 });
  await page.waitForFunction(() => (window.__webnvim?.mode() ?? '').startsWith('cmdline'));
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');
}

/** Execute a `:lua ...` command in the focused Neovim session and wait for it to commit. */
export async function runNvimLua(page: Page, luaCode: string): Promise<void> {
  const escaped = luaCode.replace(/\n/g, ' ');
  await runNvimCommand(page, `:lua ${escaped}`);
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

export class MockRpcWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: MockRpcWebSocket[] = [];

  readonly url: string;
  binaryType = 'blob';
  readyState = MockRpcWebSocket.CONNECTING;
  readonly sent: Uint8Array[] = [];
  private listeners = new Map<string, Array<(ev: unknown) => void>>();

  constructor(url: string) {
    this.url = url;
    MockRpcWebSocket.instances.push(this);
  }

  addEventListener(type: string, cb: (ev: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(cb);
    this.listeners.set(type, list);
  }

  emit(type: string, ev: unknown = {}): void {
    for (const cb of this.listeners.get(type) ?? []) {
      cb(ev);
    }
  }

  emitBinary(bytes: Uint8Array): void {
    const buf = bytes.slice().buffer;
    this.emit('message', { data: buf });
  }

  open(): void {
    this.readyState = MockRpcWebSocket.OPEN;
    this.emit('open', {});
  }

  drop(): void {
    this.readyState = MockRpcWebSocket.CLOSED;
    this.emit('close', { code: 1006, reason: 'drop' });
  }

  send(data: unknown): void {
    if (data instanceof Uint8Array) {
      this.sent.push(data.slice());
    } else if (data instanceof ArrayBuffer) {
      this.sent.push(new Uint8Array(data.slice(0)));
    }
  }

  close(): void {
    this.readyState = MockRpcWebSocket.CLOSED;
    this.emit('close', { code: 1000, reason: 'normal' });
  }
}

export interface MockRpcEnv {
  setVisibility: (next: 'visible' | 'hidden') => void;
  dispatchVisibilityChange: () => void;
  dispatchOnline: () => void;
}

export async function withMockRpcEnv(fn: (env: MockRpcEnv) => Promise<void>): Promise<void> {
  MockRpcWebSocket.instances = [];
  const docListeners = new Map<string, Array<() => void>>();
  const winListeners = new Map<string, Array<() => void>>();
  let visibilityState: 'visible' | 'hidden' = 'visible';

  const origWs = globalThis.WebSocket;
  const origDoc = (globalThis as { document?: unknown }).document;
  const origWin = (globalThis as { window?: unknown }).window;

  (globalThis as { WebSocket: unknown }).WebSocket = MockRpcWebSocket;
  (globalThis as { document: unknown }).document = {
    get visibilityState() {
      return visibilityState;
    },
    addEventListener: (type: string, cb: () => void) => {
      const list = docListeners.get(type) ?? [];
      list.push(cb);
      docListeners.set(type, list);
    },
    removeEventListener: (type: string, cb: () => void) => {
      docListeners.set(
        type,
        (docListeners.get(type) ?? []).filter((fnItem) => fnItem !== cb),
      );
    },
  };
  (globalThis as { window: unknown }).window = {
    addEventListener: (type: string, cb: () => void) => {
      const list = winListeners.get(type) ?? [];
      list.push(cb);
      winListeners.set(type, list);
    },
    removeEventListener: (type: string, cb: () => void) => {
      winListeners.set(
        type,
        (winListeners.get(type) ?? []).filter((fnItem) => fnItem !== cb),
      );
    },
  };

  try {
    await fn({
      setVisibility: (next) => {
        visibilityState = next;
      },
      dispatchVisibilityChange: () => {
        for (const cb of docListeners.get('visibilitychange') ?? []) cb();
      },
      dispatchOnline: () => {
        for (const cb of winListeners.get('online') ?? []) cb();
      },
    });
  } finally {
    (globalThis as { WebSocket: unknown }).WebSocket = origWs;
    (globalThis as { document: unknown }).document = origDoc;
    (globalThis as { window: unknown }).window = origWin;
  }
}

export interface DelayProxyHandle {
  url: string;
  stop: () => Promise<void>;
}

function createDelayedWriter(
  dest: net.Socket,
  delayMs: number,
  activeTimers: Set<ReturnType<typeof setTimeout>>,
): { push: (chunk: Buffer) => void; flushClose: () => void } {
  const queue: Array<{ due: number; chunk: Buffer }> = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let endAfterFlush = false;

  const drain = (): void => {
    timer = null;
    const now = performance.now();
    while (queue.length > 0 && queue[0].due <= now + 0.5) {
      const item = queue.shift()!;
      if (!dest.destroyed) {
        dest.write(item.chunk);
      }
    }
    if (queue.length > 0) {
      const waitMs = Math.max(1, Math.ceil(queue[0].due - performance.now()));
      const t = setTimeout(() => {
        activeTimers.delete(t);
        drain();
      }, waitMs);
      timer = t;
      activeTimers.add(t);
    } else if (endAfterFlush && !dest.destroyed) {
      dest.end();
    }
  };

  return {
    push(chunk: Buffer) {
      if (chunk.length === 0) return;
      queue.push({ due: performance.now() + delayMs, chunk: Buffer.from(chunk) });
      if (timer === null) {
        const t = setTimeout(() => {
          activeTimers.delete(t);
          drain();
        }, delayMs);
        timer = t;
        activeTimers.add(t);
      }
    },
    flushClose() {
      endAfterFlush = true;
      if (queue.length === 0 && !dest.destroyed) {
        dest.end();
      }
    },
  };
}

/**
 * Starts a local HTTP + WebSocket proxy in front of `targetBaseUrl`.
 * HTTP requests are forwarded immediately; `/ws` WebSocket traffic is delayed
 * by `oneWayDelayMs` in each direction (total RTT ≈ `2 * oneWayDelayMs`).
 */
export async function startWsDelayProxy(
  targetBaseUrl: string,
  oneWayDelayMs: number,
): Promise<DelayProxyHandle> {
  const target = new URL(targetBaseUrl);
  const targetHost = target.hostname;
  const targetPort = Number(target.port);

  const activeSockets = new Set<net.Socket>();
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();

  const server = http.createServer((req, res) => {
    const proxyReq = http.request(
      {
        hostname: targetHost,
        port: targetPort,
        path: req.url,
        method: req.method,
        headers: req.headers,
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
        proxyRes.pipe(res);
      },
    );
    proxyReq.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(502);
      }
      res.end();
    });
    req.on('error', () => {
      proxyReq.destroy();
    });
    req.pipe(proxyReq);
  });

  server.on('upgrade', (req, clientSocket: net.Socket, head) => {
    const upstream = net.connect(targetPort, targetHost);
    activeSockets.add(clientSocket);
    activeSockets.add(upstream);

    const cleanup = (): void => {
      activeSockets.delete(clientSocket);
      activeSockets.delete(upstream);
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!upstream.destroyed) upstream.destroy();
    };

    clientSocket.on('error', cleanup);
    upstream.on('error', cleanup);
    clientSocket.on('close', () => {
      activeSockets.delete(clientSocket);
      if (!upstream.destroyed) upstream.end();
    });
    upstream.on('close', () => {
      activeSockets.delete(upstream);
      if (!clientSocket.destroyed) clientSocket.end();
    });

    const headerLines: string[] = [
      `${req.method ?? 'GET'} ${req.url ?? '/'} HTTP/${req.httpVersion}`,
    ];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      headerLines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
    }
    upstream.write(`${headerLines.join('\r\n')}\r\n\r\n`);
    if (head.length > 0) {
      upstream.write(head);
    }

    const toUpstream = createDelayedWriter(upstream, oneWayDelayMs, activeTimers);
    const toClient = createDelayedWriter(clientSocket, oneWayDelayMs, activeTimers);

    clientSocket.on('data', (chunk: Buffer) => {
      toUpstream.push(chunk);
    });
    clientSocket.on('end', () => {
      toUpstream.flushClose();
    });

    let handshakeDone = false;
    let handshakeBuf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    upstream.on('data', (chunk: Buffer) => {
      if (handshakeDone) {
        toClient.push(chunk);
        return;
      }
      handshakeBuf = Buffer.concat([handshakeBuf, chunk]);
      const headerEnd = handshakeBuf.indexOf('\r\n\r\n');
      if (headerEnd === -1) {
        return;
      }
      handshakeDone = true;
      const splitAt = headerEnd + 4;
      if (!clientSocket.destroyed) {
        clientSocket.write(handshakeBuf.subarray(0, splitAt));
      }
      if (splitAt < handshakeBuf.length) {
        toClient.push(handshakeBuf.subarray(splitAt));
      }
      handshakeBuf = Buffer.alloc(0);
    });
    upstream.on('end', () => {
      toClient.flushClose();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind delay proxy');
  }

  return {
    url: `http://127.0.0.1:${addr.port}`,
    stop: async () => {
      for (const t of activeTimers) {
        clearTimeout(t);
      }
      activeTimers.clear();
      for (const sock of activeSockets) {
        sock.destroy();
      }
      activeSockets.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}
