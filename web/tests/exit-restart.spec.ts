import { expect, test } from '@playwright/test';
import {
  openEditor,
  startDaemon,
  waitForAnimationsSettled,
  waitForCanvasText,
  waitForEditorConnected,
  waitForSystemConnected,
} from './helpers';

test('normal exit (:qa! / :qa) shows clean exit overlay, marks disconnected, and restarts via Enter and Space', async ({
  page,
}) => {
  const daemon = await startDaemon({ initialContent: 'initial line\n' });
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  try {
    await openEditor(page, daemon.url, {
      width: 1024,
      height: 700,
      expectedText: 'initial line',
      expectedRow: 0,
    });

    // Exit cleanly with :qa
    await page.keyboard.type(':qa', { delay: 10 });
    await page.keyboard.press('Enter');

    const overlay = page.locator('.editor-exit-overlay');
    const restartBtn = page.locator('.editor-restart-btn');
    await expect(overlay).toBeVisible({ timeout: 10_000 });
    await expect(overlay).toHaveAttribute('data-exit-kind', 'exited');

    const cleanTitle = await page.locator('.editor-exit-title').textContent();
    const cleanMessage = await page.locator('.editor-exit-message').textContent();
    expect(cleanTitle).toMatch(/exited/i);
    expect(cleanMessage).toMatch(/clean|code 0/i);

    expect(await page.evaluate(() => window.__webnvim?.isConnected())).toBe(false);

    // Restart button is auto-focused; non-activation keys must not reach dead session or dismiss overlay
    await expect(restartBtn).toBeFocused();
    await page.keyboard.type('abc', { delay: 10 });
    await expect(overlay).toBeVisible();

    // Activate Restart via Enter key
    await page.keyboard.press('Enter');
    await expect(overlay).toBeHidden({ timeout: 10_000 });

    await waitForEditorConnected(page, 15_000);
    await waitForSystemConnected(page, 15_000);
    await waitForAnimationsSettled(page);

    // Verify new editor works cleanly with normal typing
    await page.keyboard.type('irestarted_enter', { delay: 10 });
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');
    await waitForCanvasText(page, 'restarted_enter', { row: 0 });

    // Exit again cleanly with :qa (clean buffer) and restart via Space key
    await page.keyboard.type(':qa!', { delay: 10 });
    await page.keyboard.press('Enter');

    await expect(overlay).toBeVisible({ timeout: 10_000 });
    await expect(overlay).toHaveAttribute('data-exit-kind', 'exited');
    expect(await page.evaluate(() => window.__webnvim?.isConnected())).toBe(false);
    await expect(restartBtn).toBeFocused();

    await page.keyboard.press('Space');
    await expect(overlay).toBeHidden({ timeout: 10_000 });

    await waitForEditorConnected(page, 15_000);
    await waitForSystemConnected(page, 15_000);
    await waitForAnimationsSettled(page);

    await page.keyboard.type('irestarted_space', { delay: 10 });
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');
    await waitForCanvasText(page, 'restarted_space', { row: 0 });

    expect(pageErrors).toEqual([]);
  } finally {
    await daemon.stop();
  }
});

test('crash and non-zero exit (:cq) show distinct error overlay with details, mark disconnected, and restart via mouse click', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const OrigWorker = window.Worker;
    const workers: Worker[] = [];
    (window as unknown as { __trackedWorkers: Worker[] }).__trackedWorkers = workers;

    class TrackedWorker extends OrigWorker {
      constructor(scriptURL: string | URL, options?: WorkerOptions) {
        super(scriptURL, options);
        workers.push(this);
      }
    }
    window.Worker = TrackedWorker as unknown as typeof Worker;
  });

  const daemon = await startDaemon({ initialContent: 'crash test\n' });
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  try {
    await openEditor(page, daemon.url, {
      width: 1024,
      height: 700,
      expectedText: 'crash test',
      expectedRow: 0,
    });

    // 1. Trigger a post-connect fatal worker error event
    await page.evaluate(() => {
      const workers = (window as unknown as { __trackedWorkers: Worker[] }).__trackedWorkers;
      const active = workers[workers.length - 1];
      active.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'error', message: 'Simulated nvim-wasm crash: RuntimeError' },
        }),
      );
    });

    const overlay = page.locator('.editor-exit-overlay');
    const restartBtn = page.locator('.editor-restart-btn');
    await expect(overlay).toBeVisible({ timeout: 10_000 });
    await expect(overlay).toHaveAttribute('data-exit-kind', 'error');

    const crashTitle = await page.locator('.editor-exit-title').textContent();
    const crashMessage = await page.locator('.editor-exit-message').textContent();
    expect(crashTitle).toMatch(/crash|error/i);
    expect(crashMessage).toContain('Simulated nvim-wasm crash: RuntimeError');
    expect(await page.evaluate(() => window.__webnvim?.isConnected())).toBe(false);

    // Restart via mouse click
    await restartBtn.click();
    await expect(overlay).toBeHidden({ timeout: 10_000 });

    await waitForEditorConnected(page, 15_000);
    await waitForSystemConnected(page, 15_000);
    await waitForAnimationsSettled(page);

    await page.keyboard.type('irecovered_from_crash', { delay: 10 });
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');
    await waitForCanvasText(page, 'recovered_from_crash', { row: 0 });

    // 2. Real non-zero exit via :cq in Neovim
    await page.keyboard.type(':cq', { delay: 10 });
    await page.keyboard.press('Enter');

    await expect(overlay).toBeVisible({ timeout: 10_000 });
    await expect(overlay).toHaveAttribute('data-exit-kind', 'error');
    const cqMessage = await page.locator('.editor-exit-message').textContent();
    expect(cqMessage).toContain('1');
    expect(await page.evaluate(() => window.__webnvim?.isConnected())).toBe(false);

    await restartBtn.click();
    await expect(overlay).toBeHidden({ timeout: 10_000 });

    await waitForEditorConnected(page, 15_000);
    await waitForSystemConnected(page, 15_000);
    await waitForAnimationsSettled(page);

    await page.keyboard.type('irecovered_from_cq', { delay: 10 });
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');
    await waitForCanvasText(page, 'recovered_from_cq', { row: 0 });

    expect(pageErrors).toEqual([]);
  } finally {
    await daemon.stop();
  }
});

test('restart leaks zero workers, timers, rAF loops, or listeners, and beforeunload cleans up restarted session', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const OrigWorker = window.Worker;
    let createdWorkers = 0;
    let terminatedWorkers = 0;
    const activeWorkers = new Set<Worker>();

    class InstrumentedWorker extends OrigWorker {
      constructor(scriptURL: string | URL, options?: WorkerOptions) {
        super(scriptURL, options);
        createdWorkers += 1;
        activeWorkers.add(this);
      }

      override terminate(): void {
        if (activeWorkers.delete(this)) {
          terminatedWorkers += 1;
        }
        super.terminate();
      }
    }
    window.Worker = InstrumentedWorker as unknown as typeof Worker;

    const activeIntervals = new Set<number>();
    const origSetInterval = window.setInterval.bind(window);
    const origClearInterval = window.clearInterval.bind(window);
    window.setInterval = ((...args: Parameters<typeof setInterval>) => {
      const id = origSetInterval(...args);
      activeIntervals.add(id);
      return id;
    }) as typeof setInterval;
    window.clearInterval = ((id?: number) => {
      if (id !== undefined) activeIntervals.delete(id);
      return origClearInterval(id);
    }) as typeof clearInterval;

    const activeRafs = new Set<number>();
    const origRaf = window.requestAnimationFrame.bind(window);
    const origCancelRaf = window.cancelAnimationFrame.bind(window);
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      let id = 0;
      id = origRaf((ts) => {
        activeRafs.delete(id);
        cb(ts);
      });
      activeRafs.add(id);
      return id;
    }) as typeof requestAnimationFrame;
    window.cancelAnimationFrame = ((id: number) => {
      activeRafs.delete(id);
      return origCancelRaf(id);
    }) as typeof cancelAnimationFrame;

    const windowListenerCounts = new Map<string, Set<EventListenerOrEventListenerObject>>();
    const origAdd = window.addEventListener.bind(window) as (
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | AddEventListenerOptions,
    ) => void;
    const origRemove = window.removeEventListener.bind(window) as (
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | EventListenerOptions,
    ) => void;
    window.addEventListener = ((
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | AddEventListenerOptions,
    ) => {
      if (listener) {
        let set = windowListenerCounts.get(type);
        if (!set) {
          set = new Set();
          windowListenerCounts.set(type, set);
        }
        set.add(listener);
      }
      return origAdd(type, listener, options);
    }) as typeof window.addEventListener;
    window.removeEventListener = ((
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | EventListenerOptions,
    ) => {
      if (listener) {
        windowListenerCounts.get(type)?.delete(listener);
      }
      return origRemove(type, listener, options);
    }) as typeof window.removeEventListener;

    (
      window as unknown as {
        __leakMetrics: () => {
          createdWorkers: number;
          terminatedWorkers: number;
          activeWorkers: number;
          activeIntervals: number;
          activeRafs: number;
          beforeunloadListeners: number;
          pagehideListeners: number;
          keydownListeners: number;
          resizeListeners: number;
        };
      }
    ).__leakMetrics = () => ({
      createdWorkers,
      terminatedWorkers,
      activeWorkers: activeWorkers.size,
      activeIntervals: activeIntervals.size,
      activeRafs: activeRafs.size,
      beforeunloadListeners: windowListenerCounts.get('beforeunload')?.size ?? 0,
      pagehideListeners: windowListenerCounts.get('pagehide')?.size ?? 0,
      keydownListeners: windowListenerCounts.get('keydown')?.size ?? 0,
      resizeListeners: windowListenerCounts.get('resize')?.size ?? 0,
    });
  });

  const daemon = await startDaemon({ initialContent: 'leak check\n' });
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  try {
    await openEditor(page, daemon.url, {
      width: 1024,
      height: 700,
      expectedText: 'leak check',
      expectedRow: 0,
    });

    const initialMetrics = await page.evaluate(() =>
      (
        window as unknown as { __leakMetrics: () => Record<string, number> }
      ).__leakMetrics(),
    );
    expect(initialMetrics.createdWorkers).toBe(1);
    expect(initialMetrics.activeWorkers).toBe(1);
    expect(initialMetrics.beforeunloadListeners).toBe(1);
    expect(initialMetrics.keydownListeners).toBe(1);

    // Exit #1 via :qa!
    await page.keyboard.type(':qa!', { delay: 10 });
    await page.keyboard.press('Enter');
    await expect(page.locator('.editor-exit-overlay')).toBeVisible({ timeout: 10_000 });

    const exitedMetrics = await page.evaluate(() =>
      (
        window as unknown as { __leakMetrics: () => Record<string, number> }
      ).__leakMetrics(),
    );
    expect(exitedMetrics.activeWorkers).toBe(0);
    expect(exitedMetrics.terminatedWorkers).toBe(1);
    expect(exitedMetrics.activeIntervals).toBe(0);
    expect(exitedMetrics.activeRafs).toBe(0);

    // Restart #1
    await page.locator('.editor-restart-btn').click();
    await expect(page.locator('.editor-exit-overlay')).toBeHidden({ timeout: 10_000 });
    await waitForEditorConnected(page, 15_000);
    await waitForSystemConnected(page, 15_000);
    await waitForAnimationsSettled(page);

    // Exit #2 via :qa! and Restart #2
    await page.keyboard.type(':qa!', { delay: 10 });
    await page.keyboard.press('Enter');
    await expect(page.locator('.editor-exit-overlay')).toBeVisible({ timeout: 10_000 });

    await page.locator('.editor-restart-btn').click();
    await expect(page.locator('.editor-exit-overlay')).toBeHidden({ timeout: 10_000 });
    await waitForEditorConnected(page, 15_000);
    await waitForSystemConnected(page, 15_000);
    await waitForAnimationsSettled(page);

    const restartedMetrics = await page.evaluate(() =>
      (
        window as unknown as { __leakMetrics: () => Record<string, number> }
      ).__leakMetrics(),
    );
    expect(restartedMetrics.createdWorkers).toBe(3);
    expect(restartedMetrics.terminatedWorkers).toBe(2);
    expect(restartedMetrics.activeWorkers).toBe(1);
    expect(restartedMetrics.beforeunloadListeners).toBe(1);
    expect(restartedMetrics.keydownListeners).toBe(1);
    expect(restartedMetrics.resizeListeners).toBe(initialMetrics.resizeListeners);

    // Verify typing sends each key exactly once (no duplicate keyboard controllers)
    await page.keyboard.type('iabc123', { delay: 10 });
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');
    await waitForCanvasText(page, 'abc123', { row: 0 });
    const row0 = await page.evaluate(() => window.__webnvim!.getRowText(0));
    expect(row0).not.toContain('aabbcc');

    // Verify resize works cleanly after restart
    const beforeDims = await page.evaluate(() => ({
      cols: window.__webnvim!.cols(),
      rows: window.__webnvim!.rows(),
    }));
    await page.setViewportSize({ width: 640, height: 420 });
    await page.waitForFunction(
      ({ prevCols, prevRows }) => {
        const w = window.__webnvim;
        return w !== undefined && w.cols() < prevCols && w.rows() < prevRows;
      },
      { prevCols: beforeDims.cols, prevRows: beforeDims.rows },
    );

    // Non-destructive beforeunload leaves restarted session alive; pagehide cleans up completely
    await page.evaluate(() => {
      window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
    });
    expect(await page.evaluate(() => window.__webnvim?.isConnected())).toBe(true);

    await page.evaluate(() => {
      window.dispatchEvent(new Event('pagehide'));
    });

    const disposedMetrics = await page.evaluate(() => ({
      metrics: (
        window as unknown as { __leakMetrics: () => Record<string, number> }
      ).__leakMetrics(),
      hasDebugApi: window.__webnvim !== undefined,
      loadingOverlayCount: document.querySelectorAll('.editor-loading-overlay').length,
      exitOverlayCount: document.querySelectorAll('.editor-exit-overlay').length,
    }));
    expect(disposedMetrics.hasDebugApi).toBe(false);
    expect(disposedMetrics.loadingOverlayCount).toBe(0);
    expect(disposedMetrics.exitOverlayCount).toBe(0);
    expect(disposedMetrics.metrics.activeWorkers).toBe(0);
    expect(disposedMetrics.metrics.terminatedWorkers).toBe(3);
    expect(disposedMetrics.metrics.activeIntervals).toBe(0);
    expect(disposedMetrics.metrics.activeRafs).toBe(0);
    expect(disposedMetrics.metrics.beforeunloadListeners).toBe(0);
    expect(disposedMetrics.metrics.pagehideListeners).toBe(0);
    expect(disposedMetrics.metrics.keydownListeners).toBe(0);
    expect(disposedMetrics.metrics.resizeListeners).toBe(0);
    expect(pageErrors).toEqual([]);
  } finally {
    await daemon.stop();
  }
});

test('loading overlay is visible at startup, hides on first redraw flush without blocking focus, and reappears on restart', async ({
  page,
}) => {
  const daemon = await startDaemon({ initialContent: 'loading test\n' });
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  let holdWorkerBoot = true;
  let heldBoots = 0;
  const pendingReleases: Array<() => void> = [];
  const releasePendingBoot = (): void => {
    while (pendingReleases.length > 0) {
      pendingReleases.shift()?.();
    }
  };
  await page.route('**/nvim-wasm*/nvim.js', async (route) => {
    if (holdWorkerBoot) {
      heldBoots += 1;
      await new Promise<void>((resolve) => {
        pendingReleases.push(resolve);
      });
    }
    await route.continue();
  });

  try {
    await page.setViewportSize({ width: 1024, height: 700 });
    await page.goto(daemon.url, { waitUntil: 'domcontentloaded' });

    const loadingOverlay = page.locator('.editor-loading-overlay');
    const exitOverlay = page.locator('.editor-exit-overlay');
    await expect(loadingOverlay).toBeVisible({ timeout: 5_000 });
    await expect(loadingOverlay).toContainText('Loading Neovim...');
    // The spinner would force a full-screen blur on every frame and starve Neovim startup.
    await expect(loadingOverlay).toHaveCSS('backdrop-filter', 'none');
    await expect(exitOverlay).toBeHidden();

    // Release boot gate and wait for Neovim's first redraw flush + connection
    await expect.poll(() => heldBoots).toBe(1);
    holdWorkerBoot = false;
    releasePendingBoot();

    await waitForEditorConnected(page, 15_000);
    await waitForSystemConnected(page, 15_000);
    await expect(loadingOverlay).toBeHidden({ timeout: 10_000 });
    await waitForAnimationsSettled(page);

    // Hidden loading overlay must not block canvas click/focus or typing
    await page.locator('#editor-canvas').click();
    await page.keyboard.type('iafter_loading', { delay: 10 });
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');
    await waitForCanvasText(page, 'after_loading', { row: 0 });

    // Exit cleanly, then gate the restarted worker boot to verify loading overlay reappears
    await page.keyboard.type(':qa!', { delay: 10 });
    await page.keyboard.press('Enter');
    await expect(exitOverlay).toBeVisible({ timeout: 10_000 });
    await expect(loadingOverlay).toBeHidden();

    holdWorkerBoot = true;
    await page.locator('.editor-restart-btn').click();
    await expect(exitOverlay).toBeHidden({ timeout: 10_000 });
    await expect(loadingOverlay).toBeVisible({ timeout: 5_000 });
    await expect(loadingOverlay).toContainText('Loading Neovim...');

    await expect.poll(() => heldBoots).toBe(2);
    holdWorkerBoot = false;
    releasePendingBoot();

    await waitForEditorConnected(page, 15_000);
    await waitForSystemConnected(page, 15_000);
    await expect(loadingOverlay).toBeHidden({ timeout: 10_000 });
    await waitForAnimationsSettled(page);

    await page.locator('#editor-canvas').click();
    await page.keyboard.type('iafter_restart', { delay: 10 });
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');
    await waitForCanvasText(page, 'after_restart', { row: 0 });

    expect(pageErrors).toEqual([]);
  } finally {
    holdWorkerBoot = false;
    releasePendingBoot();
    await daemon.stop();
  }
});

test('loading overlay hides cleanly when early error or exit occurs before first redraw flush', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const OrigWorker = window.Worker;
    let workerCount = 0;

    class EarlyFailWorker extends OrigWorker {
      private readonly workerIndex: number;

      constructor(scriptURL: string | URL, options?: WorkerOptions) {
        super(scriptURL, options);
        workerCount += 1;
        this.workerIndex = workerCount;
      }

      override postMessage(
        message: unknown,
        optionsOrTransfer?: StructuredSerializeOptions | Transferable[],
      ): void {
        if (
          (this.workerIndex === 1 || this.workerIndex === 2) &&
          message &&
          typeof message === 'object' &&
          (message as { type?: string }).type === 'init'
        ) {
          const idx = this.workerIndex;
          queueMicrotask(() => {
            if (idx === 1) {
              this.dispatchEvent(
                new MessageEvent('message', {
                  data: { type: 'error', message: 'Simulated early boot error' },
                }),
              );
            } else {
              this.dispatchEvent(
                new MessageEvent('message', {
                  data: { type: 'exited', code: 2 },
                }),
              );
            }
          });
          return;
        }
        if (Array.isArray(optionsOrTransfer)) {
          super.postMessage(message, optionsOrTransfer);
        } else {
          super.postMessage(message, optionsOrTransfer);
        }
      }
    }

    window.Worker = EarlyFailWorker as unknown as typeof Worker;
  });

  const daemon = await startDaemon({ initialContent: 'early fail recovery\n' });
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  try {
    await page.setViewportSize({ width: 1024, height: 700 });
    await page.goto(daemon.url, { waitUntil: 'domcontentloaded' });

    const loadingOverlay = page.locator('.editor-loading-overlay');
    const exitOverlay = page.locator('.editor-exit-overlay');

    // 1. Early worker error before any redraw flush hides loading overlay and shows ExitOverlay
    await expect(exitOverlay).toBeVisible({ timeout: 10_000 });
    await expect(loadingOverlay).toBeHidden();
    await expect(exitOverlay).toHaveAttribute('data-exit-kind', 'error');
    await expect(page.locator('.editor-exit-message')).toContainText('Simulated early boot error');

    // 2. Restart triggers early non-zero exit (code 2) before redraw flush; loading hides and ExitOverlay takes over
    await page.locator('.editor-restart-btn').click();
    await expect(exitOverlay).toBeVisible({ timeout: 10_000 });
    await expect(loadingOverlay).toBeHidden();
    await expect(exitOverlay).toHaveAttribute('data-exit-kind', 'error');
    await expect(page.locator('.editor-exit-message')).toContainText('2');

    // 3. Third worker boots normally and hides loading overlay on first redraw flush
    await page.locator('.editor-restart-btn').click();
    await expect(exitOverlay).toBeHidden({ timeout: 10_000 });
    await waitForEditorConnected(page, 15_000);
    await waitForSystemConnected(page, 15_000);
    await expect(loadingOverlay).toBeHidden({ timeout: 10_000 });
    await waitForAnimationsSettled(page);

    await page.locator('#editor-canvas').click();
    await page.keyboard.type('irecovered_early', { delay: 10 });
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');
    await waitForCanvasText(page, 'recovered_early', { row: 0 });

    expect(pageErrors).toEqual([]);
  } finally {
    await daemon.stop();
  }
});
