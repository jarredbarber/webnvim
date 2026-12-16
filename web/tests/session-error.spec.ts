import { test, expect } from '@playwright/test';
import { AppRouter, matchRoute, type AppRoute, type ViewHandle } from '../src/ui/router';
import { startDaemon } from './helpers';

interface AllocSpy {
  wasmInstantiate: number;
  webgl2: number;
  webSockets: string[];
  resizeObservers: number;
  windowKeydownListeners: number;
  canvasPointerListeners: number;
}

interface LateKeyEvent {
  key: string;
  defaultPrevented: boolean;
}

declare global {
  interface Window {
    __allocSpy?: AllocSpy;
    __wsUrls?: string[];
    __lateKeyEvents?: LateKeyEvent[];
  }
}

test('navigating to /s/nonexistent skips WASM/WebGL2/WebSocket/Keyboard/Mouse allocation and allows Tab/Enter back to /', async ({
  page,
}) => {
  const daemon = await startDaemon();
  try {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.addInitScript(() => {
      const spy: AllocSpy = {
        wasmInstantiate: 0,
        webgl2: 0,
        webSockets: [],
        resizeObservers: 0,
        windowKeydownListeners: 0,
        canvasPointerListeners: 0,
      };
      window.__allocSpy = spy;

      const origInstantiate = WebAssembly.instantiate.bind(WebAssembly);
      WebAssembly.instantiate = ((...args: Parameters<typeof WebAssembly.instantiate>) => {
        spy.wasmInstantiate += 1;
        return origInstantiate(...args);
      }) as typeof WebAssembly.instantiate;

      if (typeof WebAssembly.instantiateStreaming === 'function') {
        const origStreaming = WebAssembly.instantiateStreaming.bind(WebAssembly);
        WebAssembly.instantiateStreaming = ((
          ...args: Parameters<typeof WebAssembly.instantiateStreaming>
        ) => {
          spy.wasmInstantiate += 1;
          return origStreaming(...args);
        }) as typeof WebAssembly.instantiateStreaming;
      }

      const origGetContext = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (
        this: HTMLCanvasElement,
        contextId: string,
        ...rest: unknown[]
      ) {
        if (contextId === 'webgl2') {
          spy.webgl2 += 1;
        }
        return (origGetContext as (...a: unknown[]) => unknown).call(this, contextId, ...rest);
      } as typeof HTMLCanvasElement.prototype.getContext;

      const OrigWebSocket = window.WebSocket;
      window.WebSocket = function (
        this: WebSocket,
        url: string | URL,
        protocols?: string | string[],
      ) {
        spy.webSockets.push(String(url));
        return protocols === undefined
          ? new OrigWebSocket(url)
          : new OrigWebSocket(url, protocols);
      } as unknown as typeof WebSocket;
      window.WebSocket.prototype = OrigWebSocket.prototype;
      Object.assign(window.WebSocket, OrigWebSocket);

      const OrigResizeObserver = window.ResizeObserver;
      window.ResizeObserver = class extends OrigResizeObserver {
        constructor(callback: ResizeObserverCallback) {
          super(callback);
          spy.resizeObservers += 1;
        }
      };

      const origWindowAdd = window.addEventListener.bind(window);
      window.addEventListener = ((
        type: string,
        listener: EventListenerOrEventListenerObject,
        options?: boolean | AddEventListenerOptions,
      ) => {
        if (type === 'keydown') {
          spy.windowKeydownListeners += 1;
        }
        return origWindowAdd(type, listener, options);
      }) as typeof window.addEventListener;

      const origCanvasAdd = HTMLCanvasElement.prototype.addEventListener;
      HTMLCanvasElement.prototype.addEventListener = function (
        this: HTMLCanvasElement,
        type: string,
        listener: EventListenerOrEventListenerObject,
        options?: boolean | AddEventListenerOptions,
      ) {
        if (type === 'pointerdown' || type === 'wheel') {
          spy.canvasPointerListeners += 1;
        }
        return origCanvasAdd.call(this, type, listener, options);
      } as typeof HTMLCanvasElement.prototype.addEventListener;
    });

    await page.setViewportSize({ width: 1024, height: 700 });
    await page.goto(`${daemon.url}/s/nonexistent`);

    await expect(page.locator('#session-error')).toBeVisible();
    await expect(page.locator('#session-error-home-link')).toBeFocused();
    await expect(page.locator('#editor-canvas')).not.toBeFocused();
    await expect(page.locator('#editor-input')).toHaveCount(0);
    await expect(page.locator('#editor-accessory-bar')).toHaveCount(0);

    const alloc = await page.evaluate(() => ({
      spy: window.__allocSpy!,
      hasDebugApi: window.__webnvim !== undefined,
    }));
    expect(alloc.hasDebugApi).toBe(false);
    expect(alloc.spy.wasmInstantiate).toBe(0);
    expect(alloc.spy.webgl2).toBe(0);
    expect(alloc.spy.webSockets).toEqual([]);
    expect(alloc.spy.resizeObservers).toBe(0);
    expect(alloc.spy.windowKeydownListeners).toBe(0);
    expect(alloc.spy.canvasPointerListeners).toBe(0);

    // Click the non-focusable error message to clear focus from the link, then verify Tab navigates
    // cleanly to #session-error-home-link and Enter returns to /.
    await page.locator('#session-error-message').click();
    await expect(page.locator('#session-error-home-link')).not.toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.locator('#session-error-home-link')).toBeFocused();
    await page.keyboard.press('Enter');

    await expect(page).toHaveURL(`${daemon.url}/`);
    await expect(page.locator('#sessions-list')).toBeVisible();
    expect(pageErrors).toEqual([]);
  } finally {
    await daemon.stop();
  }
});

test('deleting a live session mid-session halts reconnects, disables input, blurs canvas, focuses link, and navigates back via Tab/Enter', async ({
  page,
}) => {
  const daemon = await startDaemon();
  try {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.addInitScript(() => {
      window.__wsUrls = [];
      const OrigWebSocket = window.WebSocket;
      window.WebSocket = function (
        this: WebSocket,
        url: string | URL,
        protocols?: string | string[],
      ) {
        window.__wsUrls!.push(String(url));
        return protocols === undefined
          ? new OrigWebSocket(url)
          : new OrigWebSocket(url, protocols);
      } as unknown as typeof WebSocket;
      window.WebSocket.prototype = OrigWebSocket.prototype;
      Object.assign(window.WebSocket, OrigWebSocket);
    });

    const createResp = await page.request.post(`${daemon.url}/api/sessions`, {
      data: { title: 'Mid-session Delete Target' },
    });
    expect(createResp.ok()).toBe(true);
    const created = (await createResp.json()) as { id: string };

    await page.setViewportSize({ width: 1024, height: 700 });
    await page.goto(`${daemon.url}/s/${created.id}`);
    await page.waitForFunction(() => window.__webnvim?.isConnected() === true);
    await expect(page.locator('#editor-input')).toBeFocused();
    await expect(page.locator('#editor-accessory-bar')).toHaveCount(1);

    // Open and close the drawer once so fileNavigator and sheetControls are allocated prior to expiry.
    await page.locator('#editor-files-drawer-btn').click();
    await expect(page.locator('#editor-file-drawer')).toBeVisible();
    await page.locator('#editor-file-drawer-close').click();
    await expect(page.locator('#editor-file-drawer')).toBeHidden();
    await expect(page.locator('#editor-input')).toBeFocused();

    // Register a late window keydown observer; active KeyboardController would stopPropagation before this runs.
    await page.evaluate(() => {
      window.__lateKeyEvents = [];
      window.addEventListener('keydown', (event) => {
        window.__lateKeyEvents!.push({
          key: event.key,
          defaultPrevented: event.defaultPrevented,
        });
      });
    });

    const wsCountBeforeDelete = await page.evaluate(() => window.__wsUrls!.length);
    expect(wsCountBeforeDelete).toBeGreaterThanOrEqual(1);

    const deleteResp = await page.request.delete(`${daemon.url}/api/sessions/${created.id}`);
    expect(deleteResp.ok()).toBe(true);

    await expect(page.locator('#session-error')).toBeVisible();
    await expect(page.locator('#editor-canvas')).not.toBeFocused();
    await expect(page.locator('#editor-input')).not.toBeFocused();
    await expect(page.locator('#editor-accessory-bar')).toHaveCount(0);
    await expect(page.locator('#session-error-home-link')).toBeFocused();
    expect(await page.evaluate(() => window.__webnvim)).toBeUndefined();
    expect(await page.evaluate(() => window.__webnvim?.isConnected() ?? false)).toBe(false);

    // Wait past initial reconnect backoff and fire online event to confirm reconnects stay halted.
    await page.waitForTimeout(600);
    await page.evaluate(() => {
      window.dispatchEvent(new Event('online'));
    });
    await page.waitForTimeout(150);
    const wsCountAfterDelete = await page.evaluate(() => window.__wsUrls!.length);
    expect(wsCountAfterDelete).toBe(wsCountBeforeDelete);

    // Verify MouseController is disposed/disabled (pointerdown and wheel on canvas are not intercepted).
    const mouseNotIntercepted = await page.evaluate(() => {
      const canvasEl = document.getElementById('editor-canvas')!;
      const pointerNotPrevented = canvasEl.dispatchEvent(
        new PointerEvent('pointerdown', { button: 0, cancelable: true, bubbles: true }),
      );
      const wheelNotPrevented = canvasEl.dispatchEvent(
        new WheelEvent('wheel', { deltaY: 48, cancelable: true, bubbles: true }),
      );
      return { pointerNotPrevented, wheelNotPrevented };
    });
    expect(mouseNotIntercepted).toEqual({
      pointerNotPrevented: true,
      wheelNotPrevented: true,
    });
    await expect(page.locator('#editor-canvas')).not.toBeFocused();
    await expect(page.locator('#editor-input')).not.toBeFocused();

    // Move focus away from the link onto the error message and verify Escape/Space/Tab are not intercepted by KeyboardController.
    await page.locator('#session-error-message').click();
    await expect(page.locator('#session-error-home-link')).not.toBeFocused();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Space');
    await page.keyboard.press('Tab');

    await expect(page.locator('#session-error-home-link')).toBeFocused();

    const lateKeys = await page.evaluate(() => window.__lateKeyEvents!);
    expect(lateKeys).toEqual([
      { key: 'Escape', defaultPrevented: false },
      { key: ' ', defaultPrevented: false },
      { key: 'Tab', defaultPrevented: false },
    ]);

    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(`${daemon.url}/`);
    await expect(page.locator('#sessions-list')).toBeVisible();
    expect(pageErrors).toEqual([]);
  } finally {
    await daemon.stop();
  }
});

test('matchRoute falls back to landing on malformed percent-encoding and /s/%E0%A4%A renders landing page', async ({
  page,
}) => {
  expect(matchRoute('/s/%E0%A4%A')).toEqual({ kind: 'landing' });
  expect(matchRoute('/s/%')).toEqual({ kind: 'landing' });
  expect(matchRoute('/s/%ZZ')).toEqual({ kind: 'landing' });

  const daemon = await startDaemon();
  try {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.setViewportSize({ width: 1024, height: 700 });
    await page.goto(`${daemon.url}/s/%E0%A4%A`);

    await expect(page.locator('#sessions-list')).toBeVisible();
    expect(pageErrors).toEqual([]);
  } finally {
    await daemon.stop();
  }
});

test('AppRouter.renderRoute resets renderingPath in try/finally when renderView rejects', async () => {
  const globalAny = globalThis as unknown as {
    window?: unknown;
    document?: unknown;
  };
  const prevWindow = globalAny.window;
  const prevDocument = globalAny.document;

  let currentPathname = '/';
  const mockWindow = {
    location: {
      origin: 'http://localhost:3000',
      get pathname() {
        return currentPathname;
      },
    },
    history: {
      pushState: (_state: unknown, _title: string, url: string) => {
        currentPathname = url;
      },
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const mockDocument = {
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const mockRoot = {
    replaceChildren: () => {},
  } as unknown as HTMLElement;

  globalAny.window = mockWindow;
  globalAny.document = mockDocument;

  try {
    const renderedRoutes: AppRoute[] = [];
    let failSettings = true;

    const router = new AppRouter(mockRoot, async (route): Promise<ViewHandle> => {
      renderedRoutes.push(route);
      if (route.kind === 'settings' && failSettings) {
        throw new Error('simulated settings failure');
      }
      return { dispose: () => {} };
    });

    router.start();
    await new Promise((r) => setTimeout(r, 10));
    expect(renderedRoutes).toEqual([{ kind: 'landing' }]);

    // First navigation to /settings rejects; renderingPath must be cleared in finally.
    router.navigate('/settings');
    await new Promise((r) => setTimeout(r, 10));
    expect(renderedRoutes).toEqual([{ kind: 'landing' }, { kind: 'settings' }]);

    // Subsequent navigation to /settings must still invoke renderView rather than being ignored.
    failSettings = false;
    router.navigate('/settings');
    await new Promise((r) => setTimeout(r, 10));
    expect(renderedRoutes).toEqual([
      { kind: 'landing' },
      { kind: 'settings' },
      { kind: 'settings' },
    ]);

    // Generation guard: stale rejection must not clear a newer pending navigation's renderingPath.
    let rejectSlow!: (err: Error) => void;
    let resolveNext!: (handle: ViewHandle) => void;
    const staleCalls: string[] = [];
    const raceRouter = new AppRouter(mockRoot, (route): Promise<ViewHandle> => {
      staleCalls.push(route.kind);
      if (route.kind === 'editor') {
        return new Promise<ViewHandle>((_resolve, reject) => {
          rejectSlow = reject;
        });
      }
      if (route.kind === 'settings') {
        return new Promise<ViewHandle>((resolve) => {
          resolveNext = resolve;
        });
      }
      return Promise.resolve({ dispose: () => {} });
    });

    currentPathname = '/';
    raceRouter.start();
    await new Promise((r) => setTimeout(r, 10));

    raceRouter.navigate('/s/slow');
    raceRouter.navigate('/settings');
    rejectSlow(new Error('stale failure'));
    await new Promise((r) => setTimeout(r, 10));

    // Navigating to /settings again while /settings is STILL pending must be deduplicated
    // (proving the stale rejection did NOT clear /settings's renderingPath).
    raceRouter.navigate('/settings');
    expect(staleCalls).toEqual(['landing', 'editor', 'settings']);

    resolveNext({ dispose: () => {} });
    await new Promise((r) => setTimeout(r, 10));

    router.dispose();
    raceRouter.dispose();
  } finally {
    globalAny.window = prevWindow;
    globalAny.document = prevDocument;
  }
});
