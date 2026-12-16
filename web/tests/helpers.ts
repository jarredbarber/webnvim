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

export interface OpenEditorOptions {
  sessionId?: string;
  width?: number;
  height?: number;
  expectedText?: string;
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
    await page.waitForFunction((needle) => {
      const w = window.__webnvim;
      if (!w) return false;
      for (let r = 0; r < w.rows(); r += 1) {
        if (w.getRowText(r).includes(needle)) return true;
      }
      return false;
    }, options.expectedText);
  }
  await page.locator('#editor-canvas').click();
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
        __setMockVisualViewport: (next: {
          width?: number;
          height?: number;
          offsetTop?: number;
          offsetLeft?: number;
        }) => void;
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
