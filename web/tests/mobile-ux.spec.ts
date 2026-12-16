import { expect, test, type CDPSession, type Page } from '@playwright/test';
import { MouseController, TouchController } from '../src/input';
import { classifyDeviceMode } from '../src/ui/deviceMode';
import { DEVICE_SETTINGS_STORAGE_KEY } from '../src/ui/settingsStore';
import {
  assertMinTouchHeight,
  installMockVisualViewport,
  startDaemon,
} from './helpers';

interface FakeEventTarget {
  listeners: Map<string, Set<(event: unknown) => void>>;
  width: number;
  height: number;
  addEventListener: (type: string, cb: (event: unknown) => void) => void;
  removeEventListener: (type: string, cb: (event: unknown) => void) => void;
  dispatch: (type: string, event: Record<string, unknown>) => void;
  getBoundingClientRect: () => { left: number; top: number; width: number; height: number };
  focus: () => void;
}

function createFakeCanvas(width = 400, height = 800): FakeEventTarget {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  return {
    listeners,
    width,
    height,
    addEventListener(type, cb) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(cb);
    },
    removeEventListener(type, cb) {
      listeners.get(type)?.delete(cb);
    },
    dispatch(type, event) {
      const ev = {
        preventDefault() {},
        stopPropagation() {},
        shiftKey: false,
        ctrlKey: false,
        altKey: false,
        metaKey: false,
        ...event,
      };
      for (const cb of listeners.get(type) ?? []) {
        cb(ev);
      }
    },
    getBoundingClientRect() {
      return { left: 0, top: 0, width, height };
    },
    focus() {},
  };
}

async function waitForCanvasText(page: Page, needle: string): Promise<void> {
  await page.waitForFunction((text) => {
    const w = window.__webnvim;
    if (!w || !w.isConnected()) return false;
    for (let r = 0; r < w.rows(); r += 1) {
      if (w.getRowText(r).includes(text)) return true;
    }
    return false;
  }, needle);
}

async function dispatchCdpTouch(
  cdp: CDPSession,
  type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel',
  touchPoints: Array<{ x: number; y: number; id?: number }>,
): Promise<void> {
  await cdp.send('Input.dispatchTouchEvent', {
    type,
    touchPoints: touchPoints.map((pt, idx) => ({
      x: Math.round(pt.x),
      y: Math.round(pt.y),
      id: pt.id ?? idx,
      radiusX: 4,
      radiusY: 4,
      force: 1,
    })),
  });
}

test('unit: MouseController ignores touch pointerType while handling mouse pointerType', () => {
  const fakeCanvas = createFakeCanvas();
  const mouseEvents: Array<{ button: string; action: string; row: number; col: number }> = [];
  let focusedCount = 0;

  const controller = new MouseController({
    canvas: fakeCanvas as unknown as HTMLCanvasElement,
    hitTest: (xPx, yPx) => ({ gridId: 1, row: Math.floor(yPx / 20), col: Math.floor(xPx / 10) }),
    hitTestGrid: (gridId, xPx, yPx) => ({
      gridId,
      row: Math.floor(yPx / 20),
      col: Math.floor(xPx / 10),
    }),
    onFocusEditor: () => {
      focusedCount += 1;
    },
    onMouseInput: (button, action, _mod, _grid, row, col) => {
      mouseEvents.push({ button, action, row, col });
    },
  });

  // Touch events must be ignored completely by MouseController
  fakeCanvas.dispatch('pointerdown', {
    pointerType: 'touch',
    pointerId: 1,
    button: 0,
    clientX: 35,
    clientY: 45,
  });
  fakeCanvas.dispatch('pointermove', {
    pointerType: 'touch',
    pointerId: 1,
    button: 0,
    clientX: 75,
    clientY: 85,
  });
  fakeCanvas.dispatch('pointerup', {
    pointerType: 'touch',
    pointerId: 1,
    button: 0,
    clientX: 75,
    clientY: 85,
  });
  fakeCanvas.dispatch('click', { pointerType: 'touch' });

  expect(mouseEvents).toEqual([]);
  expect(focusedCount).toBe(0);

  // Mouse pointerType works normally
  fakeCanvas.dispatch('pointerdown', {
    pointerType: 'mouse',
    pointerId: 2,
    button: 0,
    clientX: 35,
    clientY: 45,
  });
  fakeCanvas.dispatch('pointerup', {
    pointerType: 'mouse',
    pointerId: 2,
    button: 0,
    clientX: 35,
    clientY: 45,
  });

  expect(focusedCount).toBe(1);
  expect(mouseEvents).toEqual([
    { button: 'left', action: 'press', row: 2, col: 3 },
    { button: 'left', action: 'release', row: 2, col: 3 },
  ]);

  controller.dispose();
});

test('unit: TouchController handles tap, inertial drag scroll, 2-finger pinch, and long-press', async () => {
  const fakeCanvas = createFakeCanvas();
  const events: Array<{ button: string; action: string; grid: number; row: number; col: number }> =
    [];
  const fontUpdates: Array<{ size: number; persist: boolean }> = [];
  const longPresses: Array<{ clientX: number; clientY: number; row: number; col: number }> = [];
  let focusCount = 0;
  let currentFontSize = 14;

  const controller = new TouchController({
    canvas: fakeCanvas as unknown as HTMLCanvasElement,
    hitTest: (xPx, yPx) => ({
      gridId: xPx > 200 ? 2 : 1,
      row: Math.floor(yPx / 20),
      col: Math.floor(xPx / 10),
    }),
    hitTestGrid: (gridId, xPx, yPx) => ({
      gridId,
      row: Math.floor(yPx / 20),
      col: Math.floor(xPx / 10),
    }),
    getFontSize: () => currentFontSize,
    onFontSizeChange: (nextSize, persist) => {
      currentFontSize = nextSize;
      fontUpdates.push({ size: nextSize, persist });
    },
    onFocusEditor: () => {
      focusCount += 1;
    },
    onLongPress: (info) => {
      longPresses.push({
        clientX: info.clientX,
        clientY: info.clientY,
        row: info.hit.row,
        col: info.hit.col,
      });
    },
    onMouseInput: (button, action, _mod, grid, row, col) => {
      events.push({ button, action, grid, row, col });
    },
    longPressMs: 60,
    moveSlopPx: 10,
    wheelStepPx: 20,
  });

  // 1. Tap within slop -> focus + left press/release
  fakeCanvas.dispatch('pointerdown', { pointerType: 'touch', pointerId: 1, clientX: 50, clientY: 60 });
  fakeCanvas.dispatch('pointerup', { pointerType: 'touch', pointerId: 1, clientX: 53, clientY: 62 });
  expect(focusCount).toBe(1);
  expect(events).toEqual([
    { button: 'left', action: 'press', grid: 1, row: 3, col: 5 },
    { button: 'left', action: 'release', grid: 1, row: 3, col: 5 },
  ]);

  // 2. 1-finger upward drag -> locks to starting gridId and emits wheel down + inertia
  events.length = 0;
  fakeCanvas.dispatch('pointerdown', {
    pointerType: 'touch',
    pointerId: 2,
    clientX: 250,
    clientY: 400,
  });
  for (let i = 1; i <= 4; i += 1) {
    await new Promise((r) => setTimeout(r, 10));
    fakeCanvas.dispatch('pointermove', {
      pointerType: 'touch',
      pointerId: 2,
      clientX: 150,
      clientY: 400 - i * 35,
    });
  }
  fakeCanvas.dispatch('pointerup', {
    pointerType: 'touch',
    pointerId: 2,
    clientX: 150,
    clientY: 260,
  });
  const countAtRelease = events.length;
  expect(countAtRelease).toBeGreaterThanOrEqual(5);
  expect(events.every((e) => e.button === 'wheel' && e.grid === 2)).toBe(true);
  expect(events.filter((e) => e.action === 'down').length).toBeGreaterThanOrEqual(5);
  await new Promise((r) => setTimeout(r, 120));
  expect(events.length).toBeGreaterThan(countAtRelease);

  // 3. 2-finger pinch -> scales font size clamped and persists on release
  events.length = 0;
  fontUpdates.length = 0;
  currentFontSize = 14;
  fakeCanvas.dispatch('pointerdown', {
    pointerType: 'touch',
    pointerId: 10,
    clientX: 150,
    clientY: 300,
  });
  fakeCanvas.dispatch('pointerdown', {
    pointerType: 'touch',
    pointerId: 11,
    clientX: 250,
    clientY: 300,
  });
  fakeCanvas.dispatch('pointermove', {
    pointerType: 'touch',
    pointerId: 10,
    clientX: 100,
    clientY: 300,
  });
  fakeCanvas.dispatch('pointermove', {
    pointerType: 'touch',
    pointerId: 11,
    clientX: 300,
    clientY: 300,
  });
  fakeCanvas.dispatch('pointerup', {
    pointerType: 'touch',
    pointerId: 10,
    clientX: 100,
    clientY: 300,
  });
  fakeCanvas.dispatch('pointerup', {
    pointerType: 'touch',
    pointerId: 11,
    clientX: 300,
    clientY: 300,
  });
  expect(currentFontSize).toBe(28);
  expect(fontUpdates.some((u) => u.persist === true && u.size === 28)).toBe(true);
  expect(events).toEqual([]);

  // 4. Long-press stationary past threshold -> invokes onLongPress without emitting tap
  events.length = 0;
  longPresses.length = 0;
  fakeCanvas.dispatch('pointerdown', {
    pointerType: 'touch',
    pointerId: 20,
    clientX: 80,
    clientY: 120,
  });
  await new Promise((r) => setTimeout(r, 85));
  fakeCanvas.dispatch('pointerup', {
    pointerType: 'touch',
    pointerId: 20,
    clientX: 80,
    clientY: 120,
  });
  expect(longPresses).toEqual([{ clientX: 80, clientY: 120, row: 6, col: 8 }]);
  expect(events).toEqual([]);

  controller.dispose();
});

test('unit: TouchController handles pinch pointercancel, unthrottled final size, unchanged skip, and long_pressed overlay dismissal', async () => {
  const fakeCanvas = createFakeCanvas();
  const fontUpdates: Array<{ size: number; persist: boolean }> = [];
  const longPresses: Array<{ clientX: number; clientY: number }> = [];
  let dismissCalls = 0;
  let currentFontSize = 14;

  const controller = new TouchController({
    canvas: fakeCanvas as unknown as HTMLCanvasElement,
    hitTest: (xPx, yPx) => ({ gridId: 1, row: Math.floor(yPx / 20), col: Math.floor(xPx / 10) }),
    hitTestGrid: (gridId, xPx, yPx) => ({
      gridId,
      row: Math.floor(yPx / 20),
      col: Math.floor(xPx / 10),
    }),
    getFontSize: () => currentFontSize,
    onFontSizeChange: (nextSize, persist) => {
      currentFontSize = nextSize;
      fontUpdates.push({ size: nextSize, persist });
    },
    onLongPress: (info) => {
      longPresses.push({ clientX: info.clientX, clientY: info.clientY });
    },
    onTapDismissOverlays: () => {
      dismissCalls += 1;
      return true;
    },
    onMouseInput: () => {},
    longPressMs: 40,
  });

  // 1. pointercancel during 'pinch' persists final changed size once even when 1 finger remains
  fakeCanvas.dispatch('pointerdown', { pointerType: 'touch', pointerId: 1, clientX: 150, clientY: 300 });
  fakeCanvas.dispatch('pointerdown', { pointerType: 'touch', pointerId: 2, clientX: 250, clientY: 300 });
  fakeCanvas.dispatch('pointermove', { pointerType: 'touch', pointerId: 2, clientX: 300, clientY: 300 }); // 14 * 1.5 = 21
  fakeCanvas.dispatch('pointercancel', { pointerType: 'touch', pointerId: 1, clientX: 150, clientY: 300 });
  expect(fontUpdates.filter((u) => u.persist)).toEqual([{ size: 21, persist: true }]);
  expect(currentFontSize).toBe(21);

  // Lifting or cancelling remaining pointer must NOT persist again
  fakeCanvas.dispatch('pointerup', { pointerType: 'touch', pointerId: 2, clientX: 300, clientY: 300 });
  expect(fontUpdates.filter((u) => u.persist)).toEqual([{ size: 21, persist: true }]);

  // 2. 1pt pinch change inside PINCH_THROTTLE_MS (45ms) still persists exact final size on pointerup
  fontUpdates.length = 0;
  currentFontSize = 14;
  fakeCanvas.dispatch('pointerdown', { pointerType: 'touch', pointerId: 3, clientX: 150, clientY: 300 });
  fakeCanvas.dispatch('pointerdown', { pointerType: 'touch', pointerId: 4, clientX: 250, clientY: 300 });
  // Distance 100 -> 108 => 14 * 1.08 = 15.12 -> 15 (delta=1 inside throttle window)
  fakeCanvas.dispatch('pointermove', { pointerType: 'touch', pointerId: 4, clientX: 258, clientY: 300 });
  fakeCanvas.dispatch('pointerup', { pointerType: 'touch', pointerId: 3, clientX: 150, clientY: 300 });
  fakeCanvas.dispatch('pointerup', { pointerType: 'touch', pointerId: 4, clientX: 258, clientY: 300 });
  expect(currentFontSize).toBe(15);
  expect(fontUpdates.filter((u) => u.persist)).toEqual([{ size: 15, persist: true }]);

  // 3. Unchanged pinch size skips redundant persistence (both stationary and round-trip back to start)
  fontUpdates.length = 0;
  currentFontSize = 15;
  fakeCanvas.dispatch('pointerdown', { pointerType: 'touch', pointerId: 5, clientX: 150, clientY: 300 });
  fakeCanvas.dispatch('pointerdown', { pointerType: 'touch', pointerId: 6, clientX: 250, clientY: 300 });
  fakeCanvas.dispatch('pointerup', { pointerType: 'touch', pointerId: 5, clientX: 150, clientY: 300 });
  fakeCanvas.dispatch('pointerup', { pointerType: 'touch', pointerId: 6, clientX: 250, clientY: 300 });
  expect(fontUpdates.filter((u) => u.persist)).toEqual([]);

  fontUpdates.length = 0;
  fakeCanvas.dispatch('pointerdown', { pointerType: 'touch', pointerId: 7, clientX: 150, clientY: 300 });
  fakeCanvas.dispatch('pointerdown', { pointerType: 'touch', pointerId: 8, clientX: 250, clientY: 300 });
  fakeCanvas.dispatch('pointermove', { pointerType: 'touch', pointerId: 8, clientX: 310, clientY: 300 }); // 15 * 1.6 = 24
  fakeCanvas.dispatch('pointermove', { pointerType: 'touch', pointerId: 8, clientX: 250, clientY: 300 }); // back to 15
  fakeCanvas.dispatch('pointerup', { pointerType: 'touch', pointerId: 7, clientX: 150, clientY: 300 });
  fakeCanvas.dispatch('pointerup', { pointerType: 'touch', pointerId: 8, clientX: 250, clientY: 300 });
  expect(fontUpdates.filter((u) => u.persist)).toEqual([]);
  expect(currentFontSize).toBe(15);

  // 4. Second pointer down during 'long_pressed' dismisses open overlays before entering 'pinch'
  dismissCalls = 0;
  longPresses.length = 0;
  fakeCanvas.dispatch('pointerdown', { pointerType: 'touch', pointerId: 9, clientX: 100, clientY: 200 });
  await new Promise((r) => setTimeout(r, 60));
  expect(longPresses.length).toBe(1);
  fakeCanvas.dispatch('pointerdown', { pointerType: 'touch', pointerId: 10, clientX: 200, clientY: 200 });
  expect(dismissCalls).toBe(1);
  fakeCanvas.dispatch('pointerup', { pointerType: 'touch', pointerId: 9, clientX: 100, clientY: 200 });
  fakeCanvas.dispatch('pointerup', { pointerType: 'touch', pointerId: 10, clientX: 200, clientY: 200 });

  controller.dispose();
});

test('unit: classifyDeviceMode distinguishes iPhone, Pixel Fold 11 folded/unfolded, iPad Air, and Desktop', () => {
  expect(
    classifyDeviceMode({
      width: 390,
      height: 844,
      coarsePointer: true,
      anyCoarsePointer: true,
      horizontalSegments: 1,
      verticalSegments: 1,
    }),
  ).toBe('phone');

  expect(
    classifyDeviceMode({
      width: 373,
      height: 836,
      coarsePointer: true,
      anyCoarsePointer: true,
      horizontalSegments: 1,
      verticalSegments: 1,
    }),
  ).toBe('phone');

  expect(
    classifyDeviceMode({
      width: 841,
      height: 701,
      coarsePointer: true,
      anyCoarsePointer: true,
      horizontalSegments: 2,
      verticalSegments: 1,
    }),
  ).toBe('tablet');

  expect(
    classifyDeviceMode({
      width: 820,
      height: 1180,
      coarsePointer: true,
      anyCoarsePointer: true,
      horizontalSegments: 1,
      verticalSegments: 1,
    }),
  ).toBe('tablet');

  expect(
    classifyDeviceMode({
      width: 1180,
      height: 820,
      coarsePointer: true,
      anyCoarsePointer: true,
      horizontalSegments: 1,
      verticalSegments: 1,
    }),
  ).toBe('tablet');

  expect(
    classifyDeviceMode({
      width: 1280,
      height: 800,
      coarsePointer: false,
      anyCoarsePointer: false,
      horizontalSegments: 1,
      verticalSegments: 1,
    }),
  ).toBe('desktop');
});

test('E2E: canvas touch tap-to-cursor, 1-finger drag with inertia, and 2-finger pinch-to-zoom reflow', async ({
  browser,
}) => {
  const lines = Array.from({ length: 80 }, (_, idx) => `line ${String(idx + 1).padStart(2, '0')} content`).join('\n');
  const daemon = await startDaemon({ initialContent: `${lines}\n` });
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
  });
  const page = await context.newPage();

  try {
    await page.goto(`${daemon.url}/s/default`);
    await page.waitForFunction(() => window.__webnvim?.isConnected() === true);
    await waitForCanvasText(page, 'line 01 content');

    const metrics = await page.evaluate(() => ({
      cellW: window.__webnvim!.cellWidth(),
      cellH: window.__webnvim!.cellHeight(),
      dpr: window.devicePixelRatio || 1,
      fontSize: window.__webnvim!.fontSize(),
      cols: window.__webnvim!.cols(),
      rows: window.__webnvim!.rows(),
    }));

    // 1. Tap on row 3, col 5 -> places cursor and focuses #editor-input
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    const tapX = (5.5 * metrics.cellW) / metrics.dpr;
    const tapY = (3.5 * metrics.cellH) / metrics.dpr;
    await page.touchscreen.tap(tapX, tapY);

    await page.waitForFunction(
      () => window.__webnvim?.cursorRow() === 3 && (window.__webnvim?.cursorCol() ?? 0) >= 4,
    );
    await expect(page.locator('#editor-input')).toBeFocused();
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    );

    // 2. 1-finger upward flick drag via CDP -> scrolls with inertia
    const cdp = await context.newCDPSession(page);
    await Promise.all([
      dispatchCdpTouch(cdp, 'touchStart', [{ x: 180, y: 520, id: 1 }]),
      dispatchCdpTouch(cdp, 'touchMove', [{ x: 180, y: 495, id: 1 }]),
    ]);
    for (let step = 1; step <= 5; step += 1) {
      await page.waitForTimeout(10);
      await dispatchCdpTouch(cdp, 'touchMove', [{ x: 180, y: 495 - step * 52, id: 1 }]);
    }
    await dispatchCdpTouch(cdp, 'touchEnd', [{ x: 180, y: 235, id: 1 }]);

    await page.waitForFunction(() => {
      const winLayer = window.__webnvim?.getLayers().find((l) => l.kind === 1);
      return Boolean(winLayer && winLayer.viewportTopline > 0);
    });
    const toplineAtRelease = await page.evaluate(
      () => window.__webnvim!.getLayers().find((l) => l.kind === 1)!.viewportTopline,
    );
    await page.waitForTimeout(240);
    const toplineAfterInertia = await page.evaluate(
      () => window.__webnvim!.getLayers().find((l) => l.kind === 1)!.viewportTopline,
    );
    expect(toplineAfterInertia).toBeGreaterThanOrEqual(toplineAtRelease);
    expect(toplineAfterInertia).toBeGreaterThan(2);

    // 3. 2-finger pinch-out -> scales DeviceSettings.fontSize and calls nvim_ui_try_resize
    await dispatchCdpTouch(cdp, 'touchStart', [
      { x: 150, y: 400, id: 1 },
      { x: 230, y: 400, id: 2 },
    ]);
    await dispatchCdpTouch(cdp, 'touchMove', [
      { x: 110, y: 400, id: 1 },
      { x: 270, y: 400, id: 2 },
    ]);
    await dispatchCdpTouch(cdp, 'touchEnd', [
      { x: 110, y: 400, id: 1 },
      { x: 270, y: 400, id: 2 },
    ]);

    await page.waitForFunction(
      (prevFont) => (window.__webnvim?.fontSize() ?? prevFont) > prevFont,
      metrics.fontSize,
    );
    await page.waitForFunction(
      (prevCols) => (window.__webnvim?.cols() ?? prevCols) < prevCols,
      metrics.cols,
    );

    const persistedFont = await page.evaluate((key) => {
      const raw = window.localStorage.getItem(key);
      return raw ? (JSON.parse(raw) as { fontSize?: number }).fontSize : null;
    }, DEVICE_SETTINGS_STORAGE_KEY);
    expect(persistedFont).toBeGreaterThan(metrics.fontSize);
  } finally {
    await context.close();
    await daemon.stop();
  }
});

test('E2E: long-press enters Visual mode and opens safe-area-clamped Touch Context Menu with Copy, Paste, Visual, and LSP actions', async ({
  browser,
}) => {
  const daemon = await startDaemon({ initialContent: 'alpha beta\nsecond line\n' });
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const page = await context.newPage();

  try {
    await page.goto(`${daemon.url}/s/default`);
    await page.waitForFunction(() => window.__webnvim?.isConnected() === true);
    await waitForCanvasText(page, 'alpha beta');

    const cdp = await context.newCDPSession(page);
    const cellMetrics = await page.evaluate(() => ({
      cellW: window.__webnvim!.cellWidth(),
      cellH: window.__webnvim!.cellHeight(),
      dpr: window.devicePixelRatio || 1,
    }));
    const pressX = (2.5 * cellMetrics.cellW) / cellMetrics.dpr;
    const pressY = (0.5 * cellMetrics.cellH) / cellMetrics.dpr;

    // Hold stationary for > 500ms -> enters Visual mode + opens touch context menu
    await dispatchCdpTouch(cdp, 'touchStart', [{ x: pressX, y: pressY, id: 1 }]);
    await page.waitForTimeout(560);
    await dispatchCdpTouch(cdp, 'touchEnd', [{ x: pressX, y: pressY, id: 1 }]);

    await page.waitForFunction(() => window.__webnvim?.mode() === 'visual');
    const menu = page.locator('#editor-touch-menu');
    await expect(menu).toBeVisible();
    await assertMinTouchHeight(menu.locator('.touch-menu-btn'));

    const menuBox = await menu.boundingBox();
    expect(menuBox).not.toBeNull();
    expect(menuBox!.x).toBeGreaterThanOrEqual(0);
    expect(menuBox!.y).toBeGreaterThanOrEqual(0);
    expect(menuBox!.x + menuBox!.width).toBeLessThanOrEqual(390);
    expect(menuBox!.y + menuBox!.height).toBeLessThanOrEqual(844);

    // Line Select -> Copy -> Paste duplicates line 1 cleanly
    await menu.locator('[data-touch-action="line-visual"]').click();
    await expect(menu).toBeHidden();

    // Reopen menu on row 0 to test Copy (already in Visual line mode, so long-press keeps Visual)
    await dispatchCdpTouch(cdp, 'touchStart', [{ x: pressX, y: pressY, id: 2 }]);
    await page.waitForTimeout(560);
    await dispatchCdpTouch(cdp, 'touchEnd', [{ x: pressX, y: pressY, id: 2 }]);
    await expect(menu).toBeVisible();

    await menu.locator('[data-touch-action="copy"]').click();
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');

    // Long-press on row 1, then Paste -> inserts 'alpha beta'
    const row1Y = (1.5 * cellMetrics.cellH) / cellMetrics.dpr;
    await dispatchCdpTouch(cdp, 'touchStart', [{ x: pressX, y: row1Y, id: 3 }]);
    await page.waitForTimeout(560);
    await dispatchCdpTouch(cdp, 'touchEnd', [{ x: pressX, y: row1Y, id: 3 }]);
    await expect(menu).toBeVisible();
    await menu.locator('[data-touch-action="visual"]').click();
    await expect(menu).toBeHidden();

    // Exit visual with Escape, reopen menu on row 1 and trigger Paste -> inserts copied text!
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');

    await dispatchCdpTouch(cdp, 'touchStart', [{ x: pressX, y: row1Y, id: 4 }]);
    await page.waitForTimeout(560);
    await dispatchCdpTouch(cdp, 'touchEnd', [{ x: pressX, y: row1Y, id: 4 }]);
    await expect(menu).toBeVisible();
    await menu.locator('[data-touch-action="paste"]').click();
    await expect(menu).toBeHidden();
    await waitForCanvasText(page, 'alpha beta');
    await page.waitForFunction(() => window.__webnvim?.getRowText(2).includes('alpha beta') === true);

    // Reopen menu and trigger LSP Hover cleanly
    await dispatchCdpTouch(cdp, 'touchStart', [{ x: pressX, y: row1Y, id: 5 }]);
    await page.waitForTimeout(560);
    await dispatchCdpTouch(cdp, 'touchEnd', [{ x: pressX, y: row1Y, id: 5 }]);
    await expect(menu).toBeVisible();
    await menu.locator('[data-touch-action="lsp-hover"]').click();
    await expect(menu).toBeHidden();
    await expect.poll(() => page.evaluate(() => window.__webnvim?.isConnected())).toBe(true);

    // Dismiss open menu by tapping outside on canvas
    await dispatchCdpTouch(cdp, 'touchStart', [{ x: pressX, y: row1Y, id: 6 }]);
    await page.waitForTimeout(560);
    await dispatchCdpTouch(cdp, 'touchEnd', [{ x: pressX, y: row1Y, id: 6 }]);
    await expect(menu).toBeVisible();
    await page.touchscreen.tap(340, 720);
    await expect(menu).toBeHidden();
  } finally {
    await context.close();
    await daemon.stop();
  }
});

test('E2E: phone bottom sheet, floating pill vs AccessoryBar trigger, font controls, split zoom, and reconnect', async ({
  browser,
}) => {
  const daemon = await startDaemon({ initialContent: 'left pane\n' });
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
  });
  const page = await context.newPage();

  try {
    await installMockVisualViewport(page, { width: 390, height: 844 });
    await page.goto(`${daemon.url}/s/default`);
    await page.waitForFunction(() => window.__webnvim?.isConnected() === true);
    await waitForCanvasText(page, 'left pane');

    const shell = page.locator('.editor-shell');
    await expect(shell).toHaveAttribute('data-device-mode', 'phone');
    await expect(page.locator('.editor-nav')).toBeHidden();

    const pill = page.locator('#editor-sheet-pill');
    await expect(pill).toBeVisible();
    await assertMinTouchHeight(pill);
    const pillBox = await pill.boundingBox();
    expect(pillBox!.y + pillBox!.height).toBeLessThanOrEqual(844);

    // Simulate soft keyboard opening -> AccessoryBar appears, pill hides, #accessory-sheet-btn opens sheet
    await page.evaluate(() => {
      (
        window as unknown as {
          __setMockVisualViewport: (next: { width?: number; height?: number }) => void;
        }
      ).__setMockVisualViewport({ width: 390, height: 500 });
    });
    const bar = page.locator('#editor-accessory-bar');
    await expect(bar).toBeVisible();
    await expect(pill).toBeHidden();
    const accSheetBtn = page.locator('#accessory-sheet-btn');
    await expect(accSheetBtn).toBeVisible();

    await accSheetBtn.click();
    const drawer = page.locator('#editor-file-drawer');
    await expect(drawer).toBeVisible();
    await page.locator('#editor-file-drawer-close').click();
    await expect(drawer).toBeHidden();
    await expect(page.locator('#editor-input')).toBeFocused();

    // Close soft keyboard -> pill returns
    await page.evaluate(() => {
      (
        window as unknown as {
          __setMockVisualViewport: (next: { width?: number; height?: number }) => void;
        }
      ).__setMockVisualViewport({ width: 390, height: 844 });
    });
    await expect(bar).toBeHidden();
    await expect(pill).toBeVisible();

    // Create a vertical split so we can verify active-split zoom & non-destructive restore
    await page.keyboard.type(':vsplit');
    await page.keyboard.press('Enter');
    await page.waitForFunction(
      () => window.__webnvim?.getLayers().filter((l) => l.kind === 1).length === 2,
    );
    const splitLayersBefore = await page.evaluate(() =>
      window.__webnvim!.getLayers().filter((l) => l.kind === 1),
    );
    const activeSplitWidthBefore = splitLayersBefore[splitLayersBefore.length - 1].width;

    // Open bottom sheet via floating pill
    await pill.click();
    await expect(drawer).toBeVisible();
    await assertMinTouchHeight(page.locator('#sheet-reconnect-btn'));
    await assertMinTouchHeight(page.locator('#sheet-split-zoom-btn'));
    await assertMinTouchHeight(page.locator('#sheet-font-dec-btn'));
    await assertMinTouchHeight(page.locator('#sheet-font-inc-btn'));
    await assertMinTouchHeight(page.locator('#sheet-session-select'));
    await assertMinTouchHeight(page.locator('#sheet-sessions-link'));
    await assertMinTouchHeight(page.locator('#sheet-settings-link'));

    await expect(page.locator('#sheet-connection-status')).toHaveText('Connected');
    await expect(page.locator('#sheet-session-select')).toHaveValue('default');

    // Font size controls update DeviceSettings and reflow grid
    const colsBeforeFont = await page.evaluate(() => window.__webnvim!.cols());
    await page.locator('#sheet-font-inc-btn').click();
    await expect(page.locator('#sheet-font-size-readout')).toHaveText('15px');
    await page.waitForFunction(() => window.__webnvim?.fontSize() === 15);
    await page.waitForFunction(
      (prevCols) => (window.__webnvim?.cols() ?? prevCols) <= prevCols,
      colsBeforeFont,
    );

    // Active-split zoom maximizes active split without closing windows, then restores exact proportions
    const zoomBtn = page.locator('#sheet-split-zoom-btn');
    await expect(zoomBtn).toHaveAttribute('aria-pressed', 'false');
    await zoomBtn.click();
    await expect(zoomBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(zoomBtn).toHaveText('Restore Splits');
    await page.waitForFunction(() => window.__webnvim?.isSplitZoomed() === true);
    const layersZoomed = await page.evaluate(() =>
      window.__webnvim!.getLayers().filter((l) => l.kind === 1),
    );
    expect(layersZoomed.length).toBeGreaterThanOrEqual(1);
    expect(Math.max(...layersZoomed.map((l) => l.width))).toBeGreaterThan(activeSplitWidthBefore);

    await zoomBtn.click();
    await expect(zoomBtn).toHaveAttribute('aria-pressed', 'false');
    await expect(zoomBtn).toHaveText('Zoom Split');
    await page.waitForFunction(() => window.__webnvim?.isSplitZoomed() === false);
    await page.waitForFunction(
      () => window.__webnvim?.getLayers().filter((l) => l.kind === 1).length === 2,
    );
    const layersRestored = await page.evaluate(() =>
      window.__webnvim!.getLayers().filter((l) => l.kind === 1),
    );
    expect(layersRestored.length).toBe(splitLayersBefore.length);
    expect(layersRestored.map((l) => l.width).sort((a, b) => a - b)).toEqual(
      splitLayersBefore.map((l) => l.width).sort((a, b) => a - b),
    );

    // Reconnect button and file drawer tabs remain responsive
    await page.locator('#sheet-reconnect-btn').click();
    await expect(page.locator('#sheet-connection-status')).toHaveText('Connected');
    await expect(drawer.locator('.file-tab-btn[data-tab="buffers"]')).toBeVisible();
  } finally {
    await context.close();
    await daemon.stop();
  }
});

test('E2E: Pixel Fold 11 live fold-to-unfold transition and iPad Air tablet chrome adaptation', async ({
  browser,
}) => {
  const daemon = await startDaemon({ initialContent: 'foldable line\n' });
  const context = await browser.newContext({
    viewport: { width: 373, height: 836 },
    hasTouch: true,
  });
  const page = await context.newPage();

  try {
    await installMockVisualViewport(page, { width: 373, height: 836 });
    await page.goto(`${daemon.url}/s/default`);
    await page.waitForFunction(() => window.__webnvim?.isConnected() === true);
    await waitForCanvasText(page, 'foldable line');

    const shell = page.locator('.editor-shell');
    await expect(shell).toHaveAttribute('data-device-mode', 'phone');
    await expect(page.locator('#editor-sheet-pill')).toBeVisible();
    await expect(page.locator('.editor-nav')).toBeHidden();

    // Open bottom sheet while folded
    await page.locator('#editor-sheet-pill').click();
    const drawer = page.locator('#editor-file-drawer');
    await expect(drawer).toBeVisible();
    const foldedDrawerBox = await drawer.boundingBox();
    expect(foldedDrawerBox!.width).toBeGreaterThanOrEqual(370);
    const foldedCols = await page.evaluate(() => window.__webnvim!.cols());

    // Live unfold to Pixel Fold 11 inner display (841x701) -> switches to tablet side drawer without dropping session
    await page.setViewportSize({ width: 841, height: 701 });
    await page.evaluate(() => {
      (
        window as unknown as {
          __setMockVisualViewport: (next: { width?: number; height?: number }) => void;
        }
      ).__setMockVisualViewport({ width: 841, height: 701 });
    });

    await expect(shell).toHaveAttribute('data-device-mode', 'tablet');
    await expect.poll(() => page.evaluate(() => window.__webnvim?.isConnected())).toBe(true);
    await page.waitForFunction(
      (prevCols) => (window.__webnvim?.cols() ?? prevCols) > prevCols,
      foldedCols,
    );
    await expect(page.locator('#editor-sheet-pill')).toBeHidden();
    await expect(page.locator('.editor-nav')).toBeVisible();
    await expect(page.locator('#editor-accessory-bar')).toBeHidden();

    // Open drawer smoothly adapted from bottom sheet to right-side drawer
    await expect(drawer).toBeVisible();
    const unfoldedDrawerBox = await drawer.boundingBox();
    expect(unfoldedDrawerBox!.width).toBeLessThanOrEqual(465);
    expect(unfoldedDrawerBox!.x).toBeGreaterThan(300);
    await page.locator('#editor-file-drawer-close').click();
    await expect(drawer).toBeHidden();

    // iPad Air portrait (820x1180) and landscape (1180x820) with hardware keyboard (no soft keyboard)
    for (const vp of [
      { width: 820, height: 1180 },
      { width: 1180, height: 820 },
    ]) {
      await page.setViewportSize(vp);
      await page.evaluate((next) => {
        (
          window as unknown as {
            __setMockVisualViewport: (v: { width?: number; height?: number }) => void;
          }
        ).__setMockVisualViewport(next);
      }, vp);

      await expect(shell).toHaveAttribute('data-device-mode', 'tablet');
      await expect(page.locator('#editor-accessory-bar')).toBeHidden();
      await expect(page.locator('#editor-sheet-pill')).toBeHidden();
      await expect(page.locator('.editor-nav')).toBeVisible();

      const overflow = await page.evaluate(() => ({
        scrollW: document.documentElement.scrollWidth,
        innerW: window.innerWidth,
        scrollH: document.documentElement.scrollHeight,
        innerH: window.innerHeight,
      }));
      expect(overflow.scrollW).toBeLessThanOrEqual(overflow.innerW);
      expect(overflow.scrollH).toBeLessThanOrEqual(overflow.innerH);
    }
  } finally {
    await context.close();
    await daemon.stop();
  }
});

test('E2E: phone bottom sheet isolates AccessoryBar/inert/Tab focus trap, clears soft keyboard, and TouchContextMenu clamps above AccessoryBar', async ({
  browser,
}) => {
  const daemon = await startDaemon({ initialContent: 'alpha line\nbeta line\n' });
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
  });
  const page = await context.newPage();

  try {
    await installMockVisualViewport(page, { width: 390, height: 844, offsetTop: 0, offsetLeft: 0 });
    await page.goto(`${daemon.url}/s/default`);
    await page.waitForFunction(() => window.__webnvim?.isConnected() === true);
    await waitForCanvasText(page, 'alpha line');

    const initialGrid = await page.evaluate(() => ({
      rows: window.__webnvim!.rows(),
      cols: window.__webnvim!.cols(),
    }));

    // 1. Soft keyboard open -> long-press near bottom of visible canvas clamps TouchContextMenu above AccessoryBar
    await page.evaluate(() => {
      (
        window as unknown as {
          __setMockVisualViewport: (next: { width?: number; height?: number; offsetTop?: number }) => void;
        }
      ).__setMockVisualViewport({ width: 390, height: 500, offsetTop: 20 });
    });

    const bar = page.locator('#editor-accessory-bar');
    await expect(bar).toBeVisible();
    const barBox = await bar.boundingBox();
    expect(barBox).not.toBeNull();

    const cdp = await context.newCDPSession(page);
    await dispatchCdpTouch(cdp, 'touchStart', [{ x: 180, y: 455, id: 1 }]);
    await page.waitForTimeout(560);
    await dispatchCdpTouch(cdp, 'touchEnd', [{ x: 180, y: 455, id: 1 }]);

    const menu = page.locator('#editor-touch-menu');
    await expect(menu).toBeVisible();
    const menuBox = await menu.boundingBox();
    expect(menuBox).not.toBeNull();
    expect(menuBox!.y).toBeGreaterThanOrEqual(20);
    expect(menuBox!.y + menuBox!.height).toBeLessThanOrEqual(barBox!.y + 0.5);

    await menu.locator('[data-touch-action="dismiss"]').click();
    await expect(menu).toBeHidden();
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');

    // Close soft keyboard before opening bottom sheet via pill
    await page.evaluate(() => {
      (
        window as unknown as {
          __setMockVisualViewport: (next: { width?: number; height?: number; offsetTop?: number }) => void;
        }
      ).__setMockVisualViewport({ width: 390, height: 844, offsetTop: 0 });
    });
    await expect(bar).toBeHidden();
    await page.waitForFunction(
      (exp) => window.__webnvim?.rows() === exp.rows && window.__webnvim?.cols() === exp.cols,
      initialGrid,
    );

    // 2. Open drawer -> verify phone header touch-action: none, background inert, and Tab/Shift+Tab focus trap
    await page.locator('#editor-sheet-pill').click();
    const drawer = page.locator('#editor-file-drawer');
    await expect(drawer).toBeVisible();

    const headerTouchAction = await page
      .locator('.editor-drawer-header')
      .evaluate((el) => getComputedStyle(el).touchAction);
    expect(headerTouchAction).toBe('none');

    const inertWhileOpen = await page.evaluate(() => ({
      canvas: (document.getElementById('editor-canvas') as HTMLElement).inert,
      input: (document.getElementById('editor-input') as HTMLElement).inert,
      nav: (document.querySelector('.editor-nav') as HTMLElement).inert,
      pill: (document.getElementById('editor-sheet-pill') as HTMLElement).inert,
    }));
    expect(inertWhileOpen).toEqual({ canvas: true, input: true, nav: true, pill: true });

    // Focus first focusable element inside drawer, Shift+Tab wraps to last, Tab wraps back to first
    await page.locator('#drawer-full-files-link').focus();
    await expect(page.locator('#drawer-full-files-link')).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    const afterShiftTab = await page.evaluate(() => {
      const drawerEl = document.getElementById('editor-file-drawer');
      const active = document.activeElement;
      return Boolean(drawerEl && active && active !== drawerEl && drawerEl.contains(active));
    });
    expect(afterShiftTab).toBe(true);
    await page.keyboard.press('Tab');
    await expect(page.locator('#drawer-full-files-link')).toBeFocused();

    // 3. Focus #file-search-input and shrink visualViewport -> AccessoryBar stays hidden, shell stays unresized, drawer clears keyboard
    await drawer.locator('.file-tab-btn[data-tab="search"]').click();
    const searchInput = drawer.locator('#file-search-input');
    await searchInput.focus();
    await page.evaluate(() => {
      (
        window as unknown as {
          __setMockVisualViewport: (next: { width?: number; height?: number; offsetTop?: number }) => void;
        }
      ).__setMockVisualViewport({ width: 390, height: 460, offsetTop: 20 });
    });

    await expect(bar).toBeHidden();
    const sheetLayout = await page.evaluate(() => {
      const shellRect = document.querySelector('.editor-shell')!.getBoundingClientRect();
      const drawerRect = document.getElementById('editor-file-drawer')!.getBoundingClientRect();
      const searchRect = document.getElementById('file-search-input')!.getBoundingClientRect();
      return {
        shellHeight: shellRect.height,
        drawerTop: drawerRect.top,
        drawerBottom: drawerRect.bottom,
        searchBottom: searchRect.bottom,
        rows: window.__webnvim!.rows(),
        cols: window.__webnvim!.cols(),
      };
    });
    expect(sheetLayout.shellHeight).toBeGreaterThanOrEqual(840);
    expect(sheetLayout.rows).toBe(initialGrid.rows);
    expect(sheetLayout.cols).toBe(initialGrid.cols);
    expect(sheetLayout.drawerTop).toBeGreaterThanOrEqual(20);
    expect(sheetLayout.drawerBottom).toBeLessThanOrEqual(480.5);
    expect(sheetLayout.searchBottom).toBeLessThanOrEqual(480.5);

    // Typing inside #file-search-input does not mutate Neovim buffer
    await page.keyboard.type('alpha');
    await expect(searchInput).toHaveValue('alpha');
    expect(await page.evaluate(() => window.__webnvim!.getRowText(0))).toContain('alpha line');

    // 4. Close drawer -> inert cleared before restoring focus to #editor-input
    await page.locator('#editor-file-drawer-close').click();
    await expect(drawer).toBeHidden();
    const inertAfterClose = await page.evaluate(() => ({
      canvas: (document.getElementById('editor-canvas') as HTMLElement).inert,
      input: (document.getElementById('editor-input') as HTMLElement).inert,
      nav: (document.querySelector('.editor-nav') as HTMLElement).inert,
      pill: (document.getElementById('editor-sheet-pill') as HTMLElement).inert,
    }));
    expect(inertAfterClose).toEqual({ canvas: false, input: false, nav: false, pill: false });
    await expect(page.locator('#editor-input')).toBeFocused();
  } finally {
    await context.close();
    await daemon.stop();
  }
});

test('E2E: TouchContextMenu copy, visual, and line-visual exit Insert, Replace, and Terminal modes without inserting literal keys', async ({
  browser,
}) => {
  const daemon = await startDaemon({ initialContent: 'alpha line\nbeta line\n' });
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const page = await context.newPage();

  try {
    await page.goto(`${daemon.url}/s/default`);
    await page.waitForFunction(() => window.__webnvim?.isConnected() === true);
    await waitForCanvasText(page, 'alpha line');

    const cdp = await context.newCDPSession(page);
    const metrics = await page.evaluate(() => ({
      cellW: window.__webnvim!.cellWidth(),
      cellH: window.__webnvim!.cellHeight(),
      dpr: window.devicePixelRatio || 1,
    }));
    const pressX = (2.5 * metrics.cellW) / metrics.dpr;
    const pressY = (0.5 * metrics.cellH) / metrics.dpr;
    const menu = page.locator('#editor-touch-menu');

    let touchId = 1;
    const openMenuAtRow0 = async (): Promise<void> => {
      const id = touchId++;
      await dispatchCdpTouch(cdp, 'touchStart', [{ x: pressX, y: pressY, id }]);
      await page.waitForTimeout(560);
      await dispatchCdpTouch(cdp, 'touchEnd', [{ x: pressX, y: pressY, id }]);
      await expect(menu).toBeVisible();
    };

    // 1. Insert mode
    for (const action of ['visual', 'line-visual', 'copy'] as const) {
      await page.keyboard.press('i');
      await page.waitForFunction(() => window.__webnvim?.mode() === 'insert');
      await openMenuAtRow0();
      await menu.locator(`[data-touch-action="${action}"]`).click();
      await expect(menu).toBeHidden();
      if (action === 'copy') {
        await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');
      } else {
        await page.waitForFunction(() => window.__webnvim?.mode() === 'visual');
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');
      }
      const row0 = await page.evaluate(() => window.__webnvim!.getRowText(0));
      expect(row0.trimEnd()).toBe('alpha line');
    }

    // 2. Replace mode
    for (const action of ['visual', 'line-visual', 'copy'] as const) {
      await page.keyboard.press('R');
      await page.waitForFunction(() => window.__webnvim?.mode() === 'replace');
      await openMenuAtRow0();
      await menu.locator(`[data-touch-action="${action}"]`).click();
      await expect(menu).toBeHidden();
      if (action === 'copy') {
        await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');
      } else {
        await page.waitForFunction(() => window.__webnvim?.mode() === 'visual');
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');
      }
      const row0 = await page.evaluate(() => window.__webnvim!.getRowText(0));
      expect(row0.trimEnd()).toBe('alpha line');
    }

    // 3. :terminal mode (cat echoes any literal input sent to the pty)
    await page.keyboard.type(':terminal cat');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');

    for (const action of ['copy', 'visual', 'line-visual'] as const) {
      await page.keyboard.press('i');
      await page.waitForFunction(() => window.__webnvim?.mode() === 'terminal');
      await openMenuAtRow0();
      await menu.locator(`[data-touch-action="${action}"]`).click();
      await expect(menu).toBeHidden();
      if (action === 'copy') {
        await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');
      } else {
        await page.waitForFunction(() => window.__webnvim?.mode() === 'visual');
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');
      }
      await page.waitForTimeout(100);
      const allRows = await page.evaluate(() => {
        const w = window.__webnvim!;
        return Array.from({ length: w.rows() }, (_, r) => w.getRowText(r)).join('\n');
      });
      expect(allRows).not.toContain('"+yy');
      expect(allRows).not.toMatch(/^\s*[vV]\s*$/m);
    }
  } finally {
    await context.close();
    await daemon.stop();
  }
});
