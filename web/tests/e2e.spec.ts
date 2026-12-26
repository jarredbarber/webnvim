import { encode as encodeMsgpack, decode as decodeMsgpack } from '@msgpack/msgpack';
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {
  enableReadPixels,
  MockRpcTransport,
  MockWorker,
  openEditor,
  readFileDuringSave,
  runNvimLua,
  runNvimRemoteLuaFile,
  sampleCanvasCellRects,
  sampleCanvasUniqueColors,
  startDaemon,
  waitForAnimationsSettled,
  waitForCanvasText,
  waitForSystemConnected,
  createMockRpcClient,
} from './helpers';
import {
  CanvasMetricsCache,
  encodeKeyboardEvent,
  encodeMouseModifiers,
  encodeTextForNvim,
  KeyboardController,
  KeyboardLockController,
  mapPointerButton,
  MouseController,
  WheelAccumulator,
} from '../src/input';
import { parseStartupArgs } from '../src/ui/startupArgs';
import { ClipboardBridge } from '../src/net/clipboard';
import { NOTIFY_CLIPBOARD_SET, REQUEST_CLIPBOARD_GET } from '../src/net/protocol';
import { WorkerTransport } from '../src/net';
import { WebGL2Renderer } from '../src/renderer/webgl2';
import { InputLatencyTracker } from '../src/ui/App';
import {
  DEFAULT_FONT_SIZE,
  DEFAULT_LINE_HEIGHT,
  DEVICE_SETTINGS_STORAGE_KEY,
  MAX_FONT_SIZE,
  MAX_LINE_HEIGHT,
  MIN_FONT_SIZE,
  MIN_LINE_HEIGHT,
  clampFontSize,
  clampLineHeight,
  getDeviceSettings,
  loadDeviceSettings,
  resetDeviceSettings,
  sanitizeDeviceSettings,
  saveDeviceSettings,
  updateDeviceSettings,
} from '../src/ui/settingsStore';

test('startup arguments from the URL cannot run commands', () => {
  expect(parseStartupArgs('')).toEqual([]);
  expect(parseStartupArgs('?arg=a.txt&arg=b.txt')).toEqual(['--', 'a.txt', 'b.txt']);
  expect(parseStartupArgs('?arg=-R&arg=a.txt')).toEqual(['-R', '--', 'a.txt']);
  expect(parseStartupArgs('?arg=-c&arg=!ls&arg=--cmd&arg=-S&arg=-R')).toEqual(['-R', '--', '!ls']);
  expect(parseStartupArgs('?arg=%2Bq')).toEqual(['--', '+q']);
});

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
    encodeKeyboardEvent({ key: 'W', ctrlKey: true, altKey: false, shiftKey: true, metaKey: false }),
  ).toBe('<C-S-w>');
  // Caps Lock gives an uppercase key without Shift.
  expect(
    encodeKeyboardEvent({ key: 'W', ctrlKey: true, altKey: false, shiftKey: false, metaKey: false }),
  ).toBe('<C-w>');
  expect(
    encodeKeyboardEvent({ key: 'V', ctrlKey: false, altKey: false, shiftKey: false, metaKey: true }),
  ).toBeNull();
  expect(
    encodeKeyboardEvent({ key: '?', ctrlKey: true, altKey: false, shiftKey: true, metaKey: false }),
  ).toBe('<C-?>');
  expect(
    encodeKeyboardEvent({ key: ' ', ctrlKey: true, altKey: false, shiftKey: false, metaKey: false }),
  ).toBe('<C-Space>');
  expect(
    encodeKeyboardEvent({ key: '<', ctrlKey: true, altKey: false, shiftKey: false, metaKey: false }),
  ).toBe('<C-lt>');
  expect(
    encodeKeyboardEvent({ key: 'x', ctrlKey: false, altKey: true, shiftKey: false, metaKey: false }),
  ).toBe('<M-x>');
  expect(
    encodeKeyboardEvent({ key: 'X', ctrlKey: false, altKey: true, shiftKey: true, metaKey: false }),
  ).toBe('<M-X>');
  expect(
    encodeKeyboardEvent({ key: 'x', ctrlKey: true, altKey: true, shiftKey: false, metaKey: false }),
  ).toBe('<C-M-x>');
  expect(
    encodeKeyboardEvent({ key: 'W', ctrlKey: true, altKey: true, shiftKey: true, metaKey: false }),
  ).toBe('<C-M-w>');
  expect(
    encodeKeyboardEvent({ key: 'Enter', ctrlKey: false, altKey: true, shiftKey: false, metaKey: false }),
  ).toBe('<M-CR>');
  expect(
    encodeKeyboardEvent({ key: 'Tab', ctrlKey: true, altKey: true, shiftKey: true, metaKey: false }),
  ).toBe('<C-M-S-Tab>');
  expect(
    encodeKeyboardEvent({ key: 'Shift', ctrlKey: false, altKey: false, shiftKey: true, metaKey: false }),
  ).toBeNull();
  expect(
    encodeKeyboardEvent({ key: 'Meta', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false }),
  ).toBeNull();
  expect(
    encodeKeyboardEvent({ key: 'c', ctrlKey: false, altKey: false, shiftKey: false, metaKey: true }),
  ).toBeNull();
  expect(
    encodeKeyboardEvent({ key: 'Enter', ctrlKey: false, altKey: false, shiftKey: false, metaKey: true }),
  ).toBe('<D-CR>');
  expect(
    encodeKeyboardEvent({ key: 's', ctrlKey: false, altKey: false, shiftKey: false, metaKey: true }),
  ).toBe('<D-s>');
  expect(
    encodeKeyboardEvent({ key: 'A', ctrlKey: false, altKey: false, shiftKey: true, metaKey: true }),
  ).toBe('<D-A>');
  expect(
    encodeKeyboardEvent({ key: 'x', ctrlKey: true, altKey: false, shiftKey: false, metaKey: true }),
  ).toBe('<C-D-x>');
  expect(
    encodeKeyboardEvent({ key: 'v', ctrlKey: false, altKey: false, shiftKey: false, metaKey: true }),
  ).toBeNull();
  expect(
    encodeKeyboardEvent({
      key: 'a',
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      metaKey: false,
      isComposing: true,
    }),
  ).toBeNull();
  expect(
    encodeKeyboardEvent({
      key: 'Enter',
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      metaKey: false,
      isComposing: true,
    }),
  ).toBeNull();

  expect(encodeTextForNvim('')).toBe('');
  expect(encodeTextForNvim('hello')).toBe('hello');
  expect(encodeTextForNvim('a<b\r\nc\nd')).toBe('a<lt>b<CR>c<CR>d');

  const withAltGraph = (key: string, extra: Record<string, unknown> = {}) => ({
    key,
    ctrlKey: true,
    altKey: true,
    shiftKey: false,
    metaKey: false,
    getModifierState: (mod: string) => mod === 'AltGraph',
    ...extra,
  });

  // AltGr printable characters (Windows/X11 often synthesize ctrlKey + altKey alongside AltGraph)
  expect(encodeKeyboardEvent(withAltGraph('@'))).toBe('@');
  expect(encodeKeyboardEvent(withAltGraph('{'))).toBe('{');
  expect(encodeKeyboardEvent(withAltGraph('\\'))).toBe('\\');
  expect(encodeKeyboardEvent(withAltGraph('<'))).toBe('<lt>');
  expect(encodeKeyboardEvent(withAltGraph(' '))).toBe(' ');
  expect(
    encodeKeyboardEvent(withAltGraph('@', { ctrlKey: false, altKey: false })),
  ).toBe('@');
  expect(encodeKeyboardEvent(withAltGraph('AltGraph'))).toBeNull();
  expect(encodeKeyboardEvent(withAltGraph('Dead'))).toBeNull();

  // Real Ctrl+Alt (AltGraph false) and macOS Option (altKey only, AltGraph false) remain unchanged
  expect(
    encodeKeyboardEvent({
      key: 'x',
      ctrlKey: true,
      altKey: true,
      shiftKey: false,
      metaKey: false,
      getModifierState: () => false,
    }),
  ).toBe('<C-M-x>');
  expect(
    encodeKeyboardEvent({
      key: '<',
      ctrlKey: true,
      altKey: true,
      shiftKey: false,
      metaKey: false,
      getModifierState: () => false,
    }),
  ).toBe('<C-M-lt>');
  expect(
    encodeKeyboardEvent({
      key: 'Enter',
      ctrlKey: true,
      altKey: true,
      shiftKey: false,
      metaKey: false,
      getModifierState: () => false,
    }),
  ).toBe('<C-M-CR>');
  expect(
    encodeKeyboardEvent({
      key: 'x',
      ctrlKey: false,
      altKey: true,
      shiftKey: false,
      metaKey: false,
      getModifierState: () => false,
    }),
  ).toBe('<M-x>');
  expect(
    encodeKeyboardEvent({
      key: 'X',
      ctrlKey: false,
      altKey: true,
      shiftKey: true,
      metaKey: false,
      getModifierState: () => false,
    }),
  ).toBe('<M-X>');
  expect(
    encodeKeyboardEvent({
      key: 'Enter',
      ctrlKey: false,
      altKey: true,
      shiftKey: false,
      metaKey: false,
      getModifierState: () => false,
    }),
  ).toBe('<M-CR>');
});

test('InputLatencyTracker drains coalesced input timestamps on flush and measures end-to-end input-to-render after render completes', () => {
  const tracker = new InputLatencyTracker({ maxPending: 4, maxSamples: 4 });

  // Paced input -> redraw flush -> rebuild -> render complete
  tracker.recordInput(100);
  tracker.recordRedrawFlush(110, 112);
  tracker.recordRebuild(1.5);
  tracker.recordRender(3, 125);
  expect(tracker.pendingCount()).toBe(0);
  expect(tracker.stats()).toMatchObject({
    sampleCount: 1,
    renderSampleCount: 1,
    lastInputToRedrawMs: 12,
    lastInputToRenderMs: 25,
    lastWasmMs: 2,
    lastRebuildMs: 1.5,
    lastRenderMs: 3,
  });

  // Two redraw flushes coalesced before one render: earliest input (200) wins
  tracker.recordInput(200);
  tracker.recordRedrawFlush(213, 215);
  tracker.recordInput(220);
  tracker.recordRedrawFlush(224, 226);
  tracker.recordRebuild(2.5);
  tracker.recordRender(4, 240);
  expect(tracker.pendingCount()).toBe(0);
  expect(tracker.stats()).toMatchObject({
    sampleCount: 3,
    renderSampleCount: 2,
    lastInputToRedrawMs: 6,
    lastInputToRenderMs: 40,
    lastWasmMs: 2,
    lastRebuildMs: 2.5,
    lastRenderMs: 4,
  });

  // Burst of 5 inputs coalesced into a single redraw flush: oldest is 302 (maxPending=4 drops 300)
  tracker.recordInput(300);
  tracker.recordInput(302);
  tracker.recordInput(304);
  tracker.recordInput(306);
  tracker.recordInput(308);
  expect(tracker.pendingCount()).toBe(4);
  tracker.recordRedrawFlush(318, 320);
  tracker.recordRebuild(1);
  tracker.recordRender(2, 330);
  expect(tracker.pendingCount()).toBe(0);
  expect(tracker.stats().sampleCount).toBe(4);
  expect(tracker.stats().renderSampleCount).toBe(3);
  expect(tracker.stats().lastInputToRedrawMs).toBe(18);
  expect(tracker.stats().lastInputToRenderMs).toBe(28);

  // Later single input after a 5s idle gap must NOT inherit orphaned timestamps from the burst
  tracker.recordInput(5320);
  tracker.recordRedrawFlush(5329, 5331);
  tracker.recordRebuild(0.5);
  tracker.recordRender(1.5, 5336);
  expect(tracker.pendingCount()).toBe(0);
  expect(tracker.stats().sampleCount).toBe(4);
  expect(tracker.stats().renderSampleCount).toBe(4);
  expect(tracker.stats().lastInputToRedrawMs).toBe(11);
  expect(tracker.stats().lastInputToRenderMs).toBe(16);

  // Flush/render with no pending inputs updates stage timings without adding input-to-render sample
  tracker.recordRedrawFlush(6000, 6003);
  tracker.recordRender(4);
  expect(tracker.stats()).toMatchObject({
    sampleCount: 4,
    renderSampleCount: 4,
    lastInputToRedrawMs: 11,
    lastInputToRenderMs: 16,
    lastWasmMs: 3,
    lastRebuildMs: 0.5,
    lastRenderMs: 4,
    p50InputToRedrawMs: 11,
    p95InputToRedrawMs: 18,
    p50InputToRenderMs: 25,
    p95InputToRenderMs: 40,
    p50WasmMs: 2,
    p95WasmMs: 3,
    p50RebuildMs: 1,
    p95RebuildMs: 2.5,
    p50RenderMs: 2,
    p95RenderMs: 4,
  });

  // clearPending drops un-flushed inputs and un-rendered flush timestamps on disconnect/reconnect
  tracker.recordInput(7000);
  tracker.recordRedrawFlush(7005, 7007);
  tracker.recordInput(7010);
  expect(tracker.pendingCount()).toBe(1);
  tracker.clearPending();
  expect(tracker.pendingCount()).toBe(0);
  tracker.recordRender(1, 7050);
  expect(tracker.stats().lastInputToRenderMs).toBe(16);
});

test('KeyboardController and MouseController forward event.timeStamp to callbacks', () => {
  const createEmitter = () => {
    const listeners = new Map<string, Set<EventListener>>();
    return {
      addEventListener: (type: string, cb: EventListener) => {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(cb);
      },
      removeEventListener: (type: string, cb: EventListener) => {
        listeners.get(type)?.delete(cb);
      },
      emit: (type: string, event: Record<string, unknown>) => {
        const ev = {
          defaultPrevented: false,
          preventDefault() {
            this.defaultPrevented = true;
          },
          stopPropagation() {},
          ...event,
        };
        for (const cb of listeners.get(type) ?? []) {
          cb(ev as unknown as Event);
        }
        return ev;
      },
    };
  };

  const target = createEmitter();
  const inputEmitter = createEmitter();
  const inputElement = {
    value: '',
    addEventListener: inputEmitter.addEventListener,
    removeEventListener: inputEmitter.removeEventListener,
    focus: () => {},
  };
  const keyTimes: Array<{ keys: string; ts: number | undefined }> = [];
  const pasteTimes: Array<{ text: string; ts: number | undefined }> = [];
  const kbd = new KeyboardController({
    target: target as unknown as Window,
    inputElement: inputElement as unknown as HTMLTextAreaElement,
    onInput: (keys, ts) => keyTimes.push({ keys, ts }),
    onPaste: (text, ts) => pasteTimes.push({ text, ts }),
    keyboardLock: false,
  });

  try {
    target.emit('keydown', {
      key: 'a',
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      metaKey: false,
      timeStamp: 123.5,
    });
    inputEmitter.emit('compositionend', { data: 'é', timeStamp: 234.5 });
    inputEmitter.emit('paste', {
      target: inputElement,
      timeStamp: 345.5,
      clipboardData: { getData: () => 'hello' },
    });
    expect(keyTimes).toEqual([
      { keys: 'a', ts: 123.5 },
      { keys: 'é', ts: 234.5 },
    ]);
    expect(pasteTimes).toEqual([{ text: 'hello', ts: 345.5 }]);

    // Zero/missing timeStamp falls back to a positive timestamp
    target.emit('keydown', {
      key: 'b',
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      metaKey: false,
      timeStamp: 0,
    });
    expect(keyTimes[2].ts).toBeGreaterThan(0);
  } finally {
    kbd.dispose();
  }

  const canvasEmitter = createEmitter();
  const fakeCanvas = {
    addEventListener: canvasEmitter.addEventListener,
    removeEventListener: canvasEmitter.removeEventListener,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 300 }),
    width: 400,
    height: 300,
    focus: () => {},
  };
  const mouseTimes: Array<{ action: string; ts: number | undefined }> = [];
  const origRaf = globalThis.requestAnimationFrame;
  const origCancelRaf = globalThis.cancelAnimationFrame;
  (globalThis as Record<string, unknown>).requestAnimationFrame = undefined;
  (globalThis as Record<string, unknown>).cancelAnimationFrame = undefined;
  const mouse = new MouseController({
    canvas: fakeCanvas as unknown as HTMLCanvasElement,
    hitTest: () => ({ gridId: 1, row: 1, col: 2 }),
    hitTestGrid: (gridId, xPx) => ({ gridId, row: 1, col: Math.floor(xPx / 10) }),
    onMouseInput: (_btn, action, _mod, _grid, _row, _col, ts) => {
      mouseTimes.push({ action, ts });
    },
  });

  try {
    canvasEmitter.emit('pointerdown', {
      pointerId: 1,
      button: 0,
      clientX: 20,
      clientY: 20,
      timeStamp: 400.25,
    });
    canvasEmitter.emit('pointermove', {
      pointerId: 1,
      clientX: 50,
      clientY: 20,
      timeStamp: 410.5,
    });
    canvasEmitter.emit('pointerup', {
      pointerId: 1,
      button: 0,
      clientX: 50,
      clientY: 20,
      timeStamp: 420.75,
    });
    canvasEmitter.emit('wheel', {
      deltaX: 0,
      deltaY: 48,
      deltaMode: 0,
      clientX: 20,
      clientY: 20,
      timeStamp: 430.0,
    });
    expect(mouseTimes).toEqual([
      { action: 'press', ts: 400.25 },
      { action: 'drag', ts: 410.5 },
      { action: 'release', ts: 420.75 },
      { action: 'down', ts: 430.0 },
    ]);
  } finally {
    mouse.dispose();
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancelRaf;
  }
});

test('settingsStore persists to localStorage, sanitizes/clamps values, and falls back safely', () => {
  const store = new Map<string, string>();
  const mockStorage: Storage = {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (key: string) => store.get(key) ?? null,
    key: (index: number) => [...store.keys()][index] ?? null,
    removeItem: (key: string) => {
      store.delete(key);
    },
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
  };

  const origWin = (globalThis as { window?: unknown }).window;
  (globalThis as { window: unknown }).window = { localStorage: mockStorage };

  try {
    resetDeviceSettings();
    expect(getDeviceSettings()).toEqual({
      clipboardSync: true,
      fontSize: DEFAULT_FONT_SIZE,
      lineHeight: DEFAULT_LINE_HEIGHT,
      smoothScroll: true,
      cursorAnimation: false,
      backdropBlur: undefined,
      markdownImages: true,
      focusCheck: true,
    });

    // Persistence via saveDeviceSettings & updateDeviceSettings
    const updated = updateDeviceSettings({
      fontSize: 999,
      lineHeight: 0.5,
      smoothScroll: false,
      cursorAnimation: true,
      clipboardSync: false,
      backdropBlur: false,
      markdownImages: false,
      focusCheck: false,
    });
    expect(updated).toEqual({
      clipboardSync: false,
      fontSize: MAX_FONT_SIZE,
      lineHeight: MIN_LINE_HEIGHT,
      smoothScroll: false,
      cursorAnimation: true,
      backdropBlur: false,
      markdownImages: false,
      focusCheck: false,
    });
    expect(store.get(DEVICE_SETTINGS_STORAGE_KEY)).toBeTruthy();

    // Reloading from localStorage restores persisted values
    expect(loadDeviceSettings()).toEqual(updated);

    // backdropBlur tri-state: false -> true -> undefined (system)
    expect(updateDeviceSettings({ backdropBlur: true }).backdropBlur).toBe(true);
    expect(loadDeviceSettings().backdropBlur).toBe(true);
    expect(updateDeviceSettings({ backdropBlur: undefined }).backdropBlur).toBeUndefined();
    expect(loadDeviceSettings().backdropBlur).toBeUndefined();

    // Sanitization rejects invalid types and clamps out-of-range numbers
    expect(
      sanitizeDeviceSettings({
        clipboardSync: 'yes',
        fontSize: Number.NaN,
        lineHeight: 10,
        smoothScroll: 1,
        cursorAnimation: null,
        backdropBlur: 'no',
        markdownImages: 'false',
        focusCheck: 0,
      }),
    ).toEqual({
      clipboardSync: true,
      fontSize: DEFAULT_FONT_SIZE,
      lineHeight: MAX_LINE_HEIGHT,
      smoothScroll: true,
      cursorAnimation: false,
      backdropBlur: undefined,
      markdownImages: true,
      focusCheck: true,
    });
    expect(sanitizeDeviceSettings(null)).toEqual(sanitizeDeviceSettings([]));

    // Malformed JSON in localStorage falls back safely to defaults
    store.set(DEVICE_SETTINGS_STORAGE_KEY, '{not valid json');
    expect(loadDeviceSettings()).toEqual({
      clipboardSync: true,
      fontSize: DEFAULT_FONT_SIZE,
      lineHeight: DEFAULT_LINE_HEIGHT,
      smoothScroll: true,
      cursorAnimation: false,
      backdropBlur: undefined,
      markdownImages: true,
      focusCheck: true,
    });

    // Throwing localStorage falls back safely without throwing
    const throwingStorage: Storage = {
      get length(): number {
        throw new Error('blocked');
      },
      clear: () => {
        throw new Error('blocked');
      },
      getItem: () => {
        throw new Error('blocked');
      },
      key: () => {
        throw new Error('blocked');
      },
      removeItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    };
    (globalThis as { window: unknown }).window = { localStorage: throwingStorage };
    expect(loadDeviceSettings().fontSize).toBe(DEFAULT_FONT_SIZE);
    expect(saveDeviceSettings({ ...getDeviceSettings(), fontSize: 20 }).fontSize).toBe(20);
    expect(resetDeviceSettings().fontSize).toBe(DEFAULT_FONT_SIZE);

    expect(clampFontSize(MIN_FONT_SIZE - 5)).toBe(MIN_FONT_SIZE);
    expect(clampFontSize(MAX_FONT_SIZE + 10)).toBe(MAX_FONT_SIZE);
    expect(clampFontSize(18)).toBe(18);
    expect(clampFontSize(Number.NaN)).toBe(DEFAULT_FONT_SIZE);

    expect(clampLineHeight(MIN_LINE_HEIGHT - 0.5)).toBe(MIN_LINE_HEIGHT);
    expect(clampLineHeight(MAX_LINE_HEIGHT + 1)).toBe(MAX_LINE_HEIGHT);
    expect(clampLineHeight(1.5)).toBe(1.5);
    expect(clampLineHeight(Number.NaN)).toBe(DEFAULT_LINE_HEIGHT);
  } finally {
    (globalThis as { window: unknown }).window = { localStorage: mockStorage };
    resetDeviceSettings();
    (globalThis as { window: unknown }).window = origWin;
  }
});

test('renders Neovim via WebGL2, edits in Normal/Insert modes, saves to disk, and resizes', async ({
  page,
}) => {
  const daemon = await startDaemon();
  try {
    await enableReadPixels(page);
    await openEditor(page, daemon.url, {
      width: 1024,
      height: 700,
      expectedText: 'hello world',
      expectedRow: 0,
      focusCanvas: false,
    });

    // Verify WebGL2 rendered non-blank pixels (background + foreground glyph colors)
    const pixelStats = await sampleCanvasUniqueColors(page, { width: 400, height: 200 });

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

    const latencyBeforePaced = await page.evaluate(() => window.__webnvim!.latencyStats());
    expect(latencyBeforePaced.sampleCount).toBeGreaterThan(0);
    expect(latencyBeforePaced.renderSampleCount).toBeGreaterThan(0);
    expect(latencyBeforePaced.lastInputToRedrawMs).toBeGreaterThanOrEqual(0);
    expect(latencyBeforePaced.lastInputToRenderMs).toBeGreaterThanOrEqual(0);
    expect(latencyBeforePaced.lastWasmMs).toBeGreaterThanOrEqual(0);
    expect(latencyBeforePaced.lastRebuildMs).toBeGreaterThanOrEqual(0);
    expect(latencyBeforePaced.lastRenderMs).toBeGreaterThanOrEqual(0);
    expect(latencyBeforePaced.p50InputToRedrawMs).toBeGreaterThanOrEqual(0);
    expect(latencyBeforePaced.p95InputToRedrawMs).toBeGreaterThanOrEqual(
      latencyBeforePaced.p50InputToRedrawMs,
    );
    expect(latencyBeforePaced.p50InputToRenderMs).toBeGreaterThanOrEqual(0);
    expect(latencyBeforePaced.p95InputToRenderMs).toBeGreaterThanOrEqual(
      latencyBeforePaced.p50InputToRenderMs,
    );

    // Paced keystrokes (waiting for each redraw flush) reliably increment sampleCount
    await page.keyboard.press('o');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'insert');
    for (const [ch, expected] of [
      ['p', 'p'],
      ['a', 'pa'],
      ['c', 'pac'],
    ] as const) {
      await page.keyboard.press(ch);
      await waitForCanvasText(page, expected, { row: 2 });
      await waitForAnimationsSettled(page, { mode: 'insert' });
    }
    const latencyAfterPaced = await page.evaluate(() => window.__webnvim!.latencyStats());
    expect(latencyAfterPaced.sampleCount - latencyBeforePaced.sampleCount).toBeGreaterThanOrEqual(4);

    // Burst typing (delay: 0) coalesces in Neovim; draining pending timestamps keeps later samples clean
    await page.keyboard.type('burst_123456', { delay: 0 });
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');
    await page.waitForFunction(() => window.__webnvim?.getRowText(2).includes('pacburst_123456'));
    const latencyAfterBurst = await page.evaluate(() => window.__webnvim!.latencyStats());
    expect(latencyAfterBurst.sampleCount).toBeGreaterThan(latencyAfterPaced.sampleCount);

    // Wait past burst so any orphaned timestamp would visibly inflate the next single keystroke
    await page.waitForTimeout(300);
    const singleKeyStartMs = await page.evaluate(() => performance.now());
    await page.keyboard.press('k');
    await page.waitForFunction(() => window.__webnvim?.cursorRow() === 1);
    await waitForAnimationsSettled(page);
    const singleKeyEndMs = await page.evaluate(() => performance.now());
    const singleKeyWallMs = Math.max(0, singleKeyEndMs - singleKeyStartMs);

    const latencyAfterSingle = await page.evaluate(() => window.__webnvim!.latencyStats());
    expect(latencyAfterSingle.sampleCount).toBeGreaterThan(latencyAfterBurst.sampleCount);
    expect(latencyAfterSingle.lastInputToRedrawMs).toBeLessThanOrEqual(singleKeyWallMs + 10);

    await page.keyboard.press('j');
    await page.keyboard.type('dd:w', { delay: 10 });
    await page.keyboard.press('Enter');

    await expect
      .poll(() => readFileDuringSave(daemon.targetFile), { timeout: 5000 })
      .toBe('hello world\nfrom playwright\n');

    // Resize viewport and confirm grid reflows
    const beforeDims = await page.evaluate(() => ({
      cols: window.__webnvim!.cols(),
      rows: window.__webnvim!.rows(),
    }));

    await page.setViewportSize({ width: 700, height: 400 });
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

interface TcpProxyHandle {
  url: string;
  setAccepting: (accepting: boolean) => void;
  dropAllConnections: () => void;
  stop: () => Promise<void>;
}

async function startTcpProxy(targetUrl: string): Promise<TcpProxyHandle> {
  const parsed = new URL(targetUrl);
  const targetHost = parsed.hostname;
  const targetPort = Number(parsed.port);

  let accepting = true;
  const sockets = new Set<net.Socket>();

  const server = net.createServer((clientSocket) => {
    if (!accepting) {
      clientSocket.destroy();
      return;
    }
    const upstream = net.connect(targetPort, targetHost);
    sockets.add(clientSocket);
    sockets.add(upstream);

    const cleanup = (): void => {
      sockets.delete(clientSocket);
      sockets.delete(upstream);
      clientSocket.destroy();
      upstream.destroy();
    };

    clientSocket.on('error', cleanup);
    upstream.on('error', cleanup);
    clientSocket.on('close', cleanup);
    upstream.on('close', cleanup);

    clientSocket.pipe(upstream);
    upstream.pipe(clientSocket);
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as net.AddressInfo;

  return {
    url: `http://127.0.0.1:${addr.port}`,
    setAccepting: (next) => {
      accepting = next;
    },
    dropAllConnections: () => {
      for (const s of [...sockets]) {
        s.destroy();
      }
      sockets.clear();
    },
    stop: async () => {
      for (const s of [...sockets]) {
        s.destroy();
      }
      sockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test('WorkerTransport SharedArrayBuffer ring buffer writes, wraps around, queues overflow, notifies futex, and enforces queue cap', async () => {
  const workers: MockWorker[] = [];
  const errors: string[] = [];
  const bytesOut: Uint8Array[] = [];
  let readyCount = 0;

  const transport = new WorkerTransport({
    ringCapacity: 16,
    maxQueuedBytes: 16,
    drainPollIntervalMs: 1,
    workerUrl: '/nvim-worker.js',
    wasmBaseUrl: '/nvim-wasm/',
    createWorker: () => {
      const w = new MockWorker();
      workers.push(w);
      return w;
    },
  });
  transport.onReady(() => {
    readyCount += 1;
  });
  transport.onBytes((chunk) => bytesOut.push(chunk));
  transport.onError((msg) => errors.push(msg));

  expect(transport.send(new Uint8Array([1, 2]))).toBe(false);
  transport.connect();
  expect(workers).toHaveLength(1);
  const w = workers[0];
  const initMsg = w.posted[0] as {
    type: string;
    sab: SharedArrayBuffer;
    cap: number;
    wasmBaseUrl: string;
  };
  expect(initMsg.type).toBe('init');
  expect(initMsg.cap).toBe(16);
  expect(initMsg.wasmBaseUrl).toBe('/nvim-wasm/');

  w.emitMessage({ type: 'ready' });
  expect(readyCount).toBe(1);
  expect(transport.isOpen()).toBe(true);

  const ringState = new Int32Array(initMsg.sab, 0, 3);
  const ringData = new Uint8Array(initMsg.sab, 12, 16);

  // Before shared-info attaches sharedState, commitRingHead posts readable-hint fallback
  expect(transport.send(new Uint8Array([1]))).toBe(true);
  expect(w.posted.filter((m) => (m as { type?: string }).type === 'readable-hint')).toHaveLength(1);

  const sharedMem = new SharedArrayBuffer(4 * (1 + 256 + 256));
  const sharedView = new Int32Array(sharedMem);
  w.emitMessage({ type: 'shared-info', memory: sharedMem, statePtr: 0, stdinFd: 9 });

  // Advance tail to index 10 so next 10-byte write wraps around capacity 16
  Atomics.store(ringState, 0, 10);
  Atomics.store(ringState, 1, 10);
  const payload = new Uint8Array([10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
  expect(transport.send(payload)).toBe(true);
  expect(Atomics.load(ringState, 0)).toBe(4);
  expect(Array.from(ringData.slice(10, 16))).toEqual([10, 11, 12, 13, 14, 15]);
  expect(Array.from(ringData.slice(0, 4))).toEqual([16, 17, 18, 19]);
  expect(Atomics.load(sharedView, 0)).toBe(1);
  expect(Atomics.load(sharedView, 1 + 9)).toBe(10);
  // Once sharedState is active, Atomics.notify wakes uv__io_poll and no new readable-hint is posted
  expect(w.posted.filter((m) => (m as { type?: string }).type === 'readable-hint')).toHaveLength(1);

  // Overflow beyond free (free is 5 bytes, requesting 8 <= maxQueuedBytes=16) queues and drains in FIFO order
  expect(transport.send(new Uint8Array([20, 21, 22, 23, 24, 25, 26, 27]))).toBe(true);
  expect(Atomics.load(ringState, 0)).toBe(9);
  expect(errors).toHaveLength(0);

  // Message exceeding maxQueuedBytes rejects cleanly without writing partial bytes
  expect(transport.send(new Uint8Array(20))).toBe(false);
  expect(Atomics.load(ringState, 0)).toBe(9);
  expect(errors).toHaveLength(1);

  // Consumer drains ring and queued tail bytes stream out
  Atomics.store(ringState, 1, 9);
  Atomics.notify(ringState, 1);
  await expect
    .poll(() => Atomics.load(ringState, 0), { timeout: 1000 })
    .toBe(12);
  expect(Array.from(ringData.slice(9, 12))).toEqual([25, 26, 27]);

  w.emitMessage({ type: 'stdout', bytes: new Uint8Array([0x93, 0x02]) });
  expect(bytesOut).toHaveLength(1);

  transport.close();
  expect(Atomics.load(ringState, 2)).toBe(1);
  expect(w.terminated).toBe(true);
});

test('RpcClient resolves/rejects sendRequest responses and rejects on close', async () => {
  const transport = new MockRpcTransport();
  const rpc = createMockRpcClient({ transport });

  // Rejects immediately when transport is not open
  await expect(rpc.sendRequest('nvim_eval', ['1'])).rejects.toThrow('Worker transport is not open');

  rpc.connect();
  transport.emitReady();

  // sendRequest resolves on [1, msgid, null, res]
  const okPromise = rpc.sendRequest('nvim_eval', ['1 + 1']);
  expect(transport.sent).toHaveLength(1);
  expect(decodeMsgpack(transport.sent[0])).toEqual([0, 1, 'nvim_eval', ['1 + 1']]);
  transport.emitBytes(encodeMsgpack([1, 1, null, { answer: 2 }]));
  await expect(okPromise).resolves.toEqual({ answer: 2 });

  // sendRequest rejects on [1, msgid, err, null]
  const errPromise = rpc.sendRequest('nvim_eval', ['bad()']);
  expect(transport.sent).toHaveLength(2);
  expect(decodeMsgpack(transport.sent[1])).toEqual([0, 2, 'nvim_eval', ['bad()']]);
  transport.emitBytes(encodeMsgpack([1, 2, [0, 'eval failed'], null]));
  await expect(errPromise).rejects.toEqual([0, 'eval failed']);

  // Pending request rejects when worker exits
  const exitPending = rpc.sendRequest('nvim_eval', ['3']);
  transport.emitExit(1);
  await expect(exitPending).rejects.toThrow('nvim-wasm exited with code 1');

  // Pending in-flight request rejects when transport closes
  transport.emitReady();
  const inflight = rpc.sendRequest('nvim_get_mode', []);
  rpc.close();
  await expect(inflight).rejects.toThrow('Worker transport closed');
});

test('system WebSocket silently reconnects on drop and visibilitychange while nvim-wasm preserves local edits and undo', async ({
  page,
}) => {
  const daemon = await startDaemon();
  const proxy = await startTcpProxy(daemon.url);

  try {
    await openEditor(page, proxy.url, {
      width: 1024,
      height: 700,
      expectedText: 'hello world',
      expectedRow: 0,
    });

    // Create two unsaved edits locally in nvim-wasm without :w
    await page.keyboard.type('ounsaved_one', { delay: 10 });
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');

    await page.keyboard.type('ounsaved_two', { delay: 10 });
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');

    // 1. Simulate system WS network drop: local nvim-wasm remains live while daemon WS disconnects
    proxy.setAccepting(false);
    proxy.dropAllConnections();
    await page.waitForFunction(() => window.__webnvim?.isSystemConnected() === false);
    expect(await page.evaluate(() => window.__webnvim?.isConnected())).toBe(true);

    // Restore network and verify SystemWsClient silently reconnects
    proxy.setAccepting(true);
    await waitForSystemConnected(page, 10_000);
    await waitForCanvasText(page, ['unsaved_one', 'unsaved_two']);

    // 2. Simulate backgrounded tab drop + visibilitychange resume
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => 'hidden',
      });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    proxy.setAccepting(false);
    proxy.dropAllConnections();
    await page.waitForFunction(() => window.__webnvim?.isSystemConnected() === false);

    proxy.setAccepting(true);
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => 'visible',
      });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitForSystemConnected(page, 10_000);

    // 3. Undo second edit and confirm file on disk remained untouched until :w
    await page.keyboard.press('u');

    await page.waitForFunction(() => {
      const w = window.__webnvim;
      if (!w) return false;
      let hasOne = false;
      let hasTwo = false;
      for (let r = 0; r < w.rows(); r += 1) {
        const text = w.getRowText(r);
        if (text.includes('unsaved_one')) hasOne = true;
        if (text.includes('unsaved_two')) hasTwo = true;
      }
      return hasOne && !hasTwo;
    });

    expect(fs.readFileSync(daemon.targetFile, 'utf8')).toBe('hello world\n');

    // 4. Write via CAS over the reconnected system WebSocket
    await page.keyboard.type(':w', { delay: 10 });
    await page.keyboard.press('Enter');
    await expect
      .poll(() => readFileDuringSave(daemon.targetFile), { timeout: 5_000 })
      .toBe('hello world\nunsaved_one\n');
  } finally {
    await proxy.stop();
    await daemon.stop();
  }
});

test('renders ligatures, Nerd Font icons, box-drawing, block elements, and undercurl primitives', async ({
  page,
}) => {
  const sample = [
    'const fn = (a) => a !== 0 ? a -> b : c ==> d',
    '╭───╮ ▀▄█░▒▓▙ ╲╱╳',
    '│ \u{e0b0} │ \u{f121} \u{ea60} \u{f0219}',
    '╰───╯ error_undercurl',
  ].join('\n');
  const daemon = await startDaemon({ initialContent: `${sample}\n` });
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  try {
    await enableReadPixels(page);
    await openEditor(page, daemon.url, {
      width: 1024,
      height: 700,
      expectedText: 'const fn',
      expectedRow: 0,
    });
    await waitForCanvasText(page, '╭───╮', { row: 1 });

    // Apply undercurl + strikethrough highlight onto row 3 ("error_undercurl")
    await page.keyboard.type(
      ":set noruler noshowcmd laststatus=0 | lua vim.api.nvim_set_hl(0,'WebNvimCurl',{undercurl=true,sp='#ff5555',strikethrough=true}); vim.api.nvim_buf_add_highlight(0,-1,'WebNvimCurl',3,6,21); vim.schedule(function() vim.api.nvim_echo({{' '}},false,{}) end)",
      { delay: 5 },
    );
    await page.keyboard.press('Enter');

    await page.waitForFunction(() => {
      const w = window.__webnvim;
      return (
        w !== undefined &&
        w.primitiveCount() > 10 &&
        w.getRowText(w.rows() - 1).trim() === ''
      );
    });

    const stats = await sampleCanvasUniqueColors(page, { width: 500, height: 200 });

    expect(stats.glError).toBe(0);
    expect(stats.uniqueColors).toBeGreaterThanOrEqual(2);
    expect(stats.glyphCount).toBeGreaterThan(20);
    expect(stats.primitiveCount).toBeGreaterThan(10);

    // Move cursor onto `=>` in row 0 (col 16) in Normal mode to verify live ligature splitting
    const glyphsBeforeSplit = stats.glyphCount;
    await page.keyboard.type('gg016l', { delay: 10 });
    await page.waitForFunction(
      () => window.__webnvim?.cursorRow() === 0 && window.__webnvim?.cursorCol() === 16,
    );
    await page.waitForFunction(
      (prev) => (window.__webnvim?.glyphCount() ?? 0) === prev + 1,
      glyphsBeforeSplit,
    );

    expect(pageErrors).toEqual([]);
  } finally {
    await daemon.stop();
  }
});

test('renders procedural shader primitives PRIM_ARC, PRIM_DIAGONAL, PRIM_SHADE, PRIM_UNDERDOTTED, and PRIM_UNDERDASHED', async ({
  page,
}) => {
  const sample = [
    '╭╮╯╰',
    '╱╲╳',
    '░░░░ ▒▒▒▒ ▓▓▓▓ ████',
    '                    ',
    '                    ',
    'cursor_park',
  ].join('\n');
  const daemon = await startDaemon({ initialContent: `${sample}\n` });
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  try {
    const luaPath = path.join(daemon.workdir, 'prim_shaders.lua');
    fs.writeFileSync(
      luaPath,
      [
        'vim.opt.termguicolors = true',
        'vim.opt.cursorline = false',
        'vim.opt.ruler = false',
        'vim.opt.showcmd = false',
        'vim.opt.laststatus = 0',
        'vim.api.nvim_set_hl(0, "Normal", { bg = "#000000", fg = "#ffffff" })',
        'vim.api.nvim_set_hl(0, "DotUl", { underdotted = true, sp = "#ff2222", fg = "#ffffff" })',
        'vim.api.nvim_set_hl(0, "DashUl", { underdashed = true, sp = "#22ff22", fg = "#ffffff" })',
        'local ns = vim.api.nvim_create_namespace("prim_shaders")',
        'vim.api.nvim_buf_add_highlight(0, ns, "DotUl", 3, 0, 12)',
        'vim.api.nvim_buf_add_highlight(0, ns, "DashUl", 4, 0, 12)',
        'vim.api.nvim_win_set_cursor(0, { 6, 0 })',
      ].join('\n'),
      'utf8',
    );

    await enableReadPixels(page);
    await openEditor(page, daemon.url, {
      width: 1024,
      height: 700,
      expectedText: 'cursor_park',
    });

    await runNvimRemoteLuaFile(page, luaPath);
    await page.waitForFunction(() => {
      const w = window.__webnvim;
      return w !== undefined && w.cursorRow() === 5 && w.primitiveCount() > 15;
    });

    const shadeStats = await sampleCanvasCellRects(page, {
      shade25: { colStart: 0, rowStart: 2, cols: 4, rows: 1 },
      shade50: { colStart: 5, rowStart: 2, cols: 4, rows: 1 },
      shade75: { colStart: 10, rowStart: 2, cols: 4, rows: 1 },
      solid100: { colStart: 15, rowStart: 2, cols: 4, rows: 1 },
    });

    expect(shadeStats.glError).toBe(0);
    expect(shadeStats.rects.shade25.avgR).toBeGreaterThan(25);
    expect(shadeStats.rects.shade25.avgR).toBeLessThan(105);
    expect(shadeStats.rects.shade50.avgR).toBeGreaterThan(shadeStats.rects.shade25.avgR + 25);
    expect(shadeStats.rects.shade50.avgR).toBeLessThan(175);
    expect(shadeStats.rects.shade75.avgR).toBeGreaterThan(shadeStats.rects.shade50.avgR + 25);
    expect(shadeStats.rects.shade75.avgR).toBeLessThan(230);
    expect(shadeStats.rects.solid100.avgR).toBeGreaterThan(shadeStats.rects.shade75.avgR + 25);

    const probes = await page.evaluate(async () => {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
      const canvas = document.getElementById('editor-canvas') as HTMLCanvasElement;
      const gl = canvas.getContext('webgl2')!;
      const api = window.__webnvim!;
      const cw = api.cellWidth();
      const ch = api.cellHeight();

      const readRect = (x0: number, yTop: number, w: number, h: number) => {
        const rx = Math.max(0, Math.floor(x0));
        const ryTop = Math.max(0, Math.floor(yTop));
        const rw = Math.max(1, Math.min(canvas.width - rx, Math.floor(w)));
        const rh = Math.max(1, Math.min(canvas.height - ryTop, Math.floor(h)));
        const ryBottom = Math.max(0, canvas.height - (ryTop + rh));
        const buf = new Uint8Array(rw * rh * 4);
        gl.readPixels(rx, ryBottom, rw, rh, gl.RGBA, gl.UNSIGNED_BYTE, buf);
        return { buf, rw, rh };
      };

      const cellProbes = (row: number, col: number) => {
        const { buf, rw, rh } = readRect(col * cw, row * ch, cw, ch);
        const avgBox = (xStart: number, xEnd: number, yStart: number, yEnd: number) => {
          let sum = 0;
          let count = 0;
          const xs = Math.max(0, xStart);
          const xe = Math.min(rw, xEnd);
          const ys = Math.max(0, yStart);
          const ye = Math.min(rh, yEnd);
          for (let y = ys; y < ye; y += 1) {
            // readPixels returns bottom-to-top rows; invert y to top-down cell coordinates
            const glRow = rh - 1 - y;
            for (let x = xs; x < xe; x += 1) {
              const idx = (glRow * rw + x) * 4;
              sum += buf[idx];
              count += 1;
            }
          }
          return count > 0 ? sum / count : 0;
        };
        const mx = Math.floor(rw / 2);
        const my = Math.floor(rh / 2);
        return {
          topEdge: avgBox(mx - 1, mx + 2, 0, 2),
          bottomEdge: avgBox(mx - 1, mx + 2, rh - 2, rh),
          leftEdge: avgBox(0, 2, my - 1, my + 2),
          rightEdge: avgBox(rw - 2, rw, my - 1, my + 2),
          center: avgBox(mx - 1, mx + 2, my - 1, my + 2),
          topLeft: avgBox(0, 3, 0, 3),
          topRight: avgBox(rw - 3, rw, 0, 3),
          bottomLeft: avgBox(0, 3, rh - 3, rh),
          bottomRight: avgBox(rw - 3, rw, rh - 3, rh),
        };
      };

      const scanUnderlineRow = (row: number, cols: number, channelIdx: 0 | 1) => {
        const { buf, rw, rh } = readRect(0, row * ch, cols * cw, ch);
        const colMax: number[] = [];
        for (let x = 0; x < rw; x += 1) {
          let maxVal = 0;
          for (let y = 0; y < rh; y += 1) {
            const idx = (y * rw + x) * 4;
            if (buf[idx + channelIdx] > maxVal) {
              maxVal = buf[idx + channelIdx];
            }
          }
          colMax.push(maxVal);
        }
        let litCols = 0;
        let darkCols = 0;
        let risingEdges = 0;
        for (let x = 0; x < colMax.length; x += 1) {
          if (colMax[x] > 140) litCols += 1;
          if (colMax[x] < 30) darkCols += 1;
          if (x > 0 && colMax[x - 1] < 40 && colMax[x] > 140) risingEdges += 1;
        }
        return { widthPx: rw, litCols, darkCols, risingEdges };
      };

      return {
        glError: gl.getError(),
        arcTL: cellProbes(0, 0),
        arcTR: cellProbes(0, 1),
        arcBR: cellProbes(0, 2),
        arcBL: cellProbes(0, 3),
        diagFwd: cellProbes(1, 0),
        diagBack: cellProbes(1, 1),
        diagCross: cellProbes(1, 2),
        dotted: scanUnderlineRow(3, 8, 0),
        dashed: scanUnderlineRow(4, 8, 1),
      };
    });

    expect(probes.glError).toBe(0);

    // PRIM_ARC: ╭ ╮ ╯ ╰ arms and outer corner clearances
    expect(probes.arcTL.bottomEdge).toBeGreaterThan(80);
    expect(probes.arcTL.rightEdge).toBeGreaterThan(80);
    expect(probes.arcTL.topEdge).toBeLessThan(20);
    expect(probes.arcTL.leftEdge).toBeLessThan(20);
    expect(probes.arcTL.topLeft).toBeLessThan(20);

    expect(probes.arcTR.bottomEdge).toBeGreaterThan(80);
    expect(probes.arcTR.leftEdge).toBeGreaterThan(80);
    expect(probes.arcTR.topEdge).toBeLessThan(20);
    expect(probes.arcTR.rightEdge).toBeLessThan(20);
    expect(probes.arcTR.topRight).toBeLessThan(20);

    expect(probes.arcBR.topEdge).toBeGreaterThan(80);
    expect(probes.arcBR.leftEdge).toBeGreaterThan(80);
    expect(probes.arcBR.bottomEdge).toBeLessThan(20);
    expect(probes.arcBR.rightEdge).toBeLessThan(20);
    expect(probes.arcBR.bottomRight).toBeLessThan(20);

    expect(probes.arcBL.topEdge).toBeGreaterThan(80);
    expect(probes.arcBL.rightEdge).toBeGreaterThan(80);
    expect(probes.arcBL.bottomEdge).toBeLessThan(20);
    expect(probes.arcBL.leftEdge).toBeLessThan(20);
    expect(probes.arcBL.bottomLeft).toBeLessThan(20);

    // PRIM_DIAGONAL: ╱ ╲ ╳
    expect(probes.diagFwd.topRight).toBeGreaterThan(60);
    expect(probes.diagFwd.bottomLeft).toBeGreaterThan(60);
    expect(probes.diagFwd.center).toBeGreaterThan(60);
    expect(probes.diagFwd.topLeft).toBeLessThan(20);
    expect(probes.diagFwd.bottomRight).toBeLessThan(20);

    expect(probes.diagBack.topLeft).toBeGreaterThan(60);
    expect(probes.diagBack.bottomRight).toBeGreaterThan(60);
    expect(probes.diagBack.center).toBeGreaterThan(60);
    expect(probes.diagBack.topRight).toBeLessThan(20);
    expect(probes.diagBack.bottomLeft).toBeLessThan(20);

    expect(probes.diagCross.topLeft).toBeGreaterThan(60);
    expect(probes.diagCross.topRight).toBeGreaterThan(60);
    expect(probes.diagCross.bottomLeft).toBeGreaterThan(60);
    expect(probes.diagCross.bottomRight).toBeGreaterThan(60);
    expect(probes.diagCross.center).toBeGreaterThan(60);
    expect(probes.diagCross.topEdge).toBeLessThan(25);
    expect(probes.diagCross.bottomEdge).toBeLessThan(25);

    // PRIM_UNDERDOTTED & PRIM_UNDERDASHED: alternating lit strokes and dark gaps across 8 cells
    expect(probes.dotted.litCols).toBeGreaterThan(6);
    expect(probes.dotted.darkCols).toBeGreaterThan(6);
    expect(probes.dotted.risingEdges).toBeGreaterThanOrEqual(4);

    expect(probes.dashed.litCols).toBeGreaterThan(6);
    expect(probes.dashed.darkCols).toBeGreaterThan(6);
    expect(probes.dashed.risingEdges).toBeGreaterThanOrEqual(4);

    expect(pageErrors).toEqual([]);
  } finally {
    await daemon.stop();
  }
});

test('RpcClient dispatches incoming RPC_NOTIFICATION and RPC_REQUEST and scopes async reply to generation', async () => {
  const transport = new MockRpcTransport();
  const notifications: Array<{ method: string; params: unknown[] }> = [];
  const requests: Array<{ msgid: number; method: string; params: unknown[] }> = [];
  let deferredReply: ((error: unknown, result: unknown) => void) | null = null;

  const rpc = createMockRpcClient({
    transport,
    onNotification: (method, params) => notifications.push({ method, params }),
    onRequest: (msgid, method, params, reply) => {
      requests.push({ msgid, method, params });
      if (msgid === 99) {
        reply(null, [['from-mock'], 'v']);
      } else {
        deferredReply = reply;
      }
    },
  });

  rpc.connect();
  transport.emitReady();

  // 1. custom notification goes to onNotification
  transport.emitBytes(
    encodeMsgpack([2, NOTIFY_CLIPBOARD_SET, [{ register: '+', lines: ['hi', ''], regtype: 'V' }]]),
  );
  expect(notifications).toHaveLength(1);
  expect(notifications[0].method).toBe(NOTIFY_CLIPBOARD_SET);

  // 2. incoming RPC_REQUEST dispatches to onRequest and scoped reply writes [1, msgid, null, result]
  transport.emitBytes(encodeMsgpack([0, 99, REQUEST_CLIPBOARD_GET, [{ register: '*' }]]));
  expect(requests).toEqual([
    { msgid: 99, method: REQUEST_CLIPBOARD_GET, params: [{ register: '*' }] },
  ]);
  expect(transport.sent).toHaveLength(1);
  const decodedResp = decodeMsgpack(transport.sent[0]) as unknown[];
  expect(decodedResp).toEqual([1, 99, null, [['from-mock'], 'v']]);

  // 3. Generation race: async request in session 1 resolves after restart in session 2
  transport.emitBytes(encodeMsgpack([0, 100, REQUEST_CLIPBOARD_GET, [{ register: '+' }]]));
  expect(deferredReply).not.toBeNull();

  transport.emitExit(0);
  transport.emitReady();

  // Resolving the old session's reply must NOT send a stale response into session 2
  deferredReply!(null, [['stale-clipboard'], 'v']);
  expect(transport.sent).toHaveLength(1);

  rpc.close();
});

test('mouseEncode unit expectations and RpcClient ext_multigrid + nvim_input_mouse', async () => {
  expect(encodeMouseModifiers({ shiftKey: false, ctrlKey: false, altKey: false, metaKey: false })).toBe('');
  expect(encodeMouseModifiers({ shiftKey: true, ctrlKey: true, altKey: true, metaKey: true })).toBe('SCAD');
  expect(mapPointerButton(0)).toBe('left');
  expect(mapPointerButton(1)).toBe('middle');
  expect(mapPointerButton(2)).toBe('right');
  expect(mapPointerButton(5)).toBeNull();

  const wheel = new WheelAccumulator(40);
  expect(wheel.consume(15, 0, 0)).toEqual([]);
  expect(wheel.consume(15, 0, 0)).toEqual([]);
  expect(wheel.consume(15, 0, 0)).toEqual(['down']);
  expect(wheel.consume(-50, 0, 0)).toEqual(['up']);
  expect(wheel.consume(0, 85, 0)).toEqual(['right', 'right']);
  expect(wheel.consume(0, -45, 0)).toEqual(['left']);

  // DOM_DELTA_LINE (1): scale = stepPx / 3 = 16 for stepPx = 48
  const lineWheel = new WheelAccumulator(48);
  expect(lineWheel.consume(2, 0, 1)).toEqual([]);
  expect(lineWheel.consume(1, 0, 1)).toEqual(['down']);
  expect(lineWheel.consume(-3, 0, 1)).toEqual(['up']);
  expect(lineWheel.consume(0, 6, 1)).toEqual(['right', 'right']);
  // Direction reversal discards residual opposite-sign accumulation
  expect(lineWheel.consume(2, 0, 1)).toEqual([]);
  expect(lineWheel.consume(-3, 0, 1)).toEqual(['up']);

  // DOM_DELTA_PAGE (2): scale = stepPx * 4 = 192 for stepPx = 48
  const pageWheel = new WheelAccumulator(48);
  expect(pageWheel.consume(1, 0, 2)).toEqual(['down', 'down', 'down', 'down']);
  expect(pageWheel.consume(-1, 0, 2)).toEqual(['up', 'up', 'up', 'up']);
  expect(pageWheel.consume(0, 1, 2)).toEqual(['right', 'right', 'right', 'right']);
  // Capped at maxStepsPerAxis (12) and accumulator resets cleanly
  const capped = pageWheel.consume(5, 0, 2);
  expect(capped).toHaveLength(12);
  expect(pageWheel.consume(10, 0, 0)).toEqual([]);

  // Verify RpcClient.attachUi sends ext_multigrid: true and sendMouseInput sends nvim_input_mouse
  const transport = new MockRpcTransport();
  const rpc = createMockRpcClient({ transport });
  rpc.connect();
  transport.emitReady();
  void rpc.attachUi(80, 24).catch(() => {});
  rpc.sendInput('jj');
  rpc.sendMouseInput('left', 'press', 'C', 4, 3, 7);
  rpc.sendNotification('custom_notify', [{ ok: true }]);

  const { decode } = await import('@msgpack/msgpack');
  const attachReq = decode(transport.sent[0]) as unknown[];
  expect(attachReq[0]).toBe(0);
  expect(attachReq[2]).toBe('nvim_ui_attach');
  expect((attachReq[3] as unknown[])[2]).toEqual({
    ext_linegrid: true,
    ext_multigrid: true,
    rgb: true,
  });

  const inputNotif = decode(transport.sent[1]) as unknown[];
  expect(inputNotif).toEqual([2, 'nvim_input', ['jj']]);

  const mouseNotif = decode(transport.sent[2]) as unknown[];
  expect(mouseNotif).toEqual([2, 'nvim_input_mouse', ['left', 'press', 'C', 4, 3, 7]]);

  const customNotif = decode(transport.sent[3]) as unknown[];
  expect(customNotif).toEqual([2, 'custom_notify', [{ ok: true }]]);
  rpc.close();

  // Notifications sent while closed are ignored cleanly without throwing
  rpc.sendInput('x');
  rpc.sendMouseInput('left', 'release', '', 1, 0, 0);
  rpc.sendNotification('ignored', []);
  expect(transport.sent).toHaveLength(4);
});

test('MouseController unit: pointer capture, hitTestGrid lock, dedup, cancel, wheel modes, and dispose', () => {
  const listeners = new Map<string, Set<(ev: unknown) => void>>();
  const capturedPointers = new Set<number>();
  const captureCalls: number[] = [];
  const releaseCalls: number[] = [];
  let focusCalls = 0;

  const fakeCanvas = {
    width: 800,
    height: 600,
    addEventListener(type: string, cb: (ev: unknown) => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(cb);
    },
    removeEventListener(type: string, cb: (ev: unknown) => void) {
      listeners.get(type)?.delete(cb);
    },
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 800, height: 600 };
    },
    focus() {
      focusCalls += 1;
    },
    setPointerCapture(pointerId: number) {
      capturedPointers.add(pointerId);
      captureCalls.push(pointerId);
    },
    hasPointerCapture(pointerId: number) {
      return capturedPointers.has(pointerId);
    },
    releasePointerCapture(pointerId: number) {
      capturedPointers.delete(pointerId);
      releaseCalls.push(pointerId);
    },
  };

  const dispatch = (type: string, overrides: Record<string, unknown> = {}) => {
    let defaultPrevented = false;
    const ev = {
      pointerType: 'mouse',
      pointerId: 11,
      button: 0,
      clientX: 0,
      clientY: 0,
      deltaX: 0,
      deltaY: 0,
      deltaMode: 0,
      shiftKey: false,
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      preventDefault() {
        defaultPrevented = true;
      },
      ...overrides,
    };
    for (const cb of [...(listeners.get(type) ?? [])]) {
      cb(ev);
    }
    return { defaultPrevented };
  };

  const mouseEvents: Array<{
    button: string;
    action: string;
    mod: string;
    grid: number;
    row: number;
    col: number;
  }> = [];
  const hitTestGridCalls: number[] = [];
  let ignoreClick = false;
  let splitGrid = 2;

  const controller = new MouseController({
    canvas: fakeCanvas as unknown as HTMLCanvasElement,
    wheelStepPx: 48,
    onFocusEditor: () => {
      focusCalls += 1;
    },
    shouldIgnoreClick: () => ignoreClick,
    hitTest: (xPx, yPx) => ({
      gridId: splitGrid,
      row: Math.floor(yPx / 20),
      col: Math.floor(xPx / 10),
    }),
    hitTestGrid: (gridId, xPx, yPx) => {
      hitTestGridCalls.push(gridId);
      return {
        gridId,
        row: Math.floor(yPx / 20),
        col: Math.floor(xPx / 10),
      };
    },
    onMouseInput: (button, action, mod, grid, row, col) => {
      mouseEvents.push({ button, action, mod, grid, row, col });
    },
  });

  // Unmapped pointer button does not capture or emit
  const unmapped = dispatch('pointerdown', { pointerId: 9, button: 5, clientX: 25, clientY: 45 });
  expect(unmapped.defaultPrevented).toBe(false);
  expect(captureCalls).toEqual([]);
  expect(mouseEvents).toEqual([]);

  // pointerdown captures pointer and emits 'press' on hitTest grid (2)
  const down = dispatch('pointerdown', {
    pointerId: 11,
    button: 0,
    ctrlKey: true,
    clientX: 25,
    clientY: 45,
  });
  expect(down.defaultPrevented).toBe(true);
  expect(captureCalls).toEqual([11]);
  expect(mouseEvents).toEqual([
    { button: 'left', action: 'press', mod: 'C', grid: 2, row: 2, col: 2 },
  ]);

  // Same-cell pointermove is deduplicated; mismatched pointerId is ignored; cross-split move locks to grid 2
  splitGrid = 9;
  dispatch('pointermove', { pointerId: 11, clientX: 29, clientY: 59 });
  dispatch('pointermove', { pointerId: 99, clientX: 55, clientY: 65 });
  dispatch('pointermove', { pointerId: 11, clientX: 55, clientY: 65 });
  expect(hitTestGridCalls).toEqual([2, 2]);
  expect(mouseEvents.slice(1)).toEqual([
    { button: 'left', action: 'drag', mod: '', grid: 2, row: 3, col: 5 },
  ]);

  // pointerup releases capture, clears active drag, and emits 'release' on locked grid 2
  dispatch('pointerup', { pointerId: 11, clientX: 65, clientY: 85 });
  expect(releaseCalls).toEqual([11]);
  expect(capturedPointers.has(11)).toBe(false);
  expect(mouseEvents[2]).toEqual({
    button: 'left',
    action: 'release',
    mod: '',
    grid: 2,
    row: 4,
    col: 6,
  });

  // pointermove after pointerup does nothing
  dispatch('pointermove', { pointerId: 11, clientX: 95, clientY: 105 });
  expect(mouseEvents).toHaveLength(3);

  // pointercancel also releases capture and emits 'release'
  splitGrid = 3;
  dispatch('pointerdown', { pointerId: 22, button: 2, clientX: 15, clientY: 25 });
  dispatch('pointercancel', { pointerId: 22, clientX: 15, clientY: 25 });
  expect(captureCalls).toEqual([11, 22]);
  expect(releaseCalls).toEqual([11, 22]);
  expect(mouseEvents.slice(3)).toEqual([
    { button: 'right', action: 'press', mod: '', grid: 3, row: 1, col: 1 },
    { button: 'right', action: 'release', mod: '', grid: 3, row: 1, col: 1 },
  ]);

  // wheel uses hitTest and forwards deltaMode=1 (line) and deltaMode=2 (page)
  const w1 = dispatch('wheel', { clientX: 35, clientY: 45, deltaY: 3, deltaX: 0, deltaMode: 1 });
  const w2 = dispatch('wheel', { clientX: 35, clientY: 45, deltaY: -1, deltaX: 0, deltaMode: 2 });
  expect(w1.defaultPrevented).toBe(true);
  expect(w2.defaultPrevented).toBe(true);
  expect(mouseEvents.slice(5)).toEqual([
    { button: 'wheel', action: 'down', mod: '', grid: 3, row: 2, col: 3 },
    { button: 'wheel', action: 'up', mod: '', grid: 3, row: 2, col: 3 },
    { button: 'wheel', action: 'up', mod: '', grid: 3, row: 2, col: 3 },
    { button: 'wheel', action: 'up', mod: '', grid: 3, row: 2, col: 3 },
    { button: 'wheel', action: 'up', mod: '', grid: 3, row: 2, col: 3 },
  ]);

  // contextmenu is suppressed and click honors shouldIgnoreClick
  const ctxEv = dispatch('contextmenu');
  expect(ctxEv.defaultPrevented).toBe(true);
  const focusBeforeClick = focusCalls;
  ignoreClick = true;
  dispatch('click');
  expect(focusCalls).toBe(focusBeforeClick);
  ignoreClick = false;
  dispatch('click');
  expect(focusCalls).toBe(focusBeforeClick + 1);

  // dispose() detaches all listeners so subsequent events are ignored
  controller.dispose();
  for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'click', 'wheel', 'contextmenu']) {
    expect(listeners.get(type)?.size ?? 0).toBe(0);
  }
  const countBeforeDispose = mouseEvents.length;
  dispatch('pointerdown', { pointerId: 33, button: 0, clientX: 15, clientY: 25 });
  dispatch('wheel', { clientX: 15, clientY: 25, deltaY: 100, deltaMode: 0 });
  expect(mouseEvents).toHaveLength(countBeforeDispose);
});

test('MouseController unit: dispatches pointermove drags immediately on cell change without rAF and avoids getBoundingClientRect hot-path reads', () => {
  const listeners = new Map<string, Set<(ev: unknown) => void>>();
  let rectCalls = 0;
  let rectWidth = 800;
  let rectHeight = 600;
  let rectLeft = 0;

  const fakeCanvas = {
    width: 800,
    height: 600,
    addEventListener(type: string, cb: (ev: unknown) => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(cb);
    },
    removeEventListener(type: string, cb: (ev: unknown) => void) {
      listeners.get(type)?.delete(cb);
    },
    getBoundingClientRect() {
      rectCalls += 1;
      return { left: rectLeft, top: 0, width: rectWidth, height: rectHeight };
    },
    focus() {},
    setPointerCapture() {},
    hasPointerCapture() {
      return false;
    },
    releasePointerCapture() {},
  };

  const dispatch = (type: string, overrides: Record<string, unknown> = {}) => {
    const ev = {
      pointerType: 'mouse',
      pointerId: 7,
      button: 0,
      clientX: 0,
      clientY: 0,
      deltaX: 0,
      deltaY: 0,
      deltaMode: 0,
      shiftKey: false,
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      preventDefault() {},
      ...overrides,
    };
    for (const cb of [...(listeners.get(type) ?? [])]) {
      cb(ev);
    }
  };

  const origRaf = globalThis.requestAnimationFrame;
  const origCancelRaf = globalThis.cancelAnimationFrame;
  let rafCalls = 0;
  globalThis.requestAnimationFrame = ((_cb: FrameRequestCallback) => {
    rafCalls += 1;
    return rafCalls;
  }) as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = ((_id: number) => {}) as typeof cancelAnimationFrame;

  try {
    // Uninitialized 0x0 rect falls back safely without locking 0x0 into cache
    rectWidth = 0;
    rectHeight = 0;
    const cache = new CanvasMetricsCache(fakeCanvas as unknown as HTMLCanvasElement);
    expect(cache.toCanvasPx(25, 45)).toEqual({ xPx: 25, yPx: 45 });

    // Once laid out, refresh caches rect and pointer/wheel hot paths call getBoundingClientRect() 0 times
    rectWidth = 800;
    rectHeight = 600;
    cache.refresh();
    rectCalls = 0;

    const events: Array<{ action: string; row: number; col: number }> = [];
    const controller = new MouseController({
      canvas: fakeCanvas as unknown as HTMLCanvasElement,
      metricsCache: cache,
      hitTest: (xPx, yPx) => ({ gridId: 1, row: Math.floor(yPx / 20), col: Math.floor(xPx / 10) }),
      hitTestGrid: (gridId, xPx, yPx) => ({
        gridId,
        row: Math.floor(yPx / 20),
        col: Math.floor(xPx / 10),
      }),
      onMouseInput: (_btn, action, _mod, _grid, row, col) => {
        events.push({ action, row, col });
      },
    });

    // 1. Pointermoves dispatch immediately when (gridId, row, col) changes without scheduling rAF
    dispatch('pointerdown', { clientX: 15, clientY: 25 });
    dispatch('pointermove', { clientX: 25, clientY: 45 });
    dispatch('pointermove', { clientX: 29, clientY: 49 }); // same cell (2, 2) -> deduped
    dispatch('pointermove', { clientX: 55, clientY: 105 });
    expect(rafCalls).toBe(0);
    expect(events).toEqual([
      { action: 'press', row: 1, col: 1 },
      { action: 'drag', row: 2, col: 2 },
      { action: 'drag', row: 5, col: 5 },
    ]);

    // 2. Moving within lastSent cell emits 0 redundant drag RPCs
    dispatch('pointermove', { clientX: 58, clientY: 108 });
    expect(events).toHaveLength(3);

    // 3. pointermove to a new cell followed by pointerup emits drag then release synchronously
    dispatch('pointermove', { clientX: 85, clientY: 165 });
    dispatch('pointerup', { clientX: 95, clientY: 185 });
    expect(rafCalls).toBe(0);
    expect(events.slice(3)).toEqual([
      { action: 'drag', row: 8, col: 8 },
      { action: 'release', row: 9, col: 9 },
    ]);

    // 4. Wheel event also avoids getBoundingClientRect()
    dispatch('wheel', { clientX: 25, clientY: 45, deltaY: 60, deltaMode: 0 });
    expect(events[5]).toEqual({ action: 'down', row: 2, col: 2 });
    expect(rectCalls).toBe(0);

    // 5. invalidate() + rectLeft update refreshes on next read
    rectLeft = 10;
    cache.invalidate();
    expect(cache.toCanvasPx(35, 45)).toEqual({ xPx: 25, yPx: 45 });
    expect(rectCalls).toBe(1);

    // 6. dispose() stops further drag dispatches cleanly without scheduling rAF
    dispatch('pointerdown', { clientX: 15, clientY: 25 });
    dispatch('pointermove', { clientX: 45, clientY: 85 });
    expect(rafCalls).toBe(0);
    controller.dispose();
    const countAfterDispose = events.length;
    dispatch('pointermove', { clientX: 65, clientY: 125 });
    expect(events).toHaveLength(countAfterDispose);
    cache.dispose();
  } finally {
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancelRaf;
  }
});

test('ClipboardBridge handles sync gating, linewise/charwise formatting, missing API, and permission denial', async () => {
  let syncEnabled = true;
  let storedText = 'first\r\nsecond\r\n';
  let writeCalls = 0;
  let readCalls = 0;
  let shouldThrow = false;

  const bridge = new ClipboardBridge({
    isClipboardSyncEnabled: () => syncEnabled,
    getClipboard: () => ({
      writeText: async (text: string) => {
        writeCalls += 1;
        if (shouldThrow) throw new Error('NotAllowedError');
        storedText = text;
      },
      readText: async () => {
        readCalls += 1;
        if (shouldThrow) throw new Error('NotAllowedError');
        return storedText;
      },
    }),
  });

  // 1. Enabled: linewise read preserves V regtype and normalizes CRLF
  expect(await bridge.handleRequest(REQUEST_CLIPBOARD_GET)).toEqual([
    ['first', 'second', ''],
    'V',
  ]);
  expect(readCalls).toBe(1);

  // 2. Enabled: charwise write joins lines
  expect(
    await bridge.handleNotification(NOTIFY_CLIPBOARD_SET, [
      { register: '*', lines: ['alpha', 'beta'], regtype: 'v' },
    ]),
  ).toBe(true);
  expect(storedText).toBe('alpha\nbeta');
  expect(writeCalls).toBe(1);
  expect(await bridge.handleRequest(REQUEST_CLIPBOARD_GET)).toEqual([['alpha', 'beta'], 'v']);

  // 3. Disabled: never calls readText or writeText
  syncEnabled = false;
  await bridge.handleNotification(NOTIFY_CLIPBOARD_SET, [
    { register: '+', lines: ['blocked'], regtype: 'v' },
  ]);
  expect(await bridge.handleRequest(REQUEST_CLIPBOARD_GET)).toEqual([[], 'v']);
  expect(writeCalls).toBe(1);
  expect(readCalls).toBe(2);

  // 4. Permission error falls back gracefully without throwing
  syncEnabled = true;
  shouldThrow = true;
  await bridge.handleNotification(NOTIFY_CLIPBOARD_SET, [
    { register: '+', lines: ['err'], regtype: 'v' },
  ]);
  expect(await bridge.handleRequest(REQUEST_CLIPBOARD_GET)).toEqual([[], 'v']);

  // 5. Missing navigator.clipboard falls back gracefully
  const noApiBridge = new ClipboardBridge({
    isClipboardSyncEnabled: () => true,
    getClipboard: () => undefined,
  });
  await noApiBridge.handleNotification(NOTIFY_CLIPBOARD_SET, [
    { register: '+', lines: ['x'], regtype: 'v' },
  ]);
  expect(await noApiBridge.handleRequest(REQUEST_CLIPBOARD_GET)).toEqual([[], 'v']);
  expect(await noApiBridge.handleRequest('unrelated_method')).toBeNull();
});

test('WebGL2Renderer.dispose() deletes programs, VAOs, buffers, and texture idempotently', () => {
  let nextId = 1;
  const createdPrograms: Array<{ id: number }> = [];
  const deletedPrograms: Array<{ id: number }> = [];
  const createdVaos: Array<{ id: number }> = [];
  const deletedVaos: Array<{ id: number }> = [];
  const createdBuffers: Array<{ id: number }> = [];
  const deletedBuffers: Array<{ id: number }> = [];
  const createdTextures: Array<{ id: number }> = [];
  const deletedTextures: Array<{ id: number }> = [];
  let drawOrClearCalls = 0;

  const mockGl = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    ARRAY_BUFFER: 0x8892,
    STATIC_DRAW: 0x88e4,
    DYNAMIC_DRAW: 0x88e8,
    STREAM_DRAW: 0x88e0,
    FLOAT: 0x1406,
    TEXTURE_2D: 0x0de1,
    TEXTURE_2D_ARRAY: 0x8c1a,
    FRAMEBUFFER: 0x8d40,
    TEXTURE0: 0x84c0,
    bindFramebuffer: () => {},
    deleteFramebuffer: () => {},
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    NEAREST: 0x2600,
    CLAMP_TO_EDGE: 0x812f,
    BLEND: 0x0be2,
    SRC_ALPHA: 0x0302,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    COLOR_BUFFER_BIT: 0x4000,
    R8: 0x8229,
    RED: 0x1903,
    UNSIGNED_BYTE: 0x1401,
    UNPACK_ALIGNMENT: 0x0cf5,
    TRIANGLE_STRIP: 0x0005,
    createShader: () => ({ id: nextId++ }),
    shaderSource: () => {},
    compileShader: () => {},
    getShaderParameter: () => true,
    deleteShader: () => {},
    createProgram: () => {
      const prog = { id: nextId++ };
      createdPrograms.push(prog);
      return prog;
    },
    attachShader: () => {},
    linkProgram: () => {},
    getProgramParameter: () => true,
    getUniformLocation: () => ({ id: nextId++ }),
    useProgram: () => {},
    deleteProgram: (prog: { id: number } | null) => {
      if (prog) deletedPrograms.push(prog);
    },
    createVertexArray: () => {
      const vao = { id: nextId++ };
      createdVaos.push(vao);
      return vao;
    },
    bindVertexArray: () => {},
    enableVertexAttribArray: () => {},
    vertexAttribPointer: () => {},
    vertexAttribDivisor: () => {},
    deleteVertexArray: (vao: { id: number } | null) => {
      if (vao) deletedVaos.push(vao);
    },
    createBuffer: () => {
      const buf = { id: nextId++ };
      createdBuffers.push(buf);
      return buf;
    },
    bindBuffer: () => {},
    bufferData: () => {},
    deleteBuffer: (buf: { id: number } | null) => {
      if (buf) deletedBuffers.push(buf);
    },
    createTexture: () => {
      const tex = { id: nextId++ };
      createdTextures.push(tex);
      return tex;
    },
    activeTexture: () => {},
    bindTexture: () => {},
    texParameteri: () => {},
    pixelStorei: () => {},
    texImage2D: () => {},
    texImage3D: () => {},
    texSubImage3D: () => {},
    deleteTexture: (tex: { id: number } | null) => {
      if (tex) deletedTextures.push(tex);
    },
    enable: () => {},
    blendFunc: () => {},
    viewport: () => {},
    clearColor: () => {},
    clear: () => {
      drawOrClearCalls += 1;
    },
    uniform2f: () => {},
    uniform1i: () => {},
    drawArraysInstanced: () => {
      drawOrClearCalls += 1;
    },
  };

  const mockCanvas = {
    width: 800,
    height: 600,
    getContext: (kind: string) => (kind === 'webgl2' ? mockGl : null),
  } as unknown as HTMLCanvasElement;

  const renderer = new WebGL2Renderer(mockCanvas, new WebAssembly.Memory({ initial: 1 }));
  expect(createdPrograms).toHaveLength(6);
  expect(createdVaos).toHaveLength(7);
  expect(createdBuffers).toHaveLength(7);
  expect(createdTextures).toHaveLength(1);

  renderer.dispose();
  expect(new Set(deletedPrograms)).toEqual(new Set(createdPrograms));
  expect(deletedPrograms).toHaveLength(createdPrograms.length);
  expect(new Set(deletedVaos)).toEqual(new Set(createdVaos));
  expect(deletedVaos).toHaveLength(createdVaos.length);
  expect(new Set(deletedBuffers)).toEqual(new Set(createdBuffers));
  expect(deletedBuffers).toHaveLength(createdBuffers.length);
  expect(new Set(deletedTextures)).toEqual(new Set(createdTextures));
  expect(deletedTextures).toHaveLength(createdTextures.length);

  // Calling dispose() again must be a safe no-op
  renderer.dispose();
  expect(deletedPrograms).toHaveLength(6);
  expect(deletedVaos).toHaveLength(7);
  expect(deletedBuffers).toHaveLength(7);
  expect(deletedTextures).toHaveLength(1);

  // Calling render() after dispose() must not access deleted GL objects
  const fakeCore = {
    default_bg_r: () => 0,
    default_bg_g: () => 0,
    default_bg_b: () => 0,
    atlas_dirty: () => false,
    bg_count: () => 1,
    glyph_count: () => 1,
    primitive_count: () => 1,
    overlay_count: () => 1,
  } as unknown as Parameters<WebGL2Renderer['render']>[0];
  renderer.render(fakeCore);
  expect(drawOrClearCalls).toBe(0);
});

test('Keyboard Lock activates in standalone mode, unlocks on dispose, and forwards Ctrl+W/T/N', async ({
  page,
}) => {
  const daemon = await startDaemon();
  try {
    await page.setViewportSize({ width: 1024, height: 700 });

    // Case A: Standard browser tab mode -> navigator.keyboard.lock is NOT called
    await page.addInitScript(() => {
      const calls: Array<{ type: string; keys?: string[] }> = [];
      (window as unknown as { __kbdCalls: typeof calls }).__kbdCalls = calls;
      Object.defineProperty(navigator, 'keyboard', {
        configurable: true,
        value: {
          lock: (keys?: string[]) => {
            calls.push({ type: 'lock', keys: keys ? [...keys] : undefined });
            return Promise.resolve();
          },
          unlock: () => {
            calls.push({ type: 'unlock' });
          },
        },
      });
    });

    await openEditor(page, daemon.url, { openFile: false, focusCanvas: false });
    const tabCalls = await page.evaluate(
      () => (window as unknown as { __kbdCalls: Array<{ type: string }> }).__kbdCalls,
    );
    expect(tabCalls.filter((c) => c.type === 'lock')).toHaveLength(0);

    // Case B: Standalone PWA mode -> lock(['KeyW', 'KeyT', 'KeyN']), unlock on hidden, re-lock on visible, Ctrl+W/T/N forwarded
    const standaloneContext = await page.context().browser()!.newContext();
    const standalonePage = await standaloneContext.newPage();
    const standaloneErrors: string[] = [];
    standalonePage.on('pageerror', (err) => standaloneErrors.push(err.message));

    await standalonePage.addInitScript(() => {
      const calls: Array<{ type: string; keys?: string[] }> = [];
      (window as unknown as { __kbdCalls: typeof calls }).__kbdCalls = calls;

      const origMatchMedia = window.matchMedia.bind(window);
      window.matchMedia = ((query: string) => {
        if (query === '(display-mode: standalone)') {
          return {
            matches: true,
            media: query,
            onchange: null,
            addListener: () => {},
            removeListener: () => {},
            addEventListener: () => {},
            removeEventListener: () => {},
            dispatchEvent: () => false,
          } as MediaQueryList;
        }
        return origMatchMedia(query);
      }) as typeof window.matchMedia;

      Object.defineProperty(navigator, 'keyboard', {
        configurable: true,
        value: {
          lock: (keys?: string[]) => {
            calls.push({ type: 'lock', keys: keys ? [...keys] : undefined });
            return Promise.resolve();
          },
          unlock: () => {
            calls.push({ type: 'unlock' });
          },
        },
      });
    });

    await openEditor(standalonePage, daemon.url, {
      width: 1024,
      height: 700,
      expectedText: 'hello world',
      expectedRow: 0,
      focusCanvas: false,
    });

    const callsAfterMount = await standalonePage.evaluate(
      () => (window as unknown as { __kbdCalls: Array<{ type: string; keys?: string[] }> }).__kbdCalls,
    );
    const firstLock = callsAfterMount.find((c) => c.type === 'lock');
    expect(firstLock).toBeDefined();
    expect(firstLock!.keys).toEqual(expect.arrayContaining(['KeyW', 'KeyT', 'KeyN']));

    // Hiding the document calls unlock(); becoming visible again re-acquires keyboard lock
    await standalonePage.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => 'hidden',
      });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    const callsAfterHidden = await standalonePage.evaluate(
      () => (window as unknown as { __kbdCalls: Array<{ type: string }> }).__kbdCalls,
    );
    expect(callsAfterHidden.some((c) => c.type === 'unlock')).toBe(true);

    await standalonePage.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => 'visible',
      });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    const lockCountAfterReturn = await standalonePage.evaluate(
      () =>
        (window as unknown as { __kbdCalls: Array<{ type: string }> }).__kbdCalls.filter(
          (c) => c.type === 'lock',
        ).length,
    );
    expect(lockCountAfterReturn).toBeGreaterThanOrEqual(2);

    // Map <C-w>, <C-t>, <C-n> in Neovim to write markers into the buffer so we prove exact chord delivery
    await standalonePage.locator('#editor-canvas').click();
    await standalonePage.keyboard.type(
      ":lua vim.keymap.set('n','<C-w>',function() vim.api.nvim_put({'GOT_CW'},'l',true,true) end); vim.keymap.set('n','<C-t>',function() vim.api.nvim_put({'GOT_CT'},'l',true,true) end); vim.keymap.set('n','<C-n>',function() vim.api.nvim_put({'GOT_CN'},'l',true,true) end)",
      { delay: 5 },
    );
    await standalonePage.keyboard.press('Enter');
    await standalonePage.waitForTimeout(100);

    await standalonePage.keyboard.press('Control+w');
    await standalonePage.keyboard.press('Control+t');
    await standalonePage.keyboard.press('Control+n');

    await waitForCanvasText(standalonePage, ['GOT_CW', 'GOT_CT', 'GOT_CN']);
    expect(standaloneErrors).toEqual([]);
    await standaloneContext.close();
  } finally {
    await daemon.stop();
  }
});

test('Keyboard Lock degrades safely when navigator.keyboard is unsupported or lock() rejects', async ({
  browser,
}) => {
  for (const mode of ['missing', 'rejected'] as const) {
    const daemon = await startDaemon();
    const context = await browser.newContext();
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    try {
      await page.addInitScript((kind: string) => {
        const origMatchMedia = window.matchMedia.bind(window);
        window.matchMedia = ((query: string) => {
          if (query === '(display-mode: standalone)') {
            return {
              matches: true,
              media: query,
              onchange: null,
              addListener: () => {},
              removeListener: () => {},
              addEventListener: () => {},
              removeEventListener: () => {},
              dispatchEvent: () => false,
            } as MediaQueryList;
          }
          return origMatchMedia(query);
        }) as typeof window.matchMedia;

        Object.defineProperty(navigator, 'keyboard', {
          configurable: true,
          value:
            kind === 'missing'
              ? undefined
              : {
                  lock: () => Promise.reject(new Error('NotAllowedError')),
                  unlock: () => {},
                },
        });
      }, mode);

      await openEditor(page, daemon.url, {
        width: 800,
        height: 600,
        expectedText: 'hello world',
        expectedRow: 0,
      });
      await page.keyboard.type(`iok_${mode}_`, { delay: 10 });
      await page.keyboard.press('Escape');
      await waitForCanvasText(page, `ok_${mode}_`, { row: 0 });
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
      await daemon.stop();
    }
  }
});

test('ext_multigrid splits, floating windows, z-order, and mouse click/drag/wheel interaction', async ({
  page,
}) => {
  const daemon = await startDaemon();
  try {
    // Populate multi-line content in note.txt so scrolling can be verified cleanly
    const lines = Array.from({ length: 60 }, (_, i) => `line_${String(i + 1).padStart(2, '0')} alpha_beta_gamma`);
    fs.writeFileSync(daemon.targetFile, `${lines.join('\n')}\n`, 'utf8');

    await enableReadPixels(page);
    await openEditor(page, daemon.url, {
      width: 1024,
      height: 700,
      focusCanvas: false,
    });
    await page.keyboard.type(':e!', { delay: 10 });
    await page.keyboard.press('Enter');
    await waitForCanvasText(page, 'line_01', { row: 0 });

    // 1. Open vertical split (:vsplit) and verify distinct clipped split layers + border
    await page.keyboard.type(':vsplit', { delay: 10 });
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => {
      const layers = window.__webnvim?.getLayers() ?? [];
      const splits = layers.filter((l) => l.kind === 1);
      return splits.length >= 2;
    });

    const splitInfo = await page.evaluate(() => {
      const w = window.__webnvim!;
      const layers = w.getLayers();
      const splits = layers.filter((l) => l.kind === 1).sort((a, b) => a.col - b.col);
      return {
        left: splits[0],
        right: splits[1],
        cw: w.cellWidth(),
        ch: w.cellHeight(),
        dpr: window.devicePixelRatio || 1,
      };
    });
    expect(splitInfo.left.col).toBe(0);
    expect(splitInfo.right.col).toBe(splitInfo.left.width + 1);

    // Click inside right split at row 3, col 5 -> cursor must jump to right split grid
    const rightClickCssX = (splitInfo.right.clipX + 5.5 * splitInfo.cw) / splitInfo.dpr;
    const rightClickCssY = (splitInfo.right.clipY + 3.5 * splitInfo.ch) / splitInfo.dpr;
    await page.mouse.click(rightClickCssX, rightClickCssY);
    await page.waitForFunction(
      ({ expectedGrid }) => {
        const w = window.__webnvim;
        return w !== undefined && w.cursorGrid() === expectedGrid && w.cursorRow() === 3;
      },
      { expectedGrid: splitInfo.right.gridId },
    );

    // 2. Drag the vertical split separator right by 8 columns and confirm split resize
    const sepCol = splitInfo.left.width;
    const sepCssX = ((sepCol + 0.5) * splitInfo.cw) / splitInfo.dpr;
    const sepCssY = (5.5 * splitInfo.ch) / splitInfo.dpr;
    const targetCssX = ((sepCol + 8.5) * splitInfo.cw) / splitInfo.dpr;

    await page.mouse.move(sepCssX, sepCssY);
    await page.mouse.down();
    await page.mouse.move(targetCssX, sepCssY, { steps: 6 });
    await page.mouse.up();

    await page.waitForFunction(
      ({ leftGrid, oldWidth }) => {
        const layers = window.__webnvim?.getLayers() ?? [];
        const left = layers.find((l) => l.gridId === leftGrid);
        return left !== undefined && left.width > oldWidth + 2;
      },
      { leftGrid: splitInfo.left.gridId, oldWidth: splitInfo.left.width },
    );

    // 3. Drag inside left split text to create a Visual selection
    const dragStartX = (2.5 * splitInfo.cw) / splitInfo.dpr;
    const dragStartY = (1.5 * splitInfo.ch) / splitInfo.dpr;
    const dragEndX = (10.5 * splitInfo.cw) / splitInfo.dpr;
    const dragEndY = (2.5 * splitInfo.ch) / splitInfo.dpr;
    await page.mouse.move(dragStartX, dragStartY);
    await page.mouse.down();
    await page.mouse.move(dragEndX, dragEndY, { steps: 4 });
    await page.mouse.up();
    await page.waitForFunction(() => window.__webnvim?.mode() === 'visual');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');

    // 4. Mouse wheel over right split scrolls hovered split without changing left split line_01
    const updatedRight = await page.evaluate(
      (gid) => window.__webnvim!.getLayers().find((l) => l.gridId === gid)!,
      splitInfo.right.gridId,
    );
    const wheelX = (updatedRight.clipX + 3 * splitInfo.cw) / splitInfo.dpr;
    const wheelY = (updatedRight.clipY + 3 * splitInfo.ch) / splitInfo.dpr;
    await page.mouse.move(wheelX, wheelY);
    await page.mouse.wheel(0, 120);
    await page.waitForFunction(
      ({ gid }) => {
        const t = window.__webnvim?.getGridRowText(gid, 0) ?? '';
        return t.length > 0 && !t.includes('line_01');
      },
      { gid: splitInfo.right.gridId },
    );

    // 5. Open a floating window via Lua, verify z-order & non-blank pixels & click into float
    await page.keyboard.type(
      `:lua local b=vim.api.nvim_create_buf(false,true); vim.api.nvim_buf_set_lines(b,0,-1,true,{"FLOAT_TOP","FLOAT_BTN"}); vim.api.nvim_open_win(b,false,{relative="editor",width=18,height=4,row=3,col=12,anchor="NW",border="single",zindex=60})`,
      { delay: 2 },
    );
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => {
      const layers = window.__webnvim?.getLayers() ?? [];
      return layers.some((l) => l.isFloating);
    });

    const floatLayer = await page.evaluate(() => {
      const layers = window.__webnvim!.getLayers();
      const floatL = layers.find((l) => l.isFloating)!;
      return {
        ...floatL,
        cw: window.__webnvim!.cellWidth(),
        ch: window.__webnvim!.cellHeight(),
        dpr: window.devicePixelRatio || 1,
        row1Text: window.__webnvim!.getGridRowText(floatL.gridId, 1),
      };
    });
    expect(floatLayer.isFloating).toBe(true);
    expect(floatLayer.zindex).toBe(60);
    expect(floatLayer.row1Text).toContain('FLOAT_TOP');

    // Click inside floating window row 2 (FLOAT_BTN) and confirm focus moves to the float grid
    const floatClickX = (floatLayer.clipX + 3.5 * floatLayer.cw) / floatLayer.dpr;
    const floatClickY = (floatLayer.clipY + 2.5 * floatLayer.ch) / floatLayer.dpr;
    await page.mouse.click(floatClickX, floatClickY);
    await page.waitForFunction(
      (gid) => window.__webnvim?.cursorGrid() === gid,
      floatLayer.gridId,
    );

    // Verify right-click suppresses browser contextmenu on canvas
    const contextMenuDefaultPrevented = await page.evaluate(() => {
      const canvas = document.getElementById('editor-canvas')!;
      const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 });
      canvas.dispatchEvent(ev);
      return ev.defaultPrevented;
    });
    expect(contextMenuDefaultPrevented).toBe(true);

    // Verify WebGL2 floating region has non-blank pixels and backdrop blur toggle renders cleanly
    const floatPixels = await sampleCanvasUniqueColors(page, {
      x: floatLayer.clipX,
      y: floatLayer.clipY,
      width: floatLayer.clipW,
      height: floatLayer.clipH,
    });
    expect(floatPixels.uniqueColors).toBeGreaterThanOrEqual(2);

    const blurDisabled = await page.evaluate(() => {
      window.__webnvim!.setBackdropBlur(false);
      return !window.__webnvim!.isBackdropBlurEnabled();
    });
    expect(blurDisabled).toBe(true);

    // Confirm rendering still produces multi-color WebGL2 pixels with backdrop blur disabled
    await page.waitForFunction(() => window.__webnvim?.isBackdropBlurEnabled() === false);
    const opaqueColors = await sampleCanvasUniqueColors(page, {
      x: floatLayer.clipX,
      y: floatLayer.clipY,
      width: floatLayer.clipW,
      height: floatLayer.clipH,
    });
    expect(opaqueColors.uniqueColors).toBeGreaterThanOrEqual(2);
  } finally {
    await daemon.stop();
  }
});

test('focusable = false floating window renders pixels while hit-testing and clicks pass through to underlying grid', async ({
  page,
}) => {
  const lines = Array.from({ length: 20 }, (_, i) => `under_row_${String(i + 1).padStart(2, '0')} 0123456789abcdef`);
  const daemon = await startDaemon({ initialContent: `${lines.join('\n')}\n` });

  try {
    await enableReadPixels(page);
    await openEditor(page, daemon.url, {
      width: 1024,
      height: 700,
      expectedText: 'under_row_01',
    });

    await page.keyboard.type(':vsplit', { delay: 5 });
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => {
      const splits = (window.__webnvim?.getLayers() ?? []).filter((l) => l.kind === 1);
      return splits.length >= 2;
    });

    const splitSetup = await page.evaluate(() => {
      const layers = window.__webnvim!.getLayers();
      const splits = layers.filter((l) => l.kind === 1).sort((a, b) => a.col - b.col);
      return {
        left: splits[0],
        right: splits[1],
        cw: window.__webnvim!.cellWidth(),
        ch: window.__webnvim!.cellHeight(),
        dpr: window.devicePixelRatio || 1,
      };
    });

    // Park cursor in left split first
    await page.mouse.click(
      (splitSetup.left.clipX + 2.5 * splitSetup.cw) / splitSetup.dpr,
      (splitSetup.left.clipY + 1.5 * splitSetup.ch) / splitSetup.dpr,
    );
    await page.waitForFunction(
      (gid) => window.__webnvim?.cursorGrid() === gid,
      splitSetup.left.gridId,
    );

    const floatRow = 2;
    const floatCol = splitSetup.right.col + 2;
    await runNvimLua(
      page,
      [
        'vim.opt.termguicolors = true',
        'vim.api.nvim_set_hl(0, "NonFocusFloat", { bg = "#00c800", fg = "#ffffff" })',
        'local b = vim.api.nvim_create_buf(false, true)',
        'vim.api.nvim_buf_set_lines(b, 0, -1, true, { "PASS_THROUGH_1", "PASS_THROUGH_2", "PASS_THROUGH_3" })',
        `local w = vim.api.nvim_open_win(b, false, { relative = "editor", width = 20, height = 5, row = ${floatRow}, col = ${floatCol}, anchor = "NW", border = "single", focusable = false, zindex = 70 })`,
        'vim.wo[w].winhighlight = "NormalFloat:NonFocusFloat"',
      ].join('; '),
    );

    await page.waitForFunction(() =>
      (window.__webnvim?.getLayers() ?? []).some((l) => l.isFloating && l.zindex === 70),
    );

    const probe = await page.evaluate(
      ({ rightGridId }) => {
        const api = window.__webnvim!;
        const cw = api.cellWidth();
        const ch = api.cellHeight();
        const dpr = window.devicePixelRatio || 1;
        const floatLayer = api.getLayers().find((l) => l.isFloating && l.zindex === 70)!;
        const rightLayer = api.getLayers().find((l) => l.gridId === rightGridId)!;
        const pxX = floatLayer.clipX + 4.5 * cw;
        const pxY = floatLayer.clipY + 2.5 * ch;
        return {
          floatFocusable: floatLayer.focusable,
          floatGridId: floatLayer.gridId,
          hit: api.hitTest(pxX, pxY),
          clickCssX: pxX / dpr,
          clickCssY: pxY / dpr,
          expectedRow: Math.floor((pxY - rightLayer.clipY) / ch),
          expectedCol: Math.floor((pxX - rightLayer.clipX) / cw),
        };
      },
      { rightGridId: splitSetup.right.gridId },
    );

    expect(probe.floatFocusable).toBe(false);
    expect(probe.hit.gridId).toBe(splitSetup.right.gridId);
    expect(probe.hit.isFloating).toBe(false);
    expect(probe.hit.row).toBe(probe.expectedRow);
    expect(probe.hit.col).toBe(probe.expectedCol);

    // Non-focusable float pixels still render over the right split
    const floatPixels = await sampleCanvasCellRects(page, {
      floatBody: { colStart: floatCol + 2, rowStart: floatRow + 2, cols: 10, rows: 1 },
    });
    expect(floatPixels.glError).toBe(0);
    expect(floatPixels.rects.floatBody.greenBgPixels).toBeGreaterThan(20);

    // Real pointer click inside the focusable=false float passes through to the right split
    await page.mouse.click(probe.clickCssX, probe.clickCssY);
    await page.waitForFunction(
      ({ targetGrid, targetRow, targetCol }) => {
        const w = window.__webnvim;
        return (
          w !== undefined &&
          w.cursorGrid() === targetGrid &&
          w.cursorRow() === targetRow &&
          w.cursorCol() === targetCol
        );
      },
      {
        targetGrid: splitSetup.right.gridId,
        targetRow: probe.expectedRow,
        targetCol: probe.expectedCol,
      },
    );

    const finalGrid = await page.evaluate(() => window.__webnvim!.cursorGrid());
    expect(finalGrid).toBe(splitSetup.right.gridId);
    expect(finalGrid).not.toBe(probe.floatGridId);
  } finally {
    await daemon.stop();
  }
});

test('KeyboardLockController unlocks when dispose() or visibilitychange(hidden) occurs while lock() is pending', async () => {
  const docListeners = new Map<string, Array<() => void>>();
  const winListeners = new Map<string, Array<() => void>>();
  let visibilityState: 'visible' | 'hidden' = 'visible';

  const origDoc = (globalThis as { document?: unknown }).document;
  const origWin = (globalThis as { window?: unknown }).window;
  const origNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  const createDeferred = (): {
    promise: Promise<void>;
    resolve: () => void;
    reject: (err: unknown) => void;
  } => {
    let resolve!: () => void;
    let reject!: (err: unknown) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  let lockCalls = 0;
  let unlockCalls = 0;
  const pending: Array<ReturnType<typeof createDeferred>> = [];

  (globalThis as { document: unknown }).document = {
    get visibilityState() {
      return visibilityState;
    },
    fullscreenElement: null,
    addEventListener: (type: string, cb: () => void) => {
      const list = docListeners.get(type) ?? [];
      list.push(cb);
      docListeners.set(type, list);
    },
    removeEventListener: (type: string, cb: () => void) => {
      docListeners.set(
        type,
        (docListeners.get(type) ?? []).filter((fn) => fn !== cb),
      );
    },
  };
  (globalThis as { window: unknown }).window = {
    matchMedia: (query: string) => ({
      matches: query === '(display-mode: standalone)',
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    addEventListener: (type: string, cb: () => void) => {
      const list = winListeners.get(type) ?? [];
      list.push(cb);
      winListeners.set(type, list);
    },
    removeEventListener: (type: string, cb: () => void) => {
      winListeners.set(
        type,
        (winListeners.get(type) ?? []).filter((fn) => fn !== cb),
      );
    },
  };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      keyboard: {
        lock: () => {
          lockCalls += 1;
          const d = createDeferred();
          pending.push(d);
          return d.promise;
        },
        unlock: () => {
          unlockCalls += 1;
        },
      },
    },
  });

  try {
    // 1. dispose() while lock() promise is still pending
    visibilityState = 'visible';
    const ctrl1 = new KeyboardLockController();
    expect(lockCalls).toBe(1);
    expect(unlockCalls).toBe(0);
    ctrl1.dispose();
    expect(unlockCalls).toBe(0);
    pending[0].resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect(unlockCalls).toBe(1);

    // 2. visibilitychange -> 'hidden' while lock() promise is still pending
    lockCalls = 0;
    unlockCalls = 0;
    pending.length = 0;
    visibilityState = 'visible';
    const ctrl2 = new KeyboardLockController();
    expect(lockCalls).toBe(1);
    expect(unlockCalls).toBe(0);
    visibilityState = 'hidden';
    for (const cb of docListeners.get('visibilitychange') ?? []) cb();
    expect(unlockCalls).toBe(0);
    pending[0].resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect(unlockCalls).toBe(1);
    ctrl2.dispose();

    // 3. Stale lock() rejection does not clear lockActive of a newer lock() generation
    lockCalls = 0;
    unlockCalls = 0;
    pending.length = 0;
    visibilityState = 'visible';
    const ctrl3 = new KeyboardLockController();
    expect(lockCalls).toBe(1);
    for (const cb of winListeners.get('focus') ?? []) cb();
    expect(lockCalls).toBe(2);
    pending[1].resolve();
    pending[0].reject(new Error('stale failure'));
    await new Promise((r) => setTimeout(r, 0));
    expect(unlockCalls).toBe(0);
    ctrl3.dispose();
    expect(unlockCalls).toBe(1);
  } finally {
    (globalThis as { document: unknown }).document = origDoc;
    (globalThis as { window: unknown }).window = origWin;
    if (origNavDesc) {
      Object.defineProperty(globalThis, 'navigator', origNavDesc);
    } else {
      delete (globalThis as { navigator?: unknown }).navigator;
    }
  }
});

test('KeyboardController unit: AltGr inserts literal text without double insertion, dead keys compose, and Ctrl+Alt/Option chords encode', () => {
  const createEmitter = () => {
    const listeners = new Map<string, Set<(ev: unknown) => void>>();
    return {
      addEventListener(type: string, cb: (ev: unknown) => void) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(cb);
      },
      removeEventListener(type: string, cb: (ev: unknown) => void) {
        listeners.get(type)?.delete(cb);
      },
      emit(type: string, event: Record<string, unknown>) {
        let defaultPrevented = false;
        let propagationStopped = false;
        const ev = {
          preventDefault() {
            defaultPrevented = true;
          },
          stopPropagation() {
            propagationStopped = true;
          },
          ...event,
        };
        for (const cb of [...(listeners.get(type) ?? [])]) {
          cb(ev);
        }
        return { defaultPrevented, propagationStopped };
      },
    };
  };

  const target = createEmitter();
  const inputEmitter = createEmitter();
  const inputElement = {
    value: '',
    addEventListener: inputEmitter.addEventListener,
    removeEventListener: inputEmitter.removeEventListener,
    focus: () => {},
  };

  const sent: string[] = [];
  const controller = new KeyboardController({
    target: target as unknown as Window,
    inputElement: inputElement as unknown as HTMLTextAreaElement,
    onInput: (keys) => sent.push(keys),
    keyboardLock: false,
  });

  try {
    // 1. AltGr modifier press is ignored; AltGr printable char sends literal text once even if beforeinput/input fire
    const modDown = target.emit('keydown', {
      key: 'AltGraph',
      ctrlKey: true,
      altKey: true,
      shiftKey: false,
      metaKey: false,
      getModifierState: (m: string) => m === 'AltGraph',
    });
    expect(modDown.defaultPrevented).toBe(false);

    for (const [key, expected] of [
      ['@', '@'],
      ['{', '{'],
      ['\\', '\\'],
      ['<', '<lt>'],
    ] as const) {
      const kd = target.emit('keydown', {
        key,
        ctrlKey: true,
        altKey: true,
        shiftKey: false,
        metaKey: false,
        getModifierState: (m: string) => m === 'AltGraph',
      });
      expect(kd.defaultPrevented).toBe(true);
      inputEmitter.emit('beforeinput', {
        target: inputElement,
        inputType: 'insertText',
        data: key,
      });
      inputElement.value = key;
      inputEmitter.emit('input', { target: inputElement });
      target.emit('keyup', { key });
      expect(sent[sent.length - 1]).toBe(expected);
    }
    expect(sent).toEqual(['@', '{', '\\', '<lt>']);

    // 2. AltGr dead key lets composition complete without preventing default, and suppresses duplicate beforeinput
    const deadDown = target.emit('keydown', {
      key: 'Dead',
      ctrlKey: true,
      altKey: true,
      shiftKey: false,
      metaKey: false,
      getModifierState: (m: string) => m === 'AltGraph',
    });
    expect(deadDown.defaultPrevented).toBe(false);
    inputEmitter.emit('compositionstart', { target: inputElement });
    inputEmitter.emit('compositionend', { target: inputElement, data: 'ã' });
    inputEmitter.emit('beforeinput', {
      target: inputElement,
      inputType: 'insertFromComposition',
      data: 'ã',
    });
    expect(sent).toEqual(['@', '{', '\\', '<lt>', 'ã']);

    // 3. Real Ctrl+Alt chord and macOS Option chord still encode as <C-M-...> and <M-...>
    target.emit('keydown', {
      key: 'x',
      ctrlKey: true,
      altKey: true,
      shiftKey: false,
      metaKey: false,
      getModifierState: () => false,
    });
    target.emit('keydown', {
      key: 'b',
      ctrlKey: false,
      altKey: true,
      shiftKey: false,
      metaKey: false,
      getModifierState: () => false,
    });
    expect(sent).toEqual(['@', '{', '\\', '<lt>', 'ã', '<C-M-x>', '<M-b>']);
  } finally {
    controller.dispose();
  }
});

test('AltGr inserts literal characters into Neovim without double insertion while real Ctrl+Alt and Option mappings work', async ({
  page,
}) => {
  const daemon = await startDaemon({ initialContent: '' });
  try {
    await openEditor(page, daemon.url, {
      width: 1024,
      height: 700,
    });

    await page.locator('#editor-canvas').click();

    // Configure Neovim insert-mode mappings for real Ctrl+Alt and Option
    await runNvimLua(
      page,
      "vim.keymap.set('i', '<C-M-x>', 'CTRL_ALT_OK') vim.keymap.set('i', '<M-b>', 'OPTION_OK')",
    );

    await page.keyboard.press('i');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'insert');

    // Dispatch synthetic AltGr keydown + beforeinput events for @, {, \, <
    await page.evaluate(() => {
      const input = document.getElementById('editor-input') as HTMLTextAreaElement;
      input.focus();
      for (const ch of ['@', '{', '\\', '<']) {
        const kd = new KeyboardEvent('keydown', {
          key: ch,
          ctrlKey: true,
          altKey: true,
          modifierAltGraph: true,
          bubbles: true,
          cancelable: true,
        });
        input.dispatchEvent(kd);
        const bi = new InputEvent('beforeinput', {
          inputType: 'insertText',
          data: ch,
          bubbles: true,
          cancelable: true,
        });
        input.dispatchEvent(bi);
        input.dispatchEvent(new KeyboardEvent('keyup', { key: ch, bubbles: true }));
      }
    });

    await waitForCanvasText(page, '@{\\<', { row: 0 });

    // Real Ctrl+Alt+x (AltGraph false) and macOS Option+b (altKey true, ctrlKey false, AltGraph false)
    await page.evaluate(() => {
      const input = document.getElementById('editor-input') as HTMLTextAreaElement;
      input.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'x',
          ctrlKey: true,
          altKey: true,
          modifierAltGraph: false,
          bubbles: true,
          cancelable: true,
        }),
      );
      input.dispatchEvent(new KeyboardEvent('keyup', { key: 'x', bubbles: true }));
      input.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'b',
          ctrlKey: false,
          altKey: true,
          modifierAltGraph: false,
          bubbles: true,
          cancelable: true,
        }),
      );
      input.dispatchEvent(new KeyboardEvent('keyup', { key: 'b', bubbles: true }));
    });

    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');

    await waitForCanvasText(page, '@{\\<CTRL_ALT_OKOPTION_OK', { row: 0 });
    const row0 = await page.evaluate(() => window.__webnvim?.getRowText(0) ?? '');
    expect(row0.trim()).toBe('@{\\<CTRL_ALT_OKOPTION_OK');
  } finally {
    await daemon.stop();
  }
});

