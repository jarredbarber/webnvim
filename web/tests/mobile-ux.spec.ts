import { expect, test, type CDPSession } from '@playwright/test';
import { MouseController, TouchController } from '../src/input';
import {
  DeviceModeController,
  classifyDeviceMode,
  computeDeviceLayoutState,
  readDeviceViewportMetrics,
} from '../src/ui/deviceMode';
import {
  DEVICE_SETTINGS_STORAGE_KEY,
  MAX_FONT_SIZE,
  MIN_FONT_SIZE,
} from '../src/ui/settingsStore';
import {
  assertMinTouchHeight,
  installMockVisualViewport,
  openEditor,
  setMockVisualViewport,
  startDaemon,
  waitForCanvasText,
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
    await openEditor(page, daemon.url, { expectedText: 'line 01 content', focusCanvas: false });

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
    await openEditor(page, daemon.url, { expectedText: 'alpha beta', focusCanvas: false });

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
    await waitForCanvasText(page, 'alpha beta', { row: 2 });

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
    await openEditor(page, daemon.url, { expectedText: 'left pane', focusCanvas: false });

    const shell = page.locator('.editor-shell');
    await expect(shell).toHaveAttribute('data-device-mode', 'phone');
    await expect(page.locator('.editor-nav')).toBeHidden();

    const pill = page.locator('#editor-sheet-pill');
    await expect(pill).toBeVisible();
    await assertMinTouchHeight(pill);
    const pillBox = await pill.boundingBox();
    expect(pillBox!.y + pillBox!.height).toBeLessThanOrEqual(844);

    // Simulate soft keyboard opening -> AccessoryBar appears, pill hides, #accessory-sheet-btn opens sheet
    await setMockVisualViewport(page, { width: 390, height: 500 });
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
    await setMockVisualViewport(page, { width: 390, height: 844 });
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

    // Clicking #sheet-settings-link closes the bottom sheet cleanly and opens the in-session Settings modal
    await page.locator('#sheet-settings-link').click();
    await expect(drawer).toBeHidden();
    const modal = page.locator('#editor-settings-modal');
    await expect(modal).toBeVisible();
    await expect(modal).toHaveAttribute('role', 'dialog');
    await expect(modal).toHaveAttribute('aria-modal', 'true');
    await expect(page).toHaveURL(`${daemon.url}/s/default`);
    await expect(page.locator('#editor-canvas')).toHaveJSProperty('inert', true);
    await expect(page.locator('#editor-input')).toHaveJSProperty('inert', true);
    await expect(page.locator('#editor-sheet-pill')).toHaveJSProperty('inert', true);
    await assertMinTouchHeight(page.locator('#editor-settings-modal-close'));
    await assertMinTouchHeight(page.locator('#save-settings-btn'));

    // Zero horizontal overflow on phone viewport while modal is open
    const modalOverflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    expect(modalOverflow.scrollWidth).toBeLessThanOrEqual(modalOverflow.innerWidth);

    // Saving a device setting inside the modal applies live to the editor session
    await expect(page.locator('#setting-default-base-dir')).toBeEnabled();
    await page.locator('#setting-font-size').fill('16');
    await page.locator('#save-settings-btn').click();
    await expect(page.locator('#settings-status')).toContainText('Settings saved.');
    await page.waitForFunction(() => window.__webnvim?.fontSize() === 16);

    // Closing the modal restores background interactivity, preserves split/WS state, and refocuses #editor-input
    await page.locator('#editor-settings-modal-close').click();
    await expect(modal).toBeHidden();
    await expect(page.locator('#editor-canvas')).toHaveJSProperty('inert', false);
    await expect(page.locator('#editor-input')).toHaveJSProperty('inert', false);
    await expect(page.locator('#editor-input')).toBeFocused();
    await expect.poll(() => page.evaluate(() => window.__webnvim?.isConnected() ?? false)).toBe(true);
    const layersAfterModal = await page.evaluate(() =>
      window.__webnvim!.getLayers().filter((l) => l.kind === 1),
    );
    expect(layersAfterModal.length).toBe(2);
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
    await openEditor(page, daemon.url, { expectedText: 'foldable line', focusCanvas: false });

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
    await setMockVisualViewport(page, { width: 841, height: 701 });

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
      await setMockVisualViewport(page, vp);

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
    await openEditor(page, daemon.url, { expectedText: 'alpha line', focusCanvas: false });

    const initialGrid = await page.evaluate(() => ({
      rows: window.__webnvim!.rows(),
      cols: window.__webnvim!.cols(),
    }));

    // 1. Soft keyboard open -> long-press near bottom of visible canvas clamps TouchContextMenu above AccessoryBar
    await setMockVisualViewport(page, { width: 390, height: 500, offsetTop: 20 });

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
    await setMockVisualViewport(page, { width: 390, height: 844, offsetTop: 0 });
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
    await setMockVisualViewport(page, { width: 390, height: 460, offsetTop: 20 });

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
    await openEditor(page, daemon.url, { expectedText: 'alpha line', focusCanvas: false });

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

test('unit: TouchController pointercancel cleans up pending tap, scroll inertia, and pinch cooldown, and clamps font size at 8..72', async () => {
  const fakeCanvas = createFakeCanvas();
  const events: Array<{ button: string; action: string }> = [];
  const fontUpdates: Array<{ size: number; persist: boolean }> = [];
  let focusCount = 0;
  let longPressCount = 0;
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
    minFontSize: MIN_FONT_SIZE,
    maxFontSize: MAX_FONT_SIZE,
    onFontSizeChange: (nextSize, persist) => {
      currentFontSize = nextSize;
      fontUpdates.push({ size: nextSize, persist });
    },
    onFocusEditor: () => {
      focusCount += 1;
    },
    onLongPress: () => {
      longPressCount += 1;
    },
    onMouseInput: (button, action) => {
      events.push({ button, action });
    },
    longPressMs: 45,
    moveSlopPx: 10,
    wheelStepPx: 20,
  });

  // 1. Single-finger pending pointercancel: no tap, no focus, cancels longPressTimer
  fakeCanvas.dispatch('pointerdown', { pointerType: 'touch', pointerId: 1, clientX: 50, clientY: 50 });
  fakeCanvas.dispatch('pointercancel', { pointerType: 'touch', pointerId: 1, clientX: 52, clientY: 52 });
  await new Promise((r) => setTimeout(r, 70));
  expect(events).toEqual([]);
  expect(focusCount).toBe(0);
  expect(longPressCount).toBe(0);

  // 2. Single-finger scroll pointercancel: emits wheel during drag, stops inertia cleanly on cancel
  fakeCanvas.dispatch('pointerdown', { pointerType: 'touch', pointerId: 2, clientX: 100, clientY: 400 });
  for (let i = 1; i <= 4; i += 1) {
    await new Promise((r) => setTimeout(r, 8));
    fakeCanvas.dispatch('pointermove', {
      pointerType: 'touch',
      pointerId: 2,
      clientX: 100,
      clientY: 400 - i * 35,
    });
  }
  const wheelBeforeCancel = events.length;
  expect(wheelBeforeCancel).toBeGreaterThanOrEqual(4);
  fakeCanvas.dispatch('pointercancel', { pointerType: 'touch', pointerId: 2, clientX: 100, clientY: 260 });
  await new Promise((r) => setTimeout(r, 120));
  expect(events.length).toBe(wheelBeforeCancel);

  // 3. Unchanged pinch pointercancel skips persist, ignores cooldown move, and resets on second pointercancel
  events.length = 0;
  fontUpdates.length = 0;
  currentFontSize = 14;
  fakeCanvas.dispatch('pointerdown', { pointerType: 'touch', pointerId: 3, clientX: 100, clientY: 200 });
  fakeCanvas.dispatch('pointerdown', { pointerType: 'touch', pointerId: 4, clientX: 200, clientY: 200 });
  fakeCanvas.dispatch('pointercancel', { pointerType: 'touch', pointerId: 3, clientX: 100, clientY: 200 });
  expect(fontUpdates).toEqual([]);

  // Remaining finger in pinch_cooldown must not emit wheel scroll or font updates
  fakeCanvas.dispatch('pointermove', { pointerType: 'touch', pointerId: 4, clientX: 200, clientY: 350 });
  expect(events).toEqual([]);
  expect(fontUpdates).toEqual([]);
  fakeCanvas.dispatch('pointercancel', { pointerType: 'touch', pointerId: 4, clientX: 200, clientY: 350 });

  // After full reset, a subsequent tap works normally
  fakeCanvas.dispatch('pointerdown', { pointerType: 'touch', pointerId: 5, clientX: 40, clientY: 60 });
  fakeCanvas.dispatch('pointerup', { pointerType: 'touch', pointerId: 5, clientX: 40, clientY: 60 });
  expect(focusCount).toBe(1);
  expect(events).toEqual([
    { button: 'left', action: 'press' },
    { button: 'left', action: 'release' },
  ]);

  // 4. Pinch font size clamps cleanly at MIN_FONT_SIZE (8) and MAX_FONT_SIZE (72)
  fontUpdates.length = 0;
  currentFontSize = 14;
  fakeCanvas.dispatch('pointerdown', { pointerType: 'touch', pointerId: 6, clientX: 100, clientY: 200 });
  fakeCanvas.dispatch('pointerdown', { pointerType: 'touch', pointerId: 7, clientX: 300, clientY: 200 });
  fakeCanvas.dispatch('pointermove', { pointerType: 'touch', pointerId: 7, clientX: 110, clientY: 200 }); // 14 * (10/200) -> 8
  fakeCanvas.dispatch('pointerup', { pointerType: 'touch', pointerId: 6, clientX: 100, clientY: 200 });
  fakeCanvas.dispatch('pointerup', { pointerType: 'touch', pointerId: 7, clientX: 110, clientY: 200 });
  expect(currentFontSize).toBe(MIN_FONT_SIZE);
  expect(fontUpdates.filter((u) => u.persist)).toEqual([{ size: MIN_FONT_SIZE, persist: true }]);

  fontUpdates.length = 0;
  currentFontSize = 60;
  fakeCanvas.dispatch('pointerdown', { pointerType: 'touch', pointerId: 8, clientX: 150, clientY: 200 });
  fakeCanvas.dispatch('pointerdown', { pointerType: 'touch', pointerId: 9, clientX: 250, clientY: 200 });
  fakeCanvas.dispatch('pointermove', { pointerType: 'touch', pointerId: 9, clientX: 450, clientY: 200 }); // 60 * 3 -> 72
  fakeCanvas.dispatch('pointerup', { pointerType: 'touch', pointerId: 8, clientX: 150, clientY: 200 });
  fakeCanvas.dispatch('pointerup', { pointerType: 'touch', pointerId: 9, clientX: 450, clientY: 200 });
  expect(currentFontSize).toBe(MAX_FONT_SIZE);
  expect(fontUpdates.filter((u) => u.persist)).toEqual([{ size: MAX_FONT_SIZE, persist: true }]);

  controller.dispose();
});

test('unit: DeviceModeController & computeDeviceLayoutState track horizontal/vertical viewport segments and fallback API', () => {
  expect(
    computeDeviceLayoutState({
      width: 841,
      height: 701,
      coarsePointer: true,
      anyCoarsePointer: true,
      horizontalSegments: 2,
      verticalSegments: 1,
    }),
  ).toEqual({
    mode: 'tablet',
    segmentCount: 2,
    hinge: 'vertical',
    width: 841,
    height: 701,
  });

  expect(
    computeDeviceLayoutState({
      width: 701,
      height: 841,
      coarsePointer: true,
      anyCoarsePointer: true,
      horizontalSegments: 1,
      verticalSegments: 2,
    }),
  ).toEqual({
    mode: 'tablet',
    segmentCount: 2,
    hinge: 'horizontal',
    width: 701,
    height: 841,
  });

  const origWin = (globalThis as { window?: unknown }).window;
  const winListeners = new Map<string, Set<() => void>>();
  const mqlListeners = new Map<string, Set<() => void>>();
  const matchState: Record<string, boolean> = {
    '(pointer: coarse)': true,
    '(any-pointer: coarse)': true,
    '(horizontal-viewport-segments: 2)': false,
    '(vertical-viewport-segments: 2)': false,
  };
  let mockWidth = 841;
  let mockHeight = 701;
  let mockSegments: Array<{ x: number; y: number; width: number; height: number }> = [
    { x: 0, y: 0, width: 841, height: 701 },
  ];

  (globalThis as { window: unknown }).window = {
    get innerWidth() {
      return mockWidth;
    },
    get innerHeight() {
      return mockHeight;
    },
    viewport: {
      get segments() {
        return mockSegments;
      },
    },
    matchMedia(query: string) {
      return {
        media: query,
        get matches() {
          return Boolean(matchState[query]);
        },
        addEventListener(type: string, cb: () => void) {
          if (type !== 'change') return;
          let set = mqlListeners.get(query);
          if (!set) {
            set = new Set();
            mqlListeners.set(query, set);
          }
          set.add(cb);
        },
        removeEventListener(type: string, cb: () => void) {
          if (type !== 'change') return;
          mqlListeners.get(query)?.delete(cb);
        },
      };
    },
    addEventListener(type: string, cb: () => void) {
      let set = winListeners.get(type);
      if (!set) {
        set = new Set();
        winListeners.set(type, set);
      }
      set.add(cb);
    },
    removeEventListener(type: string, cb: () => void) {
      winListeners.get(type)?.delete(cb);
    },
  };

  try {
    const ctrl = new DeviceModeController();
    const transitions: Array<{ mode: string; segmentCount: number; hinge: string }> = [];
    ctrl.subscribe((next) => {
      transitions.push({
        mode: next.mode,
        segmentCount: next.segmentCount,
        hinge: next.hinge,
      });
    });

    expect(ctrl.getState()).toMatchObject({ mode: 'tablet', segmentCount: 1, hinge: 'none' });

    // Live transition via (horizontal-viewport-segments: 2)
    matchState['(horizontal-viewport-segments: 2)'] = true;
    for (const cb of mqlListeners.get('(horizontal-viewport-segments: 2)') ?? []) cb();

    // Live transition via (vertical-viewport-segments: 2)
    matchState['(horizontal-viewport-segments: 2)'] = false;
    matchState['(vertical-viewport-segments: 2)'] = true;
    for (const cb of mqlListeners.get('(vertical-viewport-segments: 2)') ?? []) cb();

    // Fallback to window.viewport.segments when media queries are false
    matchState['(vertical-viewport-segments: 2)'] = false;
    mockSegments = [
      { x: 0, y: 0, width: 410, height: 701 },
      { x: 431, y: 0, width: 410, height: 701 },
    ];
    for (const cb of winListeners.get('resize') ?? []) cb();
    expect(readDeviceViewportMetrics()).toMatchObject({
      horizontalSegments: 2,
      verticalSegments: 1,
    });

    mockWidth = 701;
    mockHeight = 841;
    for (const cb of winListeners.get('resize') ?? []) cb();
    expect(readDeviceViewportMetrics()).toMatchObject({
      horizontalSegments: 1,
      verticalSegments: 2,
    });

    expect(transitions).toEqual([
      { mode: 'tablet', segmentCount: 2, hinge: 'vertical' },
      { mode: 'tablet', segmentCount: 2, hinge: 'horizontal' },
      { mode: 'tablet', segmentCount: 2, hinge: 'vertical' },
      { mode: 'tablet', segmentCount: 2, hinge: 'horizontal' },
    ]);

    ctrl.dispose();
  } finally {
    (globalThis as { window: unknown }).window = origWin;
  }
});

test('E2E: CDP touchCancel, sheet Escape/swipe dismissal, session switching, and font bounds 8px/72px', async ({
  browser,
}) => {
  const daemon = await startDaemon({ initialContent: 'alpha beta\nsecond line\nthird line\n' });
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
  });
  const page = await context.newPage();

  try {
    // Create a second live session before opening the editor
    const createResp = await page.request.post(`${daemon.url}/api/sessions`, {
      data: { title: 'Sheet Target' },
    });
    expect(createResp.ok()).toBe(true);
    const createdSession = (await createResp.json()) as { id: string };
    expect(createdSession.id).toBeTruthy();

    await openEditor(page, daemon.url, { expectedText: 'alpha beta', focusCanvas: false });
    const cdp = await context.newCDPSession(page);

    // 1. CDP touchCancel during single-finger drag and 2-finger pinch resets cleanly
    await dispatchCdpTouch(cdp, 'touchStart', [{ x: 180, y: 500, id: 1 }]);
    await dispatchCdpTouch(cdp, 'touchMove', [{ x: 180, y: 440, id: 1 }]);
    await dispatchCdpTouch(cdp, 'touchCancel', []);
    await expect(page.locator('#editor-touch-menu')).toBeHidden();

    await dispatchCdpTouch(cdp, 'touchStart', [
      { x: 140, y: 400, id: 2 },
      { x: 240, y: 400, id: 3 },
    ]);
    await dispatchCdpTouch(cdp, 'touchMove', [
      { x: 120, y: 400, id: 2 },
      { x: 260, y: 400, id: 3 },
    ]);
    await dispatchCdpTouch(cdp, 'touchCancel', []);

    // Subsequent tap still focuses #editor-input
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.touchscreen.tap(40, 40);
    await expect(page.locator('#editor-input')).toBeFocused();

    // 2. Bottom sheet Escape dismissal and swipe-down (> 64px) on handle/header
    const pill = page.locator('#editor-sheet-pill');
    const drawer = page.locator('#editor-file-drawer');
    await pill.click();
    await expect(drawer).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();
    await expect(page.locator('#editor-input')).toBeFocused();

    // Short swipe (< 64px) on .editor-drawer-handle keeps drawer open
    await pill.click();
    await expect(drawer).toBeVisible();
    const handleBox = await page.locator('.editor-drawer-handle').boundingBox();
    expect(handleBox).not.toBeNull();
    const handleX = handleBox!.x + handleBox!.width / 2;
    const handleY = handleBox!.y + handleBox!.height / 2;
    await dispatchCdpTouch(cdp, 'touchStart', [{ x: handleX, y: handleY, id: 10 }]);
    await dispatchCdpTouch(cdp, 'touchMove', [{ x: handleX, y: handleY + 30, id: 10 }]);
    await dispatchCdpTouch(cdp, 'touchEnd', [{ x: handleX, y: handleY + 30, id: 10 }]);
    await expect(drawer).toBeVisible();

    // Long swipe (> 64px) on .editor-drawer-handle dismisses drawer and refocuses editor
    await dispatchCdpTouch(cdp, 'touchStart', [{ x: handleX, y: handleY, id: 11 }]);
    await dispatchCdpTouch(cdp, 'touchMove', [{ x: handleX, y: handleY + 95, id: 11 }]);
    await dispatchCdpTouch(cdp, 'touchEnd', [{ x: handleX, y: handleY + 95, id: 11 }]);
    await expect(drawer).toBeHidden();
    await expect(page.locator('#editor-input')).toBeFocused();

    // Long swipe (> 64px) on .editor-drawer-header title area dismisses drawer
    await pill.click();
    await expect(drawer).toBeVisible();
    const titleBox = await page.locator('.editor-drawer-title').boundingBox();
    expect(titleBox).not.toBeNull();
    const titleX = titleBox!.x + titleBox!.width / 2;
    const titleY = titleBox!.y + titleBox!.height / 2;
    await dispatchCdpTouch(cdp, 'touchStart', [{ x: titleX, y: titleY, id: 12 }]);
    await dispatchCdpTouch(cdp, 'touchMove', [{ x: titleX, y: titleY + 95, id: 12 }]);
    await dispatchCdpTouch(cdp, 'touchEnd', [{ x: titleX, y: titleY + 95, id: 12 }]);
    await expect(drawer).toBeHidden();

    // 3. Font size bounds: MIN_FONT_SIZE (8px) and MAX_FONT_SIZE (72px) + disabled steppers + pinch clamp
    await page.evaluate(
      ({ key }) => {
        window.localStorage.setItem(key, JSON.stringify({ fontSize: 9 }));
      },
      { key: DEVICE_SETTINGS_STORAGE_KEY },
    );
    await page.reload();
    await page.waitForFunction(() => window.__webnvim?.isConnected() === true);
    await pill.click();
    await expect(drawer).toBeVisible();
    await expect(page.locator('#sheet-font-size-readout')).toHaveText('9px');
    await expect(page.locator('#sheet-font-dec-btn')).toBeEnabled();
    await page.locator('#sheet-font-dec-btn').click();
    await expect(page.locator('#sheet-font-size-readout')).toHaveText(`${MIN_FONT_SIZE}px`);
    await expect(page.locator('#sheet-font-dec-btn')).toBeDisabled();
    await expect(page.locator('#sheet-font-inc-btn')).toBeEnabled();
    await page.waitForFunction((minPx) => window.__webnvim?.fontSize() === minPx, MIN_FONT_SIZE);

    // Close sheet and pinch-in -> stays clamped at MIN_FONT_SIZE (8)
    await page.locator('#editor-file-drawer-close').click();
    await expect(drawer).toBeHidden();
    await dispatchCdpTouch(cdp, 'touchStart', [
      { x: 90, y: 400, id: 20 },
      { x: 290, y: 400, id: 21 },
    ]);
    await dispatchCdpTouch(cdp, 'touchMove', [
      { x: 160, y: 400, id: 20 },
      { x: 220, y: 400, id: 21 },
    ]);
    await dispatchCdpTouch(cdp, 'touchEnd', [
      { x: 160, y: 400, id: 20 },
      { x: 220, y: 400, id: 21 },
    ]);
    expect(await page.evaluate(() => window.__webnvim!.fontSize())).toBe(MIN_FONT_SIZE);

    // Seed 71px and reload -> increment hits MAX_FONT_SIZE (72px) and disables inc stepper
    await page.evaluate(
      ({ key }) => {
        window.localStorage.setItem(key, JSON.stringify({ fontSize: 71 }));
      },
      { key: DEVICE_SETTINGS_STORAGE_KEY },
    );
    await page.reload();
    await page.waitForFunction(() => window.__webnvim?.isConnected() === true);
    await pill.click();
    await expect(drawer).toBeVisible();
    await expect(page.locator('#sheet-font-size-readout')).toHaveText('71px');
    await page.locator('#sheet-font-inc-btn').click();
    await expect(page.locator('#sheet-font-size-readout')).toHaveText(`${MAX_FONT_SIZE}px`);
    await expect(page.locator('#sheet-font-inc-btn')).toBeDisabled();
    await expect(page.locator('#sheet-font-dec-btn')).toBeEnabled();
    await page.waitForFunction((maxPx) => window.__webnvim?.fontSize() === maxPx, MAX_FONT_SIZE);

    // 4. #sheet-session-select switches to another live session
    const sessionSelect = page.locator('#sheet-session-select');
    await expect(sessionSelect.locator(`option[value="${createdSession.id}"]`)).toHaveCount(1);
    await sessionSelect.selectOption(createdSession.id);
    await expect(drawer).toBeHidden();
    await page.waitForURL(new RegExp(`/s/${createdSession.id}$`));
    await page.waitForFunction(() => window.__webnvim?.isConnected() === true);
    await pill.click();
    await expect(page.locator('#sheet-session-select')).toHaveValue(createdSession.id);
  } finally {
    await context.close();
    await daemon.stop();
  }
});

test('E2E: Foldable horizontal and vertical viewport segments update attributes, constrain drawer, and include CSS segment rules', async ({
  browser,
}) => {
  const daemon = await startDaemon({ initialContent: 'foldable segments\n' });
  const context = await browser.newContext({
    viewport: { width: 841, height: 701 },
    hasTouch: true,
  });
  const page = await context.newPage();

  try {
    await page.addInitScript(() => {
      const mqlMap = new Map<string, Set<(ev: { matches: boolean; media: string }) => void>>();
      const state = {
        horizontal: false,
        vertical: false,
        segments: [{ x: 0, y: 0, width: 841, height: 701 }],
      };
      const origMatchMedia = window.matchMedia.bind(window);
      window.matchMedia = ((query: string) => {
        if (
          query === '(horizontal-viewport-segments: 2)' ||
          query === '(vertical-viewport-segments: 2)'
        ) {
          const isHoriz = query === '(horizontal-viewport-segments: 2)';
          return {
            media: query,
            get matches() {
              return isHoriz ? state.horizontal : state.vertical;
            },
            onchange: null,
            addListener: () => {},
            removeListener: () => {},
            addEventListener(type: string, cb: (ev: { matches: boolean; media: string }) => void) {
              if (type !== 'change') return;
              let set = mqlMap.get(query);
              if (!set) {
                set = new Set();
                mqlMap.set(query, set);
              }
              set.add(cb);
            },
            removeEventListener(
              type: string,
              cb: (ev: { matches: boolean; media: string }) => void,
            ) {
              if (type !== 'change') return;
              mqlMap.get(query)?.delete(cb);
            },
            dispatchEvent: () => true,
          } as unknown as MediaQueryList;
        }
        return origMatchMedia(query);
      }) as typeof window.matchMedia;

      Object.defineProperty(window, 'viewport', {
        configurable: true,
        get() {
          return {
            get segments() {
              return state.segments;
            },
          };
        },
      });

      (
        window as unknown as {
          __setMockFoldable: (next: {
            horizontal: boolean;
            vertical: boolean;
            segments: Array<{ x: number; y: number; width: number; height: number }>;
          }) => void;
        }
      ).__setMockFoldable = (next) => {
        state.horizontal = next.horizontal;
        state.vertical = next.vertical;
        state.segments = next.segments;
        for (const [q, cbs] of mqlMap.entries()) {
          const matches = q === '(horizontal-viewport-segments: 2)' ? state.horizontal : state.vertical;
          for (const cb of cbs) {
            cb({ matches, media: q });
          }
        }
      };
    });

    await openEditor(page, daemon.url, { expectedText: 'foldable segments', focusCanvas: false });

    const shell = page.locator('.editor-shell');
    await expect(shell).toHaveAttribute('data-device-mode', 'tablet');
    await expect(shell).toHaveAttribute('data-viewport-segments', '1');
    await expect(shell).toHaveAttribute('data-hinge', 'none');

    // Verify stylesheet declares both horizontal and vertical viewport segment media rules
    const cssSegmentRules = await page.evaluate(() => {
      const texts: string[] = [];
      for (const sheet of Array.from(document.styleSheets)) {
        try {
          for (const rule of Array.from(sheet.cssRules)) {
            if (rule.cssText.includes('viewport-segments')) {
              texts.push(rule.cssText);
            }
          }
        } catch {
          // Ignore cross-origin sheets if any
        }
      }
      return texts.join('\n');
    });
    expect(cssSegmentRules).toContain('horizontal-viewport-segments: 2');
    expect(cssSegmentRules).toContain('vertical-viewport-segments: 2');
    expect(cssSegmentRules).toContain('viewport-segment-width');
    expect(cssSegmentRules).toContain('viewport-segment-top');
    expect(cssSegmentRules).toContain('viewport-segment-height');

    // Open drawer and transition live to horizontal-viewport-segments: 2 (vertical hinge)
    await page.locator('#editor-files-drawer-btn').click();
    const drawer = page.locator('#editor-file-drawer');
    await expect(drawer).toBeVisible();

    await page.evaluate(() => {
      (
        window as unknown as {
          __setMockFoldable: (next: {
            horizontal: boolean;
            vertical: boolean;
            segments: Array<{ x: number; y: number; width: number; height: number }>;
          }) => void;
        }
      ).__setMockFoldable({
        horizontal: true,
        vertical: false,
        segments: [
          { x: 0, y: 0, width: 410, height: 701 },
          { x: 431, y: 0, width: 410, height: 701 },
        ],
      });
    });

    await expect(shell).toHaveAttribute('data-device-mode', 'tablet');
    await expect(shell).toHaveAttribute('data-viewport-segments', '2');
    await expect(shell).toHaveAttribute('data-hinge', 'vertical');
    const horizBox = await drawer.boundingBox();
    expect(horizBox).not.toBeNull();
    expect(horizBox!.width).toBeLessThanOrEqual(465);
    expect(horizBox!.x + horizBox!.width).toBeLessThanOrEqual(841);

    // Transition live to vertical-viewport-segments: 2 (horizontal hinge, e.g. tabletop posture)
    await page.setViewportSize({ width: 701, height: 841 });
    await page.evaluate(() => {
      (
        window as unknown as {
          __setMockFoldable: (next: {
            horizontal: boolean;
            vertical: boolean;
            segments: Array<{ x: number; y: number; width: number; height: number }>;
          }) => void;
        }
      ).__setMockFoldable({
        horizontal: false,
        vertical: true,
        segments: [
          { x: 0, y: 0, width: 701, height: 410 },
          { x: 0, y: 431, width: 701, height: 410 },
        ],
      });
    });

    await expect(shell).toHaveAttribute('data-device-mode', 'tablet');
    await expect(shell).toHaveAttribute('data-viewport-segments', '2');
    await expect(shell).toHaveAttribute('data-hinge', 'horizontal');
    const vertBox = await drawer.boundingBox();
    expect(vertBox).not.toBeNull();
    expect(vertBox!.y).toBeGreaterThanOrEqual(0);
    expect(vertBox!.y + vertBox!.height).toBeLessThanOrEqual(841);
    expect(vertBox!.x + vertBox!.width).toBeLessThanOrEqual(701);

    // Return to single segment -> hinge resets to none
    await page.evaluate(() => {
      (
        window as unknown as {
          __setMockFoldable: (next: {
            horizontal: boolean;
            vertical: boolean;
            segments: Array<{ x: number; y: number; width: number; height: number }>;
          }) => void;
        }
      ).__setMockFoldable({
        horizontal: false,
        vertical: false,
        segments: [{ x: 0, y: 0, width: 701, height: 841 }],
      });
    });
    await expect(shell).toHaveAttribute('data-viewport-segments', '1');
    await expect(shell).toHaveAttribute('data-hinge', 'none');
  } finally {
    await context.close();
    await daemon.stop();
  }
});
