import { encode as encodeMsgpack, decode as decodeMsgpack } from '@msgpack/msgpack';
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  assertMinTouchHeight,
  hasCanvasText,
  MockRpcWebSocket,
  openEditor,
  runNvimLua,
  sampleCanvasCellRects,
  sampleCanvasUniqueColors,
  startDaemon,
  waitForCanvasText,
  waitForEditorConnected,
  withMockRpcEnv,
} from './helpers';
import {
  CanvasMetricsCache,
  encodeKeyboardEvent,
  encodeMouseModifiers,
  KeyboardLockController,
  mapPointerButton,
  MouseController,
  WheelAccumulator,
} from '../src/input';
import {
  ApiError,
  createSession,
  deleteSession,
  fetchServerSettings,
  listSessions,
  openInSession,
  saveServerSettings,
  updateSession,
} from '../src/net/api';
import { ClipboardBridge } from '../src/net/clipboard';
import { NOTIFY_CLIPBOARD_SET, REQUEST_CLIPBOARD_GET } from '../src/net/protocol';
import { RpcClient } from '../src/net/rpcClient';
import { WebGL2Renderer } from '../src/renderer/webgl2';
import { InputLatencyTracker } from '../src/ui/App';
import { createAlertBanner } from '../src/ui/formControls';
import { isPlainPrimaryClick, matchRoute, normalizePathname } from '../src/ui/router';
import {
  DEFAULT_ACCESSORY_KEYS,
  DEFAULT_FONT_SIZE,
  DEVICE_SETTINGS_STORAGE_KEY,
  MAX_FONT_SIZE,
  MIN_FONT_SIZE,
  ServerSettingsValidationError,
  clampFontSize,
  loadDeviceSettings,
  normalizeServerSettings,
  validateServerSettings,
} from '../src/ui/settingsStore';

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
  ).toBe('<C-w>');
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
});

test('InputLatencyTracker drains coalesced input timestamps on flush without skewing later samples', () => {
  const tracker = new InputLatencyTracker({ maxPending: 4, maxSamples: 4 });

  // Paced inputs each get 1 flush
  tracker.recordInput(100);
  tracker.recordRedrawFlush(110, 112);
  tracker.recordInput(200);
  tracker.recordRedrawFlush(213, 215);
  expect(tracker.pendingCount()).toBe(0);
  expect(tracker.stats()).toMatchObject({
    sampleCount: 2,
    lastInputToRedrawMs: 15,
    lastWasmMs: 2,
  });

  // Burst of 5 inputs coalesced into a single redraw flush: oldest is 302 (since maxPending=4 drops 300)
  tracker.recordInput(300);
  tracker.recordInput(302);
  tracker.recordInput(304);
  tracker.recordInput(306);
  tracker.recordInput(308);
  expect(tracker.pendingCount()).toBe(4);
  tracker.recordRedrawFlush(318, 320);
  expect(tracker.pendingCount()).toBe(0);
  expect(tracker.stats().sampleCount).toBe(3);
  expect(tracker.stats().lastInputToRedrawMs).toBe(18);

  // Later single input after a 5s idle gap must NOT inherit orphaned timestamps from the burst
  tracker.recordInput(5320);
  tracker.recordRedrawFlush(5329, 5331);
  expect(tracker.pendingCount()).toBe(0);
  expect(tracker.stats().sampleCount).toBe(4);
  expect(tracker.stats().lastInputToRedrawMs).toBe(11);

  // Flush with no pending inputs updates lastWasmMs without adding a sample
  tracker.recordRedrawFlush(6000, 6003);
  tracker.recordRender(4);
  expect(tracker.stats()).toMatchObject({
    sampleCount: 4,
    lastInputToRedrawMs: 11,
    lastWasmMs: 3,
    lastRenderMs: 4,
    p50InputToRedrawMs: 12,
    p95InputToRedrawMs: 18,
  });

  // clearPending drops un-flushed inputs on disconnect/reconnect
  tracker.recordInput(7000);
  expect(tracker.pendingCount()).toBe(1);
  tracker.clearPending();
  expect(tracker.pendingCount()).toBe(0);
});

test('AppRouter normalizePathname and matchRoute handle trailing slashes, empty paths, and unknown fallback', () => {
  expect(normalizePathname('')).toBe('/');
  expect(normalizePathname('/')).toBe('/');
  expect(normalizePathname('///')).toBe('/');
  expect(normalizePathname('/settings')).toBe('/settings');
  expect(normalizePathname('/settings/')).toBe('/settings');
  expect(normalizePathname('/settings///')).toBe('/settings');
  expect(normalizePathname('/workspace/file/')).toBe('/workspace/file');

  expect(matchRoute('')).toEqual({ kind: 'landing' });
  expect(matchRoute('/')).toEqual({ kind: 'landing' });
  expect(matchRoute('/s/default')).toEqual({ kind: 'editor', sessionId: 'default' });
  expect(matchRoute('/s/s-1-abc123/')).toEqual({ kind: 'editor', sessionId: 's-1-abc123' });
  expect(matchRoute('/s/')).toEqual({ kind: 'landing' });
  expect(matchRoute('/s/a/b')).toEqual({ kind: 'landing' });
  expect(matchRoute('/settings')).toEqual({ kind: 'settings' });
  expect(matchRoute('/settings/')).toEqual({ kind: 'settings' });
  expect(matchRoute('/settings', '?session=default')).toEqual({
    kind: 'settings',
    sessionId: 'default',
  });
  expect(matchRoute('/settings/', '?session=s-1-abc123')).toEqual({
    kind: 'settings',
    sessionId: 's-1-abc123',
  });
  expect(matchRoute('/settings', '?session=')).toEqual({ kind: 'settings' });
  expect(matchRoute('/settings', '?foo=bar')).toEqual({ kind: 'settings' });
  expect(matchRoute('/unknown')).toEqual({ kind: 'landing' });
  expect(matchRoute('/settings/extra')).toEqual({ kind: 'landing' });
});

test('isPlainPrimaryClick accepts only unmodified, non-prevented primary mouse clicks', () => {
  const base = {
    defaultPrevented: false,
    button: 0,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
  };
  expect(isPlainPrimaryClick(base)).toBe(true);
  expect(isPlainPrimaryClick({ ...base, defaultPrevented: true })).toBe(false);
  expect(isPlainPrimaryClick({ ...base, button: 1 })).toBe(false);
  expect(isPlainPrimaryClick({ ...base, button: 2 })).toBe(false);
  expect(isPlainPrimaryClick({ ...base, metaKey: true })).toBe(false);
  expect(isPlainPrimaryClick({ ...base, ctrlKey: true })).toBe(false);
  expect(isPlainPrimaryClick({ ...base, shiftKey: true })).toBe(false);
  expect(isPlainPrimaryClick({ ...base, altKey: true })).toBe(false);
});

test('settingsStore loadDeviceSettings recovers valid defaults from corrupted or out-of-range localStorage', () => {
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
    // Missing value -> defaults
    expect(loadDeviceSettings()).toEqual({
      clipboardSync: true,
      fontFamily: 'JetBrains Mono',
      fontSize: DEFAULT_FONT_SIZE,
      smoothScroll: true,
      cursorAnimation: false,
      localEcho: true,
      localEchoUnderline: false,
      accessoryKeys: DEFAULT_ACCESSORY_KEYS,
    });

    // Malformed JSON and non-object JSON values -> defaults
    for (const raw of ['{not-valid-json', '"string"', '123', 'null', '[]']) {
      mockStorage.setItem(DEVICE_SETTINGS_STORAGE_KEY, raw);
      expect(loadDeviceSettings()).toEqual({
        clipboardSync: true,
        fontFamily: 'JetBrains Mono',
        fontSize: DEFAULT_FONT_SIZE,
        smoothScroll: true,
        cursorAnimation: false,
        localEcho: true,
        localEchoUnderline: false,
        accessoryKeys: DEFAULT_ACCESSORY_KEYS,
      });
    }

    // Out-of-range fontSize, blank fontFamily, invalid accessoryKeys, and non-boolean flags
    mockStorage.setItem(
      DEVICE_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        clipboardSync: 'yes',
        fontFamily: '   ',
        fontSize: 4,
        smoothScroll: 1,
        cursorAnimation: null,
        localEcho: 'on',
        localEchoUnderline: 1,
        accessoryKeys: [{ label: '', keys: ':w<CR>' }],
      }),
    );
    expect(loadDeviceSettings()).toEqual({
      clipboardSync: true,
      fontFamily: 'JetBrains Mono',
      fontSize: DEFAULT_FONT_SIZE,
      smoothScroll: true,
      cursorAnimation: false,
      localEcho: true,
      localEchoUnderline: false,
      accessoryKeys: DEFAULT_ACCESSORY_KEYS,
    });

    // Font size above max and non-array accessoryKeys while valid fields are preserved
    mockStorage.setItem(
      DEVICE_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        clipboardSync: false,
        fontFamily: '  Fira Code  ',
        fontSize: 999,
        smoothScroll: false,
        cursorAnimation: 'nope',
        localEcho: false,
        localEchoUnderline: true,
        accessoryKeys: 'not-an-array',
      }),
    );
    expect(loadDeviceSettings()).toEqual({
      clipboardSync: false,
      fontFamily: 'Fira Code',
      fontSize: DEFAULT_FONT_SIZE,
      smoothScroll: false,
      cursorAnimation: false,
      localEcho: false,
      localEchoUnderline: true,
      accessoryKeys: DEFAULT_ACCESSORY_KEYS,
    });
  } finally {
    (globalThis as { window: unknown }).window = origWin;
  }
});

test('settingsStore normalizeServerSettings, validateServerSettings, and clampFontSize enforce constraints', () => {
  expect(
    normalizeServerSettings({
      default_base_dir: '  /srv/work  ',
      ephemeral_ttl_secs: '420' as unknown as number,
    }),
  ).toEqual({
    default_base_dir: '/srv/work',
    ephemeral_ttl_secs: 420,
  });

  expect(
    validateServerSettings({
      default_base_dir: '/srv/work',
      ephemeral_ttl_secs: 1800,
    }),
  ).toEqual([]);

  expect(
    validateServerSettings({
      default_base_dir: '   ',
      ephemeral_ttl_secs: 0,
    }),
  ).toEqual([
    'Default base directory must not be empty.',
    'Ephemeral session TTL must be a positive whole number of seconds.',
  ]);

  expect(
    validateServerSettings({
      default_base_dir: '/srv/work',
      ephemeral_ttl_secs: 12.5,
    }),
  ).toEqual(['Ephemeral session TTL must be a positive whole number of seconds.']);

  expect(
    validateServerSettings({
      default_base_dir: '/srv/work',
      ephemeral_ttl_secs: Number.NaN,
    }),
  ).toEqual(['Ephemeral session TTL must be a positive whole number of seconds.']);

  const err = new ServerSettingsValidationError(['bad ttl']);
  expect(err).toBeInstanceOf(Error);
  expect(err.name).toBe('ServerSettingsValidationError');
  expect(err.errors).toEqual(['bad ttl']);

  expect(clampFontSize(MIN_FONT_SIZE - 5)).toBe(MIN_FONT_SIZE);
  expect(clampFontSize(MAX_FONT_SIZE + 10)).toBe(MAX_FONT_SIZE);
  expect(clampFontSize(18)).toBe(18);
  expect(clampFontSize(Number.NaN)).toBe(DEFAULT_FONT_SIZE);
});

test('createAlertBanner configures error and status variants, roles, classes, and show/clear transitions', () => {
  const origDoc = (globalThis as { document?: unknown }).document;
  (globalThis as { document: unknown }).document = {
    createElement: (tag: string) => {
      const attrs = new Map<string, string>();
      return {
        tagName: tag.toUpperCase(),
        id: '',
        className: '',
        hidden: false,
        textContent: '',
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        getAttribute: (k: string) => attrs.get(k) ?? null,
      };
    },
  };

  try {
    const errBanner = createAlertBanner({ id: 'landing-error' });
    const errEl = errBanner.element as unknown as {
      id: string;
      className: string;
      hidden: boolean;
      textContent: string;
      getAttribute: (k: string) => string | null;
    };
    expect(errEl.id).toBe('landing-error');
    expect(errEl.className).toBe('settings-banner settings-banner-error');
    expect(errEl.getAttribute('role')).toBe('alert');
    expect(errEl.hidden).toBe(true);

    errBanner.show('Something failed');
    expect(errEl.hidden).toBe(false);
    expect(errEl.textContent).toBe('Something failed');

    errBanner.clear();
    expect(errEl.hidden).toBe(true);
    expect(errEl.textContent).toBe('');

    const statusBanner = createAlertBanner({
      id: 'settings-status',
      variant: 'status',
      extraClass: 'custom-status',
    });
    const statusEl = statusBanner.element as unknown as {
      id: string;
      className: string;
      hidden: boolean;
      textContent: string;
      getAttribute: (k: string) => string | null;
    };
    expect(statusEl.id).toBe('settings-status');
    expect(statusEl.className).toBe('settings-banner settings-banner-status custom-status');
    expect(statusEl.getAttribute('role')).toBe('status');
    expect(statusEl.hidden).toBe(true);

    statusBanner.show('Settings saved.');
    expect(statusEl.hidden).toBe(false);
    expect(statusEl.textContent).toBe('Settings saved.');

    statusBanner.clear();
    expect(statusEl.hidden).toBe(true);
    expect(statusEl.textContent).toBe('');
  } finally {
    (globalThis as { document: unknown }).document = origDoc;
  }
});

test('api JSON helpers send expected methods, headers, bodies, and surface ApiError', async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  let nextResponse: { status: number; body: string } = { status: 200, body: '{}' };

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    const status = nextResponse.status;
    const text = nextResponse.body;
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => text,
    } as Response;
  }) as typeof fetch;

  try {
    nextResponse = {
      status: 200,
      body: JSON.stringify({ default_base_dir: '/tmp', ephemeral_ttl_secs: 60 }),
    };
    const settings = await fetchServerSettings();
    expect(settings).toEqual({ default_base_dir: '/tmp', ephemeral_ttl_secs: 60 });
    expect(calls[0].url).toBe('/api/settings');
    expect(calls[0].init?.method).toBe('GET');
    expect(calls[0].init?.headers).toEqual({ Accept: 'application/json' });

    const updatedSettings = await saveServerSettings({
      default_base_dir: '/work',
      ephemeral_ttl_secs: 120,
    });
    expect(updatedSettings).toEqual({ default_base_dir: '/tmp', ephemeral_ttl_secs: 60 });
    expect(calls[1].url).toBe('/api/settings');
    expect(calls[1].init?.method).toBe('PUT');
    expect(calls[1].init?.headers).toEqual({
      'Content-Type': 'application/json',
      Accept: 'application/json',
    });
    expect(calls[1].init?.body).toBe(
      JSON.stringify({ default_base_dir: '/work', ephemeral_ttl_secs: 120 }),
    );

    nextResponse = { status: 200, body: JSON.stringify([]) };
    await listSessions();
    expect(calls[2].url).toBe('/api/sessions');
    expect(calls[2].init?.method).toBe('GET');
    expect(calls[2].init?.headers).toEqual({ Accept: 'application/json' });

    nextResponse = { status: 200, body: JSON.stringify({ id: 's-1', title: 'New' }) };
    await createSession({ title: 'New', pinned: true });
    expect(calls[3].url).toBe('/api/sessions');
    expect(calls[3].init?.method).toBe('POST');
    expect(calls[3].init?.headers).toEqual({
      'Content-Type': 'application/json',
      Accept: 'application/json',
    });
    expect(calls[3].init?.body).toBe(JSON.stringify({ title: 'New', pinned: true }));

    await updateSession('s 1', { title: 'Renamed', pinned: false });
    expect(calls[4].url).toBe('/api/sessions/s%201');
    expect(calls[4].init?.method).toBe('PATCH');
    expect(calls[4].init?.headers).toEqual({
      'Content-Type': 'application/json',
      Accept: 'application/json',
    });
    expect(calls[4].init?.body).toBe(JSON.stringify({ title: 'Renamed', pinned: false }));

    nextResponse = { status: 200, body: JSON.stringify({ ok: true }) };
    await openInSession('s 1', { path: 'foo.txt' });
    expect(calls[5].url).toBe('/api/sessions/s%201/open');
    expect(calls[5].init?.method).toBe('POST');
    expect(calls[5].init?.headers).toEqual({
      'Content-Type': 'application/json',
      Accept: 'application/json',
    });
    expect(calls[5].init?.body).toBe(JSON.stringify({ path: 'foo.txt' }));

    nextResponse = { status: 204, body: '' };
    await deleteSession('s 1');
    expect(calls[6].url).toBe('/api/sessions/s%201');
    expect(calls[6].init?.method).toBe('DELETE');

    nextResponse = { status: 400, body: JSON.stringify({ error: 'Invalid directory' }) };
    await expect(
      saveServerSettings({ default_base_dir: '/bad', ephemeral_ttl_secs: 10 }),
    ).rejects.toEqual(new ApiError(400, 'Invalid directory'));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('renders Neovim via WebGL2, edits in Normal/Insert modes, saves to disk, and resizes', async ({
  page,
}) => {
  const daemon = await startDaemon();
  try {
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
    expect(latencyBeforePaced.lastInputToRedrawMs).toBeGreaterThanOrEqual(0);
    expect(latencyBeforePaced.lastWasmMs).toBeGreaterThanOrEqual(0);
    expect(latencyBeforePaced.lastRenderMs).toBeGreaterThanOrEqual(0);
    expect(latencyBeforePaced.p50InputToRedrawMs).toBeGreaterThanOrEqual(0);
    expect(latencyBeforePaced.p95InputToRedrawMs).toBeGreaterThanOrEqual(
      latencyBeforePaced.p50InputToRedrawMs,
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
      await page.waitForFunction(
        (needle) =>
          window.__webnvim?.getRowText(2).includes(needle) === true &&
          window.__webnvim.pendingPredictionCount() === 0,
        expected,
      );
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
    await page.waitForFunction(
      () =>
        window.__webnvim?.cursorRow() === 1 &&
        window.__webnvim.pendingPredictionCount() === 0,
    );
    const singleKeyEndMs = await page.evaluate(() => performance.now());
    const singleKeyWallMs = Math.max(0, singleKeyEndMs - singleKeyStartMs);

    const latencyAfterSingle = await page.evaluate(() => window.__webnvim!.latencyStats());
    expect(latencyAfterSingle.sampleCount).toBeGreaterThan(latencyAfterBurst.sampleCount);
    expect(latencyAfterSingle.lastInputToRedrawMs).toBeLessThanOrEqual(singleKeyWallMs + 10);

    await page.keyboard.press('j');
    await page.keyboard.type('dd:w', { delay: 10 });
    await page.keyboard.press('Enter');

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

test('RpcClient reconnect backoff, visibilitychange/online resume, and close suppression', async () => {
  await withMockRpcEnv(async (env) => {
    let openCount = 0;
    const rpc = new RpcClient({
      url: 'ws://127.0.0.1:9999/ws',
      onBinaryFrame: () => {},
      onOpen: () => {
        openCount += 1;
      },
      initialBackoffMs: 25,
      maxBackoffMs: 60,
      jitterRatio: 0,
    });

    // Rapid connect calls never create duplicate WebSockets
    rpc.connect();
    rpc.connect();
    expect(MockRpcWebSocket.instances).toHaveLength(1);
    MockRpcWebSocket.instances[0].open();
    expect(openCount).toBe(1);
    expect(rpc.getReconnectAttempt()).toBe(0);

    // Unexpected drop schedules backoff attempt 1 (~25ms)
    MockRpcWebSocket.instances[0].drop();
    expect(rpc.getReconnectAttempt()).toBe(1);
    await expect.poll(() => MockRpcWebSocket.instances.length, { timeout: 1000 }).toBe(2);

    // Second drop schedules backoff attempt 2 (~50ms)
    MockRpcWebSocket.instances[1].drop();
    expect(rpc.getReconnectAttempt()).toBe(2);
    await expect.poll(() => MockRpcWebSocket.instances.length, { timeout: 1000 }).toBe(3);

    // Opening resets backoff attempt back to 0
    MockRpcWebSocket.instances[2].open();
    expect(rpc.getReconnectAttempt()).toBe(0);

    // visibilitychange -> visible and online fire back-to-back: immediate single socket
    MockRpcWebSocket.instances[2].drop();
    env.setVisibility('visible');
    env.dispatchVisibilityChange();
    env.dispatchOnline();
    expect(MockRpcWebSocket.instances).toHaveLength(4);
    expect(rpc.getReconnectAttempt()).toBe(0);

    // Intentional close suppresses reconnect even if drop/visibilitychange/online fire
    rpc.close();
    const countAfterClose = MockRpcWebSocket.instances.length;
    env.setVisibility('visible');
    env.dispatchVisibilityChange();
    env.dispatchOnline();
    await new Promise((r) => setTimeout(r, 80));
    expect(MockRpcWebSocket.instances).toHaveLength(countAfterClose);
  });
});

test('RpcClient resolves/rejects sendRequest responses and replaces stale CONNECTING sockets', async () => {
  await withMockRpcEnv(async () => {
    const forwardedFrames: Uint8Array[] = [];
    const rpc = new RpcClient({
      url: 'ws://127.0.0.1:9999/ws',
      onBinaryFrame: (bytes) => forwardedFrames.push(bytes),
      staleConnectingMs: 40,
      autoReconnect: true,
    });

    // Rejects immediately when socket is not open
    await expect(rpc.sendRequest('nvim_eval', ['1'])).rejects.toThrow('WebSocket is not open');

    rpc.connect();
    expect(MockRpcWebSocket.instances).toHaveLength(1);
    const ws1 = MockRpcWebSocket.instances[0];

    // Reconnect while CONNECTING and before staleConnectingMs keeps existing socket
    rpc.reconnectNow();
    expect(MockRpcWebSocket.instances).toHaveLength(1);
    expect(ws1.readyState).toBe(MockRpcWebSocket.CONNECTING);

    // Once staleConnectingMs elapses, reconnectNow() closes and replaces the stale CONNECTING socket
    await new Promise((r) => setTimeout(r, 55));
    rpc.reconnectNow();
    expect(MockRpcWebSocket.instances).toHaveLength(2);
    expect(ws1.readyState).toBe(MockRpcWebSocket.CLOSED);

    const ws2 = MockRpcWebSocket.instances[1];
    ws2.open();

    // sendRequest resolves on [1, msgid, null, res] without forwarding to onBinaryFrame
    const okPromise = rpc.sendRequest('nvim_eval', ['1 + 1']);
    expect(ws2.sent).toHaveLength(1);
    expect(decodeMsgpack(ws2.sent[0])).toEqual([0, 1, 'nvim_eval', ['1 + 1']]);
    ws2.emitBinary(encodeMsgpack([1, 1, null, { answer: 2 }]));
    await expect(okPromise).resolves.toEqual({ answer: 2 });
    expect(forwardedFrames).toHaveLength(0);

    // sendRequest rejects on [1, msgid, err, null] without forwarding to onBinaryFrame
    const errPromise = rpc.sendRequest('nvim_eval', ['bad()']);
    expect(ws2.sent).toHaveLength(2);
    expect(decodeMsgpack(ws2.sent[1])).toEqual([0, 2, 'nvim_eval', ['bad()']]);
    ws2.emitBinary(encodeMsgpack([1, 2, [0, 'eval failed'], null]));
    await expect(errPromise).rejects.toEqual([0, 'eval failed']);
    expect(forwardedFrames).toHaveLength(0);

    // Non-response frames (e.g. redraw notification) still reach onBinaryFrame
    const redrawBytes = encodeMsgpack([2, 'redraw', []]);
    ws2.emitBinary(redrawBytes);
    expect(forwardedFrames).toHaveLength(1);
    expect(decodeMsgpack(forwardedFrames[0])).toEqual([2, 'redraw', []]);

    // Pending in-flight request rejects when socket closes
    const inflight = rpc.sendRequest('nvim_get_mode', []);
    rpc.close();
    await expect(inflight).rejects.toThrow('WebSocket closed');
  });
});

test('silently reconnects on WebSocket drop and visibilitychange while preserving edits, undo, and :terminal', async ({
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

    // Create two unsaved edits without :w
    await page.keyboard.type('ounsaved_one', { delay: 10 });
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');

    await page.keyboard.type('ounsaved_two', { delay: 10 });
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');

    // Open a running :terminal split
    await page.keyboard.type(
      ":split | terminal sh -c 'echo e2e_term_ok; sleep 30'",
      { delay: 5 },
    );
    await page.keyboard.press('Enter');

    await waitForCanvasText(page, 'e2e_term_ok');

    // 1. Simulate network drop: block new connections briefly, sever active proxy sockets
    proxy.setAccepting(false);
    proxy.dropAllConnections();
    await page.waitForFunction(() => window.__webnvim?.isConnected() === false);

    // Restore network and verify silent automatic backoff reconnect
    proxy.setAccepting(true);
    await waitForEditorConnected(page, 5000);

    // Grid should contain both live terminal output and unsaved edit
    await waitForCanvasText(page, ['e2e_term_ok', 'unsaved_two']);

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
    await page.waitForFunction(() => window.__webnvim?.isConnected() === false);

    proxy.setAccepting(true);
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => 'visible',
      });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitForEditorConnected(page, 3000);

    // 3. Switch back to edited buffer and verify undo history works across reconnects
    await page.keyboard.type(':wincmd j', { delay: 10 });
    await page.keyboard.press('Enter');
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

    // Confirm file on disk remained untouched (unsaved)
    expect(fs.readFileSync(daemon.targetFile, 'utf8')).toBe('hello world\n');

    // 4. Reload the page and confirm session state persists across reload
    await page.reload();
    await waitForCanvasText(page, ['e2e_term_ok', 'unsaved_one']);
  } finally {
    await proxy.stop();
    await daemon.stop();
  }
});

test('/settings validates inputs, persists across reload and daemon restart, and applies font size to editor', async ({
  page,
}) => {
  const sharedTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'webnvim-settings-e2e-'));
  const sharedConfigPath = path.join(sharedTemp, 'config', 'settings.json');
  const altWorkspaceDir = path.join(sharedTemp, 'workspace');
  fs.mkdirSync(altWorkspaceDir, { recursive: true });

  const daemon1 = await startDaemon({ configPath: sharedConfigPath });
  try {
    // Record baseline grid dimensions at default 14px font size
    await openEditor(page, daemon1.url, {
      width: 1024,
      height: 700,
      focusCanvas: false,
    });
    const baseline = await page.evaluate(() => ({
      cols: window.__webnvim!.cols(),
      fontSize: window.__webnvim!.fontSize(),
      cellWidth: window.__webnvim!.cellWidth(),
    }));
    expect(baseline.fontSize).toBe(14);

    // Navigate to / then /settings via links (standalone settings route)
    await page.locator('#nav-sessions-link').click();
    await expect(page).toHaveURL(`${daemon1.url}/`);
    await page.locator('#nav-settings-link').click();
    await expect(page).toHaveURL(`${daemon1.url}/settings`);

    // Wait for server settings form inputs to enable after GET /api/settings
    const baseDirInput = page.locator('#setting-default-base-dir');
    const ttlInput = page.locator('#setting-ephemeral-ttl');
    const clipboardInput = page.locator('#setting-clipboard-sync');
    const fontFamilyInput = page.locator('#setting-font-family');
    const fontSizeInput = page.locator('#setting-font-size');
    const smoothScrollInput = page.locator('#setting-smooth-scroll');
    const cursorAnimInput = page.locator('#setting-cursor-animation');
    const localEchoInput = page.locator('#setting-local-echo');
    const localEchoUnderlineInput = page.locator('#setting-local-echo-underline');
    const saveBtn = page.locator('#save-settings-btn');
    const errorBanner = page.locator('#settings-error');
    const statusBanner = page.locator('#settings-status');

    await expect(baseDirInput).toBeEnabled();
    await expect(ttlInput).toHaveValue('1800');
    await expect(fontSizeInput).toHaveValue('14');

    // Verify touch-friendly minimum 44px target sizes
    for (const locator of [baseDirInput, ttlInput, fontSizeInput, saveBtn, page.locator('#nav-editor-link')]) {
      const box = await locator.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.height).toBeGreaterThanOrEqual(44);
    }

    const initialServerBaseDir = await baseDirInput.inputValue();

    // 1. Validation rejections block saving
    await ttlInput.fill('0');
    await saveBtn.click();
    await expect(errorBanner).toBeVisible();
    await expect(errorBanner).toContainText(/TTL|positive/i);
    await expect(statusBanner).toBeHidden();

    await ttlInput.fill('1800');
    await fontSizeInput.fill('4');
    await saveBtn.click();
    await expect(errorBanner).toBeVisible();
    await expect(errorBanner).toContainText(/Font size/i);

    await fontSizeInput.fill('14');
    await fontFamilyInput.fill('   ');
    await saveBtn.click();
    await expect(errorBanner).toBeVisible();
    await expect(errorBanner).toContainText(/Font family/i);

    await fontFamilyInput.fill('JetBrains Mono');
    await page.locator('#add-accessory-key-btn').click();
    await saveBtn.click();
    await expect(errorBanner).toBeVisible();
    await expect(errorBanner).toContainText(/Accessory key/i);

    // Fill the newly added accessory key row cleanly, then test server-side 400 validation
    const rows = page.locator('.accessory-key-row');
    const lastRow = rows.last();
    await lastRow.locator('.accessory-label-input').fill('Quit');
    await lastRow.locator('.accessory-keys-input').fill(':q<CR>');

    await baseDirInput.fill(path.join(sharedTemp, 'missing-workspace-dir'));
    await saveBtn.click();
    await expect(errorBanner).toBeVisible();
    await expect(errorBanner).toContainText(/does not exist/i);

    // Confirm failed saves left persisted server settings untouched
    const serverAfterReject = await page.evaluate(async () => {
      const res = await fetch('/api/settings');
      return (await res.json()) as { default_base_dir: string; ephemeral_ttl_secs: number };
    });
    expect(serverAfterReject.default_base_dir).toBe(initialServerBaseDir);
    expect(serverAfterReject.ephemeral_ttl_secs).toBe(1800);

    // 2. Save valid server-side and device-local settings
    await baseDirInput.fill(altWorkspaceDir);
    await ttlInput.fill('900');
    await clipboardInput.uncheck();
    await fontFamilyInput.fill('Fira Code');
    await fontSizeInput.fill('22');
    await smoothScrollInput.uncheck();
    await expect(cursorAnimInput).not.toBeChecked();
    await cursorAnimInput.check();
    await expect(localEchoInput).toBeChecked();
    await localEchoInput.uncheck();
    await expect(localEchoUnderlineInput).not.toBeChecked();
    await localEchoUnderlineInput.check();

    await saveBtn.click();
    await expect(errorBanner).toBeHidden();
    await expect(statusBanner).toBeVisible();
    await expect(statusBanner).toContainText('Settings saved.');

    // 3. Reload /settings directly and confirm both server & device settings persisted
    await page.reload();
    await expect(baseDirInput).toBeEnabled();
    await expect(baseDirInput).toHaveValue(altWorkspaceDir);
    await expect(ttlInput).toHaveValue('900');
    await expect(clipboardInput).not.toBeChecked();
    await expect(fontFamilyInput).toHaveValue('Fira Code');
    await expect(fontSizeInput).toHaveValue('22');
    await expect(smoothScrollInput).not.toBeChecked();
    await expect(cursorAnimInput).toBeChecked();
    await expect(localEchoInput).not.toBeChecked();
    await expect(localEchoUnderlineInput).toBeChecked();
    await expect(page.locator('.accessory-key-row').last().locator('.accessory-label-input')).toHaveValue('Quit');
    await expect(page.locator('.accessory-key-row').last().locator('.accessory-keys-input')).toHaveValue(':q<CR>');

    // 4. Navigate back to / Landing Page, open default session, and confirm updated font size applies to WebGL2 editor grid
    await page.locator('#nav-editor-link').click();
    await expect(page).toHaveURL(`${daemon1.url}/`);
    await page.locator('[data-session-id="default"] .session-open-btn').click();
    await expect(page).toHaveURL(`${daemon1.url}/s/default`);
    await waitForCanvasText(page, 'hello world', { row: 0 });

    const updated = await page.evaluate(() => ({
      cols: window.__webnvim!.cols(),
      fontSize: window.__webnvim!.fontSize(),
      cellWidth: window.__webnvim!.cellWidth(),
    }));
    expect(updated.fontSize).toBe(22);
    expect(updated.cellWidth).toBeGreaterThan(baseline.cellWidth);
    expect(updated.cols).toBeLessThan(baseline.cols);

    // Browser history back/forward works cleanly
    await page.goBack();
    await expect(page).toHaveURL(`${daemon1.url}/`);
    await page.goForward();
    await expect(page).toHaveURL(`${daemon1.url}/s/default`);
    await waitForEditorConnected(page);
  } finally {
    await daemon1.stop();
  }

  // 5. Start a fresh daemon against the same --config file and verify server settings survive restart
  const daemon2 = await startDaemon({ configPath: sharedConfigPath });
  try {
    await page.goto(`${daemon2.url}/settings`);
    await expect(page.locator('#setting-default-base-dir')).toBeEnabled();
    await expect(page.locator('#setting-default-base-dir')).toHaveValue(altWorkspaceDir);
    await expect(page.locator('#setting-ephemeral-ttl')).toHaveValue('900');
  } finally {
    await daemon2.stop();
    fs.rmSync(sharedTemp, { recursive: true, force: true });
  }
});

test('in-session Settings modal preserves WS/buffer/cursor, traps background inert, applies live settings, and /settings?session= returns to editor', async ({
  page,
}) => {
  const daemon = await startDaemon();
  try {
    let wsCount = 0;
    page.on('websocket', () => {
      wsCount += 1;
    });

    await openEditor(page, daemon.url, {
      width: 1024,
      height: 700,
      expectedText: 'hello world',
      expectedRow: 0,
    });
    expect(wsCount).toBe(1);

    // Create unsaved buffer content and place cursor at a known row/col
    await page.keyboard.type('omodified_in_session', { delay: 10 });
    await page.keyboard.press('Escape');
    await waitForCanvasText(page, 'modified_in_session', { row: 1 });
    await page.keyboard.type('05l', { delay: 10 });
    await page.waitForFunction(
      () => window.__webnvim?.cursorRow() === 1 && window.__webnvim?.cursorCol() === 5,
    );
    const colsBefore = await page.evaluate(() => window.__webnvim!.cols());

    // 1. Open in-session Settings modal via #nav-settings-link without leaving /s/default or tearing down WS
    await page.locator('#nav-settings-link').click();
    await expect(page).toHaveURL(`${daemon.url}/s/default`);

    const modal = page.locator('#editor-settings-modal');
    await expect(modal).toBeVisible();
    await expect(modal).toHaveAttribute('role', 'dialog');
    await expect(modal).toHaveAttribute('aria-modal', 'true');
    await expect(page.locator('#settings-form')).toBeVisible();
    await expect(page.locator('#setting-default-base-dir')).toBeEnabled();
    expect(wsCount).toBe(1);

    // Background controls are inert while modal is open
    await expect(page.locator('#editor-canvas')).toHaveJSProperty('inert', true);
    await expect(page.locator('#editor-input')).toHaveJSProperty('inert', true);
    await expect(page.locator('.editor-nav')).toHaveJSProperty('inert', true);
    await expect(page.locator('#editor-sheet-pill')).toHaveJSProperty('inert', true);

    // KeyboardController is paused while modal is open (typing keys does not leak to Neovim)
    await modal.focus();
    await page.keyboard.type('dd');
    expect(await page.evaluate(() => window.__webnvim!.getRowText(1))).toContain('modified_in_session');

    // Tab and Shift+Tab wrap focus within #editor-settings-modal
    await page.locator('#editor-settings-modal-close').focus();
    await page.keyboard.press('Shift+Tab');
    await expect(page.locator('#save-settings-btn')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.locator('#editor-settings-modal-close')).toBeFocused();

    // 2. Save device settings in modal and confirm live application without reload
    await page.locator('#setting-font-size').fill('20');
    await page.locator('#setting-smooth-scroll').uncheck();
    await page.locator('#setting-cursor-animation').check();
    await page.locator('#save-settings-btn').click();
    await expect(page.locator('#settings-status')).toContainText('Settings saved.');

    await page.waitForFunction(() => window.__webnvim?.fontSize() === 20);
    const liveAfterSave = await page.evaluate(() => ({
      cols: window.__webnvim!.cols(),
      anim: window.__webnvim!.animationState(),
    }));
    expect(liveAfterSave.cols).toBeLessThan(colsBefore);
    expect(liveAfterSave.anim.smoothScrollEnabled).toBe(false);
    expect(liveAfterSave.anim.cursorAnimationEnabled).toBe(true);

    // 3. Close via #editor-settings-modal-close -> restores inert=false, refocuses #editor-input, preserves WS/buffer/cursor
    await page.locator('#editor-settings-modal-close').click();
    await expect(modal).toBeHidden();
    await expect(page.locator('#editor-canvas')).toHaveJSProperty('inert', false);
    await expect(page.locator('#editor-input')).toHaveJSProperty('inert', false);
    await expect(page.locator('.editor-nav')).toHaveJSProperty('inert', false);
    await expect(page.locator('#editor-sheet-pill')).toHaveJSProperty('inert', false);
    await expect(page.locator('#editor-input')).toBeFocused();
    expect(wsCount).toBe(1);
    expect(await page.evaluate(() => window.__webnvim?.isConnected())).toBe(true);
    expect(await page.evaluate(() => window.__webnvim?.cursorRow())).toBe(1);
    expect(await page.evaluate(() => window.__webnvim?.cursorCol())).toBe(5);
    expect(await page.evaluate(() => window.__webnvim?.getRowText(1))).toContain('modified_in_session');

    // 4. Reopen, make unsaved change, dismiss via Escape -> unsaved value discarded and #editor-input refocused
    await page.locator('#nav-settings-link').click();
    await expect(modal).toBeVisible();
    await page.locator('#setting-font-size').fill('32');
    await page.keyboard.press('Escape');
    await expect(modal).toBeHidden();
    await expect(page.locator('#editor-input')).toBeFocused();
    expect(await page.evaluate(() => window.__webnvim?.fontSize())).toBe(20);

    // Reopen again -> form reflects saved 20 (not discarded 32), then dismiss via backdrop click
    await page.locator('#nav-settings-link').click();
    await expect(modal).toBeVisible();
    await expect(page.locator('#setting-font-size')).toHaveValue('20');
    await page.locator('#editor-settings-modal-backdrop').click({ position: { x: 5, y: 5 } });
    await expect(modal).toBeHidden();
    await expect(page.locator('#editor-input')).toBeFocused();

    // Editor still accepts keyboard input normally after modal cycles
    await page.keyboard.type('a_live', { delay: 10 });
    await page.keyboard.press('Escape');
    await waitForCanvasText(page, '_live', { row: 1 });

    // 5. Standalone /settings?session=default renders Back to Editor alongside Back to Sessions
    await page.goto(`${daemon.url}/settings?session=default`);
    await expect(page.locator('#settings-form')).toBeVisible();
    const backEditorLink = page.locator('#nav-back-editor-link');
    const backSessionsLink = page.locator('#nav-editor-link');
    await expect(backEditorLink).toBeVisible();
    await expect(backEditorLink).toHaveText('Back to Editor');
    await expect(backEditorLink).toHaveAttribute('href', '/s/default');
    await expect(backSessionsLink).toBeVisible();
    await expect(backSessionsLink).toHaveText('Back to Sessions');
    await expect(backSessionsLink).toHaveAttribute('href', '/');

    await backEditorLink.click();
    await expect(page).toHaveURL(`${daemon.url}/s/default`);
    await waitForEditorConnected(page);

    // Standalone /settings without ?session= omits Back to Editor
    await page.goto(`${daemon.url}/settings`);
    await expect(page.locator('#settings-form')).toBeVisible();
    await expect(page.locator('#nav-back-editor-link')).toHaveCount(0);
    await expect(page.locator('#nav-editor-link')).toBeVisible();
  } finally {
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

    await openEditor(page, daemon.url, {
      width: 1024,
      height: 700,
      expectedText: 'cursor_park',
    });

    await page.keyboard.type(`:luafile ${luaPath}`, { delay: 2 });
    await page.keyboard.press('Enter');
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

test('KeyboardController ignores interactive UI controls outside #editor-canvas and allows Enter nav to /settings', async ({
  page,
}) => {
  const daemon = await startDaemon();
  try {
    await openEditor(page, daemon.url, {
      width: 1024,
      height: 700,
      expectedText: 'hello world',
      expectedRow: 0,
      focusCanvas: false,
    });

    // Mount temporary interactive controls outside #editor-canvas and record keydown defaultPrevented
    await page.evaluate(() => {
      const overlay = document.createElement('div');
      overlay.id = 'test-ui-overlay';
      overlay.style.cssText = 'position:fixed;top:60px;left:12px;z-index:20;display:flex;gap:8px;background:#222;padding:8px;';

      const btn = document.createElement('button');
      btn.id = 'test-btn';
      btn.type = 'button';
      btn.textContent = 'TestBtn';
      (window as unknown as { __testBtnClicks: number }).__testBtnClicks = 0;
      btn.addEventListener('click', () => {
        (window as unknown as { __testBtnClicks: number }).__testBtnClicks += 1;
      });

      const input = document.createElement('input');
      input.id = 'test-input';
      input.type = 'text';

      const textarea = document.createElement('textarea');
      textarea.id = 'test-textarea';

      const select = document.createElement('select');
      select.id = 'test-select';
      select.innerHTML = '<option value="a">A</option><option value="b">B</option>';

      const ce = document.createElement('div');
      ce.id = 'test-contenteditable';
      ce.setAttribute('contenteditable', 'true');
      ce.tabIndex = 0;

      const roleBtn = document.createElement('div');
      roleBtn.id = 'test-role-btn';
      roleBtn.setAttribute('role', 'button');
      roleBtn.tabIndex = 0;
      roleBtn.textContent = 'RoleBtn';

      overlay.append(btn, input, textarea, select, ce, roleBtn);
      document.body.append(overlay);

      (window as unknown as { __preventedKeys: string[] }).__preventedKeys = [];
      window.addEventListener('keydown', (ev) => {
        if (ev.defaultPrevented && (ev.target as HTMLElement | null)?.closest('#test-ui-overlay')) {
          (window as unknown as { __preventedKeys: string[] }).__preventedKeys.push(
            `${(ev.target as HTMLElement).id}:${ev.key}`,
          );
        }
      });
    });

    // <button>: Enter and Space trigger click without preventDefault
    await page.locator('#test-btn').focus();
    await page.keyboard.press('Enter');
    await page.keyboard.press('Space');
    expect(await page.evaluate(() => (window as unknown as { __testBtnClicks: number }).__testBtnClicks)).toBe(2);

    // <input>: typing works normally
    await page.locator('#test-input').focus();
    await page.keyboard.type('ddi', { delay: 5 });
    await expect(page.locator('#test-input')).toHaveValue('ddi');

    // <textarea>: typing + Enter inserts newline
    await page.locator('#test-textarea').focus();
    await page.keyboard.type('ab', { delay: 5 });
    await page.keyboard.press('Enter');
    await page.keyboard.type('cd', { delay: 5 });
    await expect(page.locator('#test-textarea')).toHaveValue('ab\ncd');

    // <select>: keyboard keydown is not intercepted
    await page.locator('#test-select').focus();
    await page.keyboard.press('ArrowDown');

    // [contenteditable]: typing works normally
    await page.locator('#test-contenteditable').focus();
    await page.keyboard.type('ce', { delay: 5 });
    await expect(page.locator('#test-contenteditable')).toHaveText('ce');

    // [role="button"]: Enter and Space are not intercepted
    await page.locator('#test-role-btn').focus();
    await page.keyboard.press('Enter');
    await page.keyboard.press('Space');

    const prevented = await page.evaluate(
      () => (window as unknown as { __preventedKeys: string[] }).__preventedKeys,
    );
    expect(prevented).toEqual([]);

    // Confirm none of those keys leaked to Neovim
    expect(await page.evaluate(() => window.__webnvim?.getRowText(0))).toContain('hello world');

    await page.evaluate(() => {
      document.getElementById('test-ui-overlay')?.remove();
    });

    // Focus #editor-canvas at cell (0, 0) and confirm canvas input still reaches Neovim
    await page.locator('#editor-canvas').click({ position: { x: 2, y: 2 } });
    await page.keyboard.type('iZ', { delay: 10 });
    await page.keyboard.press('Escape');
    await waitForCanvasText(page, 'Zhello world', { row: 0 });

    // Focus #nav-settings-link and press Enter -> opens in-session Settings modal without navigating
    await page.locator('#nav-settings-link').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('#editor-settings-modal')).toBeVisible();
    await expect(page).toHaveURL(`${daemon.url}/s/default`);
    await expect(page.locator('#setting-default-base-dir')).toBeEnabled();

    // Pressing Escape dismisses the modal and refocuses #editor-input
    await page.keyboard.press('Escape');
    await expect(page.locator('#editor-settings-modal')).toBeHidden();
    await expect(page.locator('#editor-input')).toBeFocused();

    // Focus #nav-sessions-link and press Enter -> navigates to /, then Enter on #nav-settings-link -> /settings
    await page.locator('#nav-sessions-link').focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(`${daemon.url}/`);
    await page.locator('#nav-settings-link').focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(`${daemon.url}/settings`);
    await expect(page.locator('#setting-default-base-dir')).toBeEnabled();
  } finally {
    await daemon.stop();
  }
});

test('AppRouter same-route navigation skips teardown/remount and preserves WebSocket and editor state', async ({
  page,
}) => {
  const daemon = await startDaemon();
  try {
    let wsCount = 0;
    page.on('websocket', () => {
      wsCount += 1;
    });

    await openEditor(page, daemon.url, {
      width: 1024,
      height: 700,
      expectedText: 'hello world',
      expectedRow: 0,
    });
    expect(wsCount).toBe(1);

    // Make an unsaved edit and tag the active canvas DOM node
    await page.keyboard.type('ounsaved_keep', { delay: 10 });
    await page.keyboard.press('Escape');
    await waitForCanvasText(page, 'unsaved_keep', { row: 1 });

    await page.evaluate(() => {
      const canvas = document.getElementById('editor-canvas') as
        | (HTMLCanvasElement & { __sameInstance?: boolean })
        | null;
      if (canvas) canvas.__sameInstance = true;

      const link = document.createElement('a');
      link.id = 'test-same-route-link';
      link.href = '/s/default';
      link.dataset.link = 'true';
      link.textContent = 'Same Route';
      link.style.cssText = 'position:fixed;top:10px;left:12px;z-index:20;padding:8px;background:#333;color:#fff;';
      document.body.append(link);
    });

    await page.locator('#test-same-route-link').click();
    await page.waitForTimeout(150);

    expect(wsCount).toBe(1);
    const preserved = await page.evaluate(() => {
      const canvas = document.getElementById('editor-canvas') as
        | (HTMLCanvasElement & { __sameInstance?: boolean })
        | null;
      return {
        connected: window.__webnvim?.isConnected() ?? false,
        sameInstance: canvas?.__sameInstance === true,
        row1: window.__webnvim?.getRowText(1) ?? '',
      };
    });
    expect(preserved.connected).toBe(true);
    expect(preserved.sameInstance).toBe(true);
    expect(preserved.row1).toContain('unsaved_keep');

    // Navigate to / -> /settings and verify same-route click on /settings preserves unsaved form value
    await page.locator('#nav-sessions-link').click();
    await expect(page).toHaveURL(`${daemon.url}/`);
    await page.locator('#nav-settings-link').click();
    await expect(page).toHaveURL(`${daemon.url}/settings`);
    await expect(page.locator('#setting-default-base-dir')).toBeEnabled();

    await page.locator('#setting-font-size').fill('19');
    await page.evaluate(() => {
      const link = document.createElement('a');
      link.id = 'test-same-settings-link';
      link.href = '/settings';
      link.dataset.link = 'true';
      link.textContent = 'Same Settings';
      document.querySelector('.settings-header')?.append(link);
    });

    await page.locator('#test-same-settings-link').click();
    await page.waitForTimeout(100);
    await expect(page.locator('#setting-font-size')).toHaveValue('19');
  } finally {
    await daemon.stop();
  }
});

test('/settings recovers from GET /api/settings failure with retry and local device save, and guards concurrent submits', async ({
  page,
}) => {
  const daemon = await startDaemon();
  let releasePut = (): void => {};
  try {
    await page.setViewportSize({ width: 1024, height: 700 });

    let failServerGet = true;
    let putCount = 0;
    let putGate: Promise<void> | null = null;

    await page.route('**/api/settings', async (route) => {
      const method = route.request().method();
      if (method === 'GET' && failServerGet) {
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'simulated settings outage' }),
        });
        return;
      }
      if (method === 'PUT') {
        putCount += 1;
        if (putGate) {
          await putGate;
        }
      }
      await route.fallback();
    });

    await page.goto(`${daemon.url}/settings`);

    const errorBanner = page.locator('#settings-error');
    const statusBanner = page.locator('#settings-status');
    const baseDirInput = page.locator('#setting-default-base-dir');
    const ttlInput = page.locator('#setting-ephemeral-ttl');
    const fontSizeInput = page.locator('#setting-font-size');
    const clipboardInput = page.locator('#setting-clipboard-sync');
    const saveBtn = page.locator('#save-settings-btn');
    const retryBtn = page.getByRole('button', { name: /retry/i });

    // Error shown, server fields disabled, retry & save available
    await expect(errorBanner).toBeVisible();
    await expect(errorBanner).toContainText(/simulated settings outage|500|Failed/i);
    await expect(baseDirInput).toBeDisabled();
    await expect(ttlInput).toBeDisabled();
    await expect(retryBtn).toBeVisible();
    await expect(retryBtn).toBeEnabled();
    await expect(saveBtn).toBeEnabled();

    // Save local Device Settings without issuing PUT /api/settings
    await fontSizeInput.fill('20');
    await clipboardInput.uncheck();
    await saveBtn.click();

    await expect(statusBanner).toBeVisible();
    expect(putCount).toBe(0);

    const stored = await page.evaluate(() =>
      JSON.parse(window.localStorage.getItem('webnvim.device_settings.v1') ?? '{}'),
    );
    expect(stored.fontSize).toBe(20);
    expect(stored.clipboardSync).toBe(false);

    // Retry remains accessible and recovers Server Settings when backend comes back
    await expect(retryBtn).toBeVisible();
    failServerGet = false;
    await retryBtn.click();

    await expect(baseDirInput).toBeEnabled();
    await expect(ttlInput).toHaveValue('1800');
    await expect(errorBanner).toBeHidden();
    await expect(retryBtn).toBeHidden();

    // Concurrent submit guard: hold first PUT in flight while duplicate submits fire
    putGate = new Promise<void>((resolve) => {
      releasePut = resolve;
    });
    await ttlInput.fill('1200');
    const firstSave = saveBtn.click();
    await expect.poll(() => putCount).toBe(1);
    await expect(saveBtn).toBeDisabled();
    await page.evaluate(() => {
      const form = document.getElementById('settings-form') as HTMLFormElement | null;
      form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      form?.requestSubmit();
    });
    await ttlInput.press('Enter');
    expect(putCount).toBe(1);

    putGate = null;
    releasePut();
    await firstSave;

    await expect(statusBanner).toBeVisible();
    await expect(statusBanner).toContainText('Settings saved.');
    await expect(ttlInput).toHaveValue('1200');
    await expect(saveBtn).toBeEnabled();
    expect(putCount).toBe(1);

    // Subsequent submit after completion works normally
    await ttlInput.fill('1500');
    await saveBtn.click();
    await expect(statusBanner).toContainText('Settings saved.');
    await expect(ttlInput).toHaveValue('1500');
    expect(putCount).toBe(2);
  } finally {
    releasePut();
    await daemon.stop();
  }
});

test('RpcClient dispatches incoming RPC_NOTIFICATION and RPC_REQUEST and scopes async reply to socket', async () => {
  await withMockRpcEnv(async () => {
    const notifications: Array<{ method: string; params: unknown[] }> = [];
    const requests: Array<{ msgid: number; method: string; params: unknown[] }> = [];
    const redrawFrames: Uint8Array[] = [];
    let deferredReply: ((error: unknown, result: unknown) => void) | null = null;

    const rpc = new RpcClient({
      url: 'ws://127.0.0.1:9999/ws',
      autoReconnect: true,
      initialBackoffMs: 10,
      maxBackoffMs: 20,
      jitterRatio: 0,
      onBinaryFrame: (bytes) => redrawFrames.push(bytes),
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
    MockRpcWebSocket.instances[0].open();

    // 1. redraw notification goes to onBinaryFrame fast-path, not onNotification
    MockRpcWebSocket.instances[0].emitBinary(encodeMsgpack([2, 'redraw', []]));
    expect(redrawFrames).toHaveLength(1);
    expect(notifications).toHaveLength(0);

    // 2. custom notification goes to onNotification
    MockRpcWebSocket.instances[0].emitBinary(
      encodeMsgpack([2, NOTIFY_CLIPBOARD_SET, [{ register: '+', lines: ['hi', ''], regtype: 'V' }]]),
    );
    expect(notifications).toHaveLength(1);
    expect(notifications[0].method).toBe(NOTIFY_CLIPBOARD_SET);

    // 3. incoming RPC_REQUEST dispatches to onRequest and scoped reply writes [1, msgid, null, result]
    MockRpcWebSocket.instances[0].emitBinary(
      encodeMsgpack([0, 99, REQUEST_CLIPBOARD_GET, [{ register: '*' }]]),
    );
    expect(requests).toEqual([
      { msgid: 99, method: REQUEST_CLIPBOARD_GET, params: [{ register: '*' }] },
    ]);
    expect(MockRpcWebSocket.instances[0].sent).toHaveLength(1);
    const decodedResp = decodeMsgpack(MockRpcWebSocket.instances[0].sent[0]) as unknown[];
    expect(decodedResp).toEqual([1, 99, null, [['from-mock'], 'v']]);

    // 4. Reconnect race: async request on socket 0 resolves after socket drops and socket 1 connects
    MockRpcWebSocket.instances[0].emitBinary(
      encodeMsgpack([0, 100, REQUEST_CLIPBOARD_GET, [{ register: '+' }]]),
    );
    expect(deferredReply).not.toBeNull();

    MockRpcWebSocket.instances[0].drop();
    await expect.poll(() => MockRpcWebSocket.instances.length, { timeout: 1000 }).toBe(2);
    MockRpcWebSocket.instances[1].open();

    // Resolving the old socket's reply must NOT send a stale response onto socket 1
    deferredReply!(null, [['stale-clipboard'], 'v']);
    expect(MockRpcWebSocket.instances[0].sent).toHaveLength(1);
    expect(MockRpcWebSocket.instances[1].sent).toHaveLength(0);

    rpc.close();
  });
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
  const sentFrames: Uint8Array[] = [];
  class CaptureWebSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    binaryType = 'blob';
    readyState = CaptureWebSocket.OPEN;
    private listeners = new Map<string, Array<(ev: unknown) => void>>();
    addEventListener(type: string, cb: (ev: unknown) => void): void {
      const list = this.listeners.get(type) ?? [];
      list.push(cb);
      this.listeners.set(type, list);
      if (type === 'open') cb({});
    }
    send(data: Uint8Array): void {
      sentFrames.push(data);
    }
    close(): void {
      this.readyState = CaptureWebSocket.CLOSED;
    }
  }
  const origWs = globalThis.WebSocket;
  (globalThis as { WebSocket: unknown }).WebSocket = CaptureWebSocket;
  try {
    const rpc = new RpcClient({
      url: 'ws://127.0.0.1:9999/ws',
      onBinaryFrame: () => {},
      autoReconnect: false,
    });
    rpc.connect();
    void rpc.attachUi(80, 24).catch(() => {});
    rpc.sendInput('jj');
    rpc.sendMouseInput('left', 'press', 'C', 4, 3, 7);
    rpc.sendNotification('custom_notify', [{ ok: true }]);

    const { decode } = await import('@msgpack/msgpack');
    const attachReq = decode(sentFrames[0]) as unknown[];
    expect(attachReq[0]).toBe(0);
    expect(attachReq[2]).toBe('nvim_ui_attach');
    expect((attachReq[3] as unknown[])[2]).toEqual({
      ext_linegrid: true,
      ext_multigrid: true,
      rgb: true,
    });

    const inputNotif = decode(sentFrames[1]) as unknown[];
    expect(inputNotif).toEqual([2, 'nvim_input', ['jj']]);

    const mouseNotif = decode(sentFrames[2]) as unknown[];
    expect(mouseNotif).toEqual([2, 'nvim_input_mouse', ['left', 'press', 'C', 4, 3, 7]]);

    const customNotif = decode(sentFrames[3]) as unknown[];
    expect(customNotif).toEqual([2, 'custom_notify', [{ ok: true }]]);
    rpc.close();

    // Notifications sent while closed are ignored cleanly without throwing
    rpc.sendInput('x');
    rpc.sendMouseInput('left', 'release', '', 1, 0, 0);
    rpc.sendNotification('ignored', []);
    expect(sentFrames).toHaveLength(4);
  } finally {
    (globalThis as { WebSocket: unknown }).WebSocket = origWs;
  }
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

test('MouseController unit: coalesces pointermove drags to 1 per rAF, flushes before release, and avoids getBoundingClientRect hot-path reads', () => {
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
  let nextRafId = 1;
  const rafQueue = new Map<number, FrameRequestCallback>();
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    const id = nextRafId++;
    rafQueue.set(id, cb);
    return id;
  }) as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = ((id: number) => {
    rafQueue.delete(id);
  }) as typeof cancelAnimationFrame;

  const flushNextRaf = () => {
    const entries = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, cb] of entries) {
      cb(16);
    }
  };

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

    // 1. Burst pointermoves within one frame coalesce into 1 drag with latest coords
    dispatch('pointerdown', { clientX: 15, clientY: 25 });
    dispatch('pointermove', { clientX: 25, clientY: 45 });
    dispatch('pointermove', { clientX: 35, clientY: 65 });
    dispatch('pointermove', { clientX: 55, clientY: 105 });
    expect(events).toEqual([{ action: 'press', row: 1, col: 1 }]);
    expect(rafQueue.size).toBe(1);

    flushNextRaf();
    expect(events).toEqual([
      { action: 'press', row: 1, col: 1 },
      { action: 'drag', row: 5, col: 5 },
    ]);

    // 2. Moving away and back to lastSent cell before rAF fires emits 0 redundant drag RPCs
    dispatch('pointermove', { clientX: 75, clientY: 145 });
    dispatch('pointermove', { clientX: 55, clientY: 105 });
    flushNextRaf();
    expect(events).toHaveLength(2);

    // 3. pointerup flushes pending drag immediately BEFORE release and cancels rAF
    dispatch('pointermove', { clientX: 85, clientY: 165 });
    expect(rafQueue.size).toBe(1);
    dispatch('pointerup', { clientX: 95, clientY: 185 });
    expect(rafQueue.size).toBe(0);
    expect(events.slice(2)).toEqual([
      { action: 'drag', row: 8, col: 8 },
      { action: 'release', row: 9, col: 9 },
    ]);

    // 4. Wheel event also avoids getBoundingClientRect()
    dispatch('wheel', { clientX: 25, clientY: 45, deltaY: 60, deltaMode: 0 });
    expect(events[4]).toEqual({ action: 'down', row: 2, col: 2 });
    expect(rectCalls).toBe(0);

    // 5. invalidate() + rectLeft update refreshes on next read
    rectLeft = 10;
    cache.invalidate();
    expect(cache.toCanvasPx(35, 45)).toEqual({ xPx: 25, yPx: 45 });
    expect(rectCalls).toBe(1);

    // 6. dispose() cancels pending drag rAF cleanly
    dispatch('pointerdown', { clientX: 15, clientY: 25 });
    dispatch('pointermove', { clientX: 45, clientY: 85 });
    expect(rafQueue.size).toBe(1);
    controller.dispose();
    expect(rafQueue.size).toBe(0);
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

test('bidirectional OS clipboard sync for + and * registers gated by /settings clipboardSync', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const daemon = await startDaemon();

  try {
    await openEditor(page, daemon.url, {
      width: 1024,
      height: 700,
      expectedText: 'hello world',
      expectedRow: 0,
    });

    // 1. Enabled by default: yank to + writes browser OS clipboard
    await page.keyboard.type('"+yy', { delay: 15 });
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()), { timeout: 5000 })
      .toBe('hello world\n');

    // 2. Enabled: paste from + reads browser OS clipboard
    await page.evaluate(() => navigator.clipboard.writeText('from browser plus\n'));
    await page.keyboard.type('"+p', { delay: 15 });
    await expect.poll(() => hasCanvasText(page, 'from browser plus'), { timeout: 5000 }).toBe(true);

    // 3. Enabled: yank to * writes browser OS clipboard, paste from * reads it
    await page.keyboard.type('gg0"*yiw', { delay: 15 });
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()), { timeout: 5000 })
      .toBe('hello');

    await page.evaluate(() => navigator.clipboard.writeText('star_from_os'));
    await page.keyboard.type('G"*p', { delay: 15 });
    await expect.poll(() => hasCanvasText(page, 'star_from_os'), { timeout: 5000 }).toBe(true);

    // 4. Disable clipboardSync via in-session Settings modal (no navigation or disconnect)
    await page.locator('#nav-settings-link').click();
    await expect(page.locator('#editor-settings-modal')).toBeVisible();
    await expect(page).toHaveURL(`${daemon.url}/s/default`);
    await expect(page.locator('#setting-default-base-dir')).toBeEnabled();

    const clipboardToggle = page.locator('#setting-clipboard-sync');
    await expect(clipboardToggle).toBeChecked();
    await clipboardToggle.uncheck();
    await page.locator('#save-settings-btn').click();
    await expect(page.locator('#settings-status')).toContainText('Settings saved.');

    await page.locator('#editor-settings-modal-close').click();
    await expect(page.locator('#editor-settings-modal')).toBeHidden();
    await expect(page.locator('#editor-input')).toBeFocused();
    await expect.poll(() => page.evaluate(() => window.__webnvim?.isConnected() ?? false)).toBe(true);
    await waitForCanvasText(page, 'hello world', { row: 0 });

    // 5. Disabled: Neovim yanks cannot overwrite browser clipboard, and pastes cannot read it
    await page.evaluate(() => navigator.clipboard.writeText('PROTECTED_CLIPBOARD_DATA'));
    await page.locator('#editor-canvas').click();
    await page.keyboard.type('gg"+yy"*yy', { delay: 15 });
    await page.keyboard.type('"+p"*p', { delay: 15 });

    // Confirm editor stayed responsive and processed subsequent edits
    await page.keyboard.type('oafter_disabled', { delay: 15 });
    await page.keyboard.press('Escape');
    await expect.poll(() => hasCanvasText(page, 'after_disabled'), { timeout: 5000 }).toBe(true);

    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      'PROTECTED_CLIPBOARD_DATA',
    );
    expect(await hasCanvasText(page, 'PROTECTED_CLIPBOARD_DATA')).toBe(false);
  } finally {
    await daemon.stop();
  }
});

test('/ landing page manages session CRUD, /s/:id routing, and links to /f/ and /settings', async ({
  page,
}) => {
  const daemon = await startDaemon();
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webnvim-proj-e2e-'));
  const projectFile = path.join(projectDir, 'readme.txt');
  fs.writeFileSync(projectFile, 'second session content\n', 'utf8');

  try {
    await page.setViewportSize({ width: 1024, height: 700 });
    await page.goto(daemon.url);

    // Landing page displays navigation links to /f/ and /settings and the initial default session
    const filesLink = page.locator('#nav-files-link');
    const settingsLink = page.locator('#nav-settings-link');
    await expect(filesLink).toHaveAttribute('href', '/f/');
    await expect(settingsLink).toHaveAttribute('href', '/settings');

    const defaultCard = page.locator('[data-session-id="default"]');
    await expect(defaultCard).toBeVisible();
    await expect(defaultCard.locator('.session-cwd')).toContainText(daemon.workdir);
    await expect(defaultCard.locator('.session-last-active')).not.toBeEmpty();

    // Verify touch-friendly >= 44px controls
    for (const locator of [
      filesLink,
      settingsLink,
      page.locator('#new-session-title'),
      page.locator('#new-session-cwd'),
      page.locator('#create-session-btn'),
      defaultCard.locator('.session-open-btn'),
      defaultCard.locator('.session-rename-btn'),
      defaultCard.locator('.session-pin-btn'),
      defaultCard.locator('.session-kill-btn'),
    ]) {
      const box = await locator.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.height).toBeGreaterThanOrEqual(44);
    }

    // Invalid cwd shows error banner and does not create a session
    await page.locator('#new-session-title').fill('Broken');
    await page.locator('#new-session-cwd').fill(path.join(projectDir, 'missing-dir'));
    await page.locator('#create-session-btn').click();
    await expect(page.locator('#landing-error')).toBeVisible();

    // Create a valid session in projectDir opening projectFile
    await page.locator('#new-session-title').fill('Docs Session');
    await page.locator('#new-session-cwd').fill(projectDir);
    await page.locator('#new-session-file').fill(projectFile);
    await page.locator('#create-session-btn').click();
    await expect(page.locator('#landing-error')).toBeHidden();

    const createdCard = page.locator('.session-card', { hasText: 'Docs Session' });
    await expect(createdCard).toBeVisible();
    const createdId = await createdCard.getAttribute('data-session-id');
    expect(createdId).toBeTruthy();
    expect(createdId).not.toBe('default');

    // Open created session at /s/:id and confirm it runs an isolated Neovim instance
    await createdCard.locator('.session-open-btn').click();
    await expect(page).toHaveURL(`${daemon.url}/s/${createdId}`);
    await waitForCanvasText(page, 'second session content', { row: 0 });

    // Return to Landing Page via editor Sessions link
    await page.locator('#nav-sessions-link').click();
    await expect(page).toHaveURL(`${daemon.url}/`);

    // Rename and Pin the created session, then reload to verify persistence
    const cardAfterReturn = page.locator(`[data-session-id="${createdId}"]`);
    await cardAfterReturn.locator('.session-rename-btn').click();
    await cardAfterReturn.locator('.session-rename-input').fill('Pinned Docs');
    await cardAfterReturn.locator('.session-rename-save-btn').click();
    await expect(cardAfterReturn.locator('.session-title')).toContainText('Pinned Docs');

    await cardAfterReturn.locator('.session-pin-btn').click();
    await expect(cardAfterReturn.locator('.session-pin-badge')).toContainText(/Pinned/i);

    await page.reload();
    const cardAfterReload = page.locator(`[data-session-id="${createdId}"]`);
    await expect(cardAfterReload.locator('.session-title')).toContainText('Pinned Docs');
    await expect(cardAfterReload.locator('.session-pin-badge')).toContainText(/Pinned/i);

    // Kill the session and confirm /s/:id renders a clear missing-session error with link back to /
    await cardAfterReload.locator('.session-kill-btn').click();
    await expect(page.locator(`[data-session-id="${createdId}"]`)).toHaveCount(0);

    await page.goto(`${daemon.url}/s/${createdId}`);
    await expect(page.locator('#session-error')).toBeVisible();
    await page.locator('#session-error-home-link').click();
    await expect(page).toHaveURL(`${daemon.url}/`);
  } finally {
    await daemon.stop();
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
});

test('TTL reaps clean ephemeral sessions while preserving dirty and pinned sessions on /', async ({
  page,
}) => {
  const daemon = await startDaemon();
  try {
    await page.setViewportSize({ width: 1024, height: 700 });
    await page.goto(daemon.url);

    // Create clean ephemeral, dirty ephemeral, and pinned sessions
    await page.locator('#new-session-title').fill('Ephemeral Clean');
    await page.locator('#create-session-btn').click();
    const cleanCard = page.locator('.session-card', { hasText: 'Ephemeral Clean' });
    await expect(cleanCard).toBeVisible();
    const cleanId = (await cleanCard.getAttribute('data-session-id'))!;

    await page.locator('#new-session-title').fill('Ephemeral Dirty');
    await page.locator('#create-session-btn').click();
    const dirtyCard = page.locator('.session-card', { hasText: 'Ephemeral Dirty' });
    await expect(dirtyCard).toBeVisible();
    const dirtyId = (await dirtyCard.getAttribute('data-session-id'))!;

    await page.locator('#new-session-title').fill('Pinned Survivor');
    await page.locator('#new-session-pinned').check();
    await page.locator('#create-session-btn').click();
    const pinnedCard = page.locator('.session-card', { hasText: 'Pinned Survivor' });
    await expect(pinnedCard).toBeVisible();
    const pinnedId = (await pinnedCard.getAttribute('data-session-id'))!;

    // Edit dirty session without saving, then navigate back to /
    await dirtyCard.locator('.session-open-btn').click();
    await expect(page).toHaveURL(`${daemon.url}/s/${dirtyId}`);
    await waitForEditorConnected(page);
    await page.locator('#editor-canvas').click();
    await page.keyboard.type('iunsaved_buffer_marker', { delay: 10 });
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');

    await page.locator('#nav-sessions-link').click();
    await expect(page).toHaveURL(`${daemon.url}/`);

    // Configure ephemeral_ttl_secs = 1 via /settings UI
    await page.locator('#nav-settings-link').click();
    await expect(page).toHaveURL(`${daemon.url}/settings`);
    await expect(page.locator('#setting-ephemeral-ttl')).toBeEnabled();
    await page.locator('#setting-ephemeral-ttl').fill('1');
    await page.locator('#save-settings-btn').click();
    await expect(page.locator('#settings-status')).toContainText('Settings saved.');

    await page.locator('#nav-editor-link').click();
    await expect(page).toHaveURL(`${daemon.url}/`);

    // Wait for TTL reaping cycle to remove clean ephemeral sessions while keeping dirty and pinned
    await expect(page.locator(`[data-session-id="${cleanId}"]`)).toHaveCount(0, {
      timeout: 10_000,
    });
    const survivingDirty = page.locator(`[data-session-id="${dirtyId}"]`);
    await expect(survivingDirty).toBeVisible();
    await expect(survivingDirty.locator('.session-dirty-badge')).toBeVisible();
    await expect(page.locator(`[data-session-id="${pinnedId}"]`)).toBeVisible();
  } finally {
    await daemon.stop();
  }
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
    FLOAT: 0x1406,
    TEXTURE_2D: 0x0de1,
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
  expect(createdVaos).toHaveLength(4);
  expect(createdBuffers).toHaveLength(4);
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
  expect(deletedVaos).toHaveLength(4);
  expect(deletedBuffers).toHaveLength(4);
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

test('mountEditorView aborts before allocating WebSocket, WebGL2, or listeners when unmounted during initWasm', async ({
  page,
}) => {
  const daemon = await startDaemon();
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const wsUrls: string[] = [];

  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  });
  page.on('websocket', (ws) => wsUrls.push(ws.url()));

  await page.addInitScript(() => {
    const metrics = {
      keydownAdded: 0,
      webgl2Calls: 0,
      wsCreated: 0,
    };
    (window as unknown as { __testRaceMetrics: typeof metrics }).__testRaceMetrics = metrics;

    const origAddEventListener = window.addEventListener.bind(window) as (
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | AddEventListenerOptions,
    ) => void;
    window.addEventListener = ((
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | AddEventListenerOptions,
    ) => {
      if (type === 'keydown') {
        metrics.keydownAdded += 1;
      }
      return origAddEventListener(type, listener, options);
    }) as typeof window.addEventListener;

    const origGetContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (
      this: HTMLCanvasElement,
      contextId: string,
      ...args: unknown[]
    ) {
      if (contextId === 'webgl2') {
        metrics.webgl2Calls += 1;
      }
      return origGetContext.apply(this, [contextId, ...args] as Parameters<typeof origGetContext>);
    } as typeof HTMLCanvasElement.prototype.getContext;

    const OrigWebSocket = window.WebSocket;
    window.WebSocket = class extends OrigWebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        metrics.wsCreated += 1;
        super(url, protocols);
      }
    };
  });

  let releaseWasm!: () => Promise<void>;
  const wasmRequested = new Promise<void>((resolve) => {
    void page.route('**/*.wasm', async (route) => {
      resolve();
      await new Promise<void>((unblock) => {
        releaseWasm = async () => {
          const response = await route.fetch();
          await route.fulfill({ response });
          unblock();
        };
      });
    });
  });

  try {
    await page.setViewportSize({ width: 1024, height: 700 });
    await page.goto(`${daemon.url}/s/default`, { waitUntil: 'commit' });

    await page.locator('#nav-sessions-link').waitFor({ state: 'visible' });
    await wasmRequested;

    // Navigate away to / while initWasm() is still in flight
    await page.locator('#nav-sessions-link').click();
    await expect(page).toHaveURL(`${daemon.url}/`);
    await expect(page.locator('#create-session-form')).toBeVisible();

    // Unblock WASM fetch so the superseded mountEditorView resumes after await initWasm()
    await releaseWasm();
    await page.waitForTimeout(200);

    const raceState = await page.evaluate(() => ({
      metrics: (
        window as unknown as {
          __testRaceMetrics: { keydownAdded: number; webgl2Calls: number; wsCreated: number };
        }
      ).__testRaceMetrics,
      hasDebugApi: window.__webnvim !== undefined,
    }));

    expect(wsUrls).toEqual([]);
    expect(raceState.metrics.wsCreated).toBe(0);
    expect(raceState.metrics.keydownAdded).toBe(0);
    expect(raceState.metrics.webgl2Calls).toBe(0);
    expect(raceState.hasDebugApi).toBe(false);
    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);

    // Open default session from / -> mounts and connects normally
    await page.locator('[data-session-id="default"] .session-open-btn').click();
    await expect(page).toHaveURL(`${daemon.url}/s/default`);
    await waitForCanvasText(page, 'hello world', { row: 0 });
  } finally {
    await daemon.stop();
  }
});

test('repeated / <-> /s/:id navigation disposes WebGL2 and WASM resources cleanly without leaks or context loss', async ({
  page,
}) => {
  const daemon = await startDaemon();
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];

  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  });

  await page.addInitScript(() => {
    const programs = new Set<WebGLProgram>();
    const vaos = new Set<WebGLVertexArrayObject>();
    const buffers = new Set<WebGLBuffer>();
    const textures = new Set<WebGLTexture>();
    const activeRafs = new Set<number>();
    let totalDeletedPrograms = 0;
    let contextLostCount = 0;
    let drawAfterDisposeCount = 0;
    let rafNotCancelledBeforeDelete = 0;
    let wasmMemory: WebAssembly.Memory | null = null;

    const origCreateProgram = WebGL2RenderingContext.prototype.createProgram;
    WebGL2RenderingContext.prototype.createProgram = function () {
      const p = origCreateProgram.call(this);
      if (p) programs.add(p);
      return p;
    };
    const origDeleteProgram = WebGL2RenderingContext.prototype.deleteProgram;
    WebGL2RenderingContext.prototype.deleteProgram = function (p) {
      if (p) {
        if (activeRafs.size > 0) {
          rafNotCancelledBeforeDelete += 1;
        }
        programs.delete(p);
        totalDeletedPrograms += 1;
      }
      return origDeleteProgram.call(this, p);
    };

    const origCreateVao = WebGL2RenderingContext.prototype.createVertexArray;
    WebGL2RenderingContext.prototype.createVertexArray = function () {
      const v = origCreateVao.call(this);
      if (v) vaos.add(v);
      return v;
    };
    const origDeleteVao = WebGL2RenderingContext.prototype.deleteVertexArray;
    WebGL2RenderingContext.prototype.deleteVertexArray = function (v) {
      if (v) vaos.delete(v);
      return origDeleteVao.call(this, v);
    };

    const origCreateBuffer = WebGL2RenderingContext.prototype.createBuffer;
    WebGL2RenderingContext.prototype.createBuffer = function () {
      const b = origCreateBuffer.call(this);
      if (b) buffers.add(b);
      return b;
    };
    const origDeleteBuffer = WebGL2RenderingContext.prototype.deleteBuffer;
    WebGL2RenderingContext.prototype.deleteBuffer = function (b) {
      if (b) buffers.delete(b);
      return origDeleteBuffer.call(this, b);
    };

    const origCreateTexture = WebGL2RenderingContext.prototype.createTexture;
    WebGL2RenderingContext.prototype.createTexture = function () {
      const t = origCreateTexture.call(this);
      if (t) textures.add(t);
      return t;
    };
    const origDeleteTexture = WebGL2RenderingContext.prototype.deleteTexture;
    WebGL2RenderingContext.prototype.deleteTexture = function (t) {
      if (t) textures.delete(t);
      return origDeleteTexture.call(this, t);
    };

    const origClear = WebGL2RenderingContext.prototype.clear;
    WebGL2RenderingContext.prototype.clear = function (mask) {
      if (programs.size === 0) {
        drawAfterDisposeCount += 1;
      }
      return origClear.call(this, mask);
    };

    const origRaf = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (cb) => {
      const id = origRaf((ts) => {
        activeRafs.delete(id);
        cb(ts);
      });
      activeRafs.add(id);
      return id;
    };

    const origCancelRaf = window.cancelAnimationFrame.bind(window);
    window.cancelAnimationFrame = (id) => {
      activeRafs.delete(id);
      return origCancelRaf(id);
    };

    window.addEventListener(
      'webglcontextlost',
      () => {
        contextLostCount += 1;
      },
      true,
    );

    const origInstantiateStreaming = WebAssembly.instantiateStreaming;
    if (origInstantiateStreaming) {
      WebAssembly.instantiateStreaming = async (source, importObject) => {
        const res = await origInstantiateStreaming.call(WebAssembly, source, importObject);
        const mem = res.instance.exports.memory;
        if (mem instanceof WebAssembly.Memory) wasmMemory = mem;
        return res;
      };
    }
    const origInstantiate = WebAssembly.instantiate;
    WebAssembly.instantiate = (async (
      source: BufferSource | WebAssembly.Module,
      importObject?: WebAssembly.Imports,
    ) => {
      const res = await origInstantiate.call(WebAssembly, source as BufferSource, importObject);
      const instance = (
        typeof res === 'object' && res !== null && 'instance' in res
          ? (res as { instance: WebAssembly.Instance }).instance
          : res
      ) as WebAssembly.Instance;
      const mem = instance.exports.memory;
      if (mem instanceof WebAssembly.Memory) wasmMemory = mem;
      return res;
    }) as typeof WebAssembly.instantiate;

    (
      window as unknown as {
        __resourceStats: () => {
          livePrograms: number;
          liveVaos: number;
          liveBuffers: number;
          liveTextures: number;
          totalDeletedPrograms: number;
          contextLostCount: number;
          drawAfterDisposeCount: number;
          rafNotCancelledBeforeDelete: number;
          wasmBytes: number;
        };
      }
    ).__resourceStats = () => ({
      livePrograms: programs.size,
      liveVaos: vaos.size,
      liveBuffers: buffers.size,
      liveTextures: textures.size,
      totalDeletedPrograms,
      contextLostCount,
      drawAfterDisposeCount,
      rafNotCancelledBeforeDelete,
      wasmBytes: wasmMemory ? wasmMemory.buffer.byteLength : 0,
    });
  });

  try {
    await openEditor(page, daemon.url, {
      width: 1024,
      height: 700,
      expectedText: 'hello world',
      expectedRow: 0,
      focusCanvas: false,
    });

    let baselineWasmBytes = 0;

    for (let round = 1; round <= 10; round += 1) {
      // Queue a resize/RAF right before unmounting on round 1 to verify cancelAnimationFrame ordering
      if (round === 1) {
        await page.setViewportSize({ width: 900, height: 650 });
      }
      await page.locator('#nav-sessions-link').click();
      await expect(page).toHaveURL(`${daemon.url}/`);
      await page.locator('#create-session-form').waitFor({ state: 'visible' });

      const statsOnSettings = await page.evaluate(() =>
        (
          window as unknown as {
            __resourceStats: () => {
              livePrograms: number;
              liveVaos: number;
              liveBuffers: number;
              liveTextures: number;
              totalDeletedPrograms: number;
              contextLostCount: number;
              drawAfterDisposeCount: number;
              rafNotCancelledBeforeDelete: number;
              wasmBytes: number;
            };
          }
        ).__resourceStats(),
      );

      expect(await page.evaluate(() => window.__webnvim === undefined)).toBe(true);
      expect(statsOnSettings.livePrograms).toBe(0);
      expect(statsOnSettings.liveVaos).toBe(0);
      expect(statsOnSettings.liveBuffers).toBe(0);
      expect(statsOnSettings.liveTextures).toBe(0);
      expect(statsOnSettings.totalDeletedPrograms).toBe(round * 6);
      expect(statsOnSettings.contextLostCount).toBe(0);
      expect(statsOnSettings.drawAfterDisposeCount).toBe(0);
      expect(statsOnSettings.rafNotCancelledBeforeDelete).toBe(0);

      if (round === 2) {
        baselineWasmBytes = statsOnSettings.wasmBytes;
      } else if (round === 10) {
        expect(baselineWasmBytes).toBeGreaterThan(0);
        expect(statsOnSettings.wasmBytes).toBeLessThanOrEqual(baselineWasmBytes);
      }

      await page.locator('[data-session-id="default"] .session-open-btn').click();
      await expect(page).toHaveURL(`${daemon.url}/s/default`);
      await waitForCanvasText(page, 'hello world', { row: 0 });
    }

    // Verify WebGL2 rendering and Neovim editing remain functional after 10 round-trips
    await page.locator('#editor-canvas').click({ position: { x: 2, y: 2 } });
    await page.keyboard.type('iroundtrip_ok ', { delay: 10 });
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');
    await waitForCanvasText(page, 'roundtrip_ok hello world', { row: 0 });

    const renderStats = await sampleCanvasUniqueColors(page, { width: 400, height: 200 });

    expect(renderStats.glError).toBe(0);
    expect(renderStats.uniqueColors).toBeGreaterThanOrEqual(2);
    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  } finally {
    await daemon.stop();
  }
});

test('serves valid PWA manifest, icons, iOS standalone metadata, and safe-area layout across viewports', async ({
  page,
}) => {
  const daemon = await startDaemon();
  try {
    // 1. Verify /manifest.webmanifest HTTP response and schema
    const manifestResp = await page.request.get(`${daemon.url}/manifest.webmanifest`);
    expect(manifestResp.status()).toBe(200);
    expect(manifestResp.headers()['content-type'] ?? '').toContain('application/manifest+json');
    const manifest = (await manifestResp.json()) as {
      name: string;
      short_name: string;
      start_url: string;
      scope: string;
      display: string;
      background_color: string;
      theme_color: string;
      icons: Array<{ src: string; sizes: string; type: string }>;
    };
    expect(manifest.name).toBe('webnvim');
    expect(manifest.short_name).toBe('webnvim');
    expect(manifest.start_url).toBe('/');
    expect(manifest.scope).toBe('/');
    expect(manifest.display).toBe('standalone');
    expect(manifest.background_color).toBeTruthy();
    expect(manifest.theme_color).toBeTruthy();
    expect(manifest.icons.some((i) => i.sizes === '192x192' && i.type === 'image/png')).toBe(true);
    expect(manifest.icons.some((i) => i.sizes === '512x512' && i.type === 'image/png')).toBe(true);

    // 2. Verify all manifest icons are served with image/* Content-Type
    for (const icon of manifest.icons) {
      const iconResp = await page.request.get(`${daemon.url}${icon.src}`);
      expect(iconResp.status(), `icon ${icon.src}`).toBe(200);
      expect(iconResp.headers()['content-type'] ?? '').toMatch(/^image\//);
      const body = await iconResp.body();
      expect(body.length).toBeGreaterThan(0);
    }

    // 3. Verify iOS standalone metadata and icon/manifest links in <head>
    await openEditor(page, daemon.url, { focusCanvas: false });

    const headMeta = await page.evaluate(() => {
      const meta = (name: string): string | null =>
        document.querySelector(`meta[name="${name}"]`)?.getAttribute('content') ?? null;
      const link = (rel: string): string | null =>
        document.querySelector(`link[rel="${rel}"]`)?.getAttribute('href') ?? null;
      const cssRulesText = Array.from(document.styleSheets)
        .flatMap((sheet) => {
          try {
            return Array.from(sheet.cssRules).map((r) => r.cssText);
          } catch {
            return [];
          }
        })
        .join('\n');

      return {
        viewport: meta('viewport'),
        capable: meta('apple-mobile-web-app-capable'),
        statusBar: meta('apple-mobile-web-app-status-bar-style'),
        appTitle: meta('apple-mobile-web-app-title'),
        themeColor: meta('theme-color'),
        manifestHref: link('manifest'),
        appleTouchIconHref: link('apple-touch-icon'),
        cssRulesText,
      };
    });

    expect(headMeta.viewport).toContain('viewport-fit=cover');
    expect(headMeta.capable).toBe('yes');
    expect(headMeta.statusBar).toBeTruthy();
    expect(headMeta.appTitle).toBe('webnvim');
    expect(headMeta.themeColor).toBe('#1e1e2e');
    expect(headMeta.manifestHref).toBe('/manifest.webmanifest');
    expect(headMeta.appleTouchIconHref).toBeTruthy();

    const appleIconResp = await page.request.get(`${daemon.url}${headMeta.appleTouchIconHref}`);
    expect(appleIconResp.status()).toBe(200);
    expect(appleIconResp.headers()['content-type'] ?? '').toMatch(/^image\//);

    // 4. Verify 100dvh, overscroll-behavior: none, and env(safe-area-inset-*) CSS declarations
    expect(headMeta.cssRulesText).toContain('100dvh');
    expect(headMeta.cssRulesText).toContain('overscroll-behavior: none');
    expect(headMeta.cssRulesText).toContain('env(safe-area-inset-top');
    expect(headMeta.cssRulesText).toContain('env(safe-area-inset-right');
    expect(headMeta.cssRulesText).toContain('env(safe-area-inset-bottom');
    expect(headMeta.cssRulesText).toContain('env(safe-area-inset-left');

    // 5. Verify zero overflow & safe bounds on iPhone 17, Pixel Fold 11 (folded/unfolded), iPad Air, Desktop
    const viewports = [
      { name: 'iPhone 17', width: 393, height: 852 },
      { name: 'Pixel Fold 11 folded', width: 373, height: 836 },
      { name: 'Pixel Fold 11 unfolded', width: 841, height: 701 },
      { name: 'iPad Air', width: 820, height: 1180 },
      { name: 'Desktop Chrome', width: 1280, height: 800 },
    ];

    for (const vp of viewports) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.waitForTimeout(50);

      const editorLayout = await page.evaluate(() => {
        const docEl = document.documentElement;
        const canvas = document.getElementById('editor-canvas')?.getBoundingClientRect();
        const settingsLink = document.getElementById('nav-settings-link')?.getBoundingClientRect();
        return {
          scrollWidth: docEl.scrollWidth,
          scrollHeight: docEl.scrollHeight,
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          docOverscroll: getComputedStyle(docEl).overscrollBehavior,
          bodyOverscroll: getComputedStyle(document.body).overscrollBehavior,
          canvasRight: canvas?.right ?? 0,
          canvasBottom: canvas?.bottom ?? 0,
          settingsRight: settingsLink?.right ?? 0,
          settingsTop: settingsLink?.top ?? -1,
        };
      });

      expect(editorLayout.scrollWidth, `${vp.name} editor scrollWidth`).toBeLessThanOrEqual(
        editorLayout.innerWidth,
      );
      expect(editorLayout.scrollHeight, `${vp.name} editor scrollHeight`).toBeLessThanOrEqual(
        editorLayout.innerHeight,
      );
      expect(editorLayout.docOverscroll).toBe('none');
      expect(editorLayout.bodyOverscroll).toBe('none');
      expect(editorLayout.canvasRight).toBeLessThanOrEqual(vp.width);
      expect(editorLayout.canvasBottom).toBeLessThanOrEqual(vp.height);
      expect(editorLayout.settingsTop).toBeGreaterThanOrEqual(0);
      expect(editorLayout.settingsRight).toBeLessThanOrEqual(vp.width);

      if (vp.name === 'iPhone 17' || vp.name === 'Pixel Fold 11 folded') {
        await expect(page.locator('.editor-nav')).toBeHidden();
        await assertMinTouchHeight(page.locator('#editor-sheet-pill'));
      } else if (vp.name === 'Pixel Fold 11 unfolded' || vp.name === 'iPad Air') {
        await expect(page.locator('.editor-shell')).toHaveAttribute('data-device-mode', 'tablet');
        await assertMinTouchHeight(page.locator('.editor-nav-link'));
      } else if (vp.name === 'Desktop Chrome') {
        await expect(page.locator('.editor-shell')).toHaveAttribute('data-device-mode', 'desktop');
        const navMetrics = await page.evaluate(() => {
          const nav = document.querySelector('.editor-nav') as HTMLElement;
          const links = Array.from(document.querySelectorAll('.editor-nav-link')) as HTMLElement[];
          const navStyle = getComputedStyle(nav);
          return {
            navHeight: nav.getBoundingClientRect().height,
            navBackdrop: navStyle.backdropFilter,
            navOpacity: Number.parseFloat(navStyle.opacity),
            links: links.map((el) => {
              const s = getComputedStyle(el);
              return {
                height: el.getBoundingClientRect().height,
                fontSize: s.fontSize,
                backdropFilter: s.backdropFilter,
              };
            }),
          };
        });
        expect(navMetrics.navHeight).toBeLessThanOrEqual(32);
        expect(navMetrics.navHeight).toBeGreaterThanOrEqual(26);
        expect(navMetrics.navBackdrop).toBe('none');
        for (const link of navMetrics.links) {
          expect(link.height).toBeLessThanOrEqual(32);
          expect(link.height).toBeGreaterThanOrEqual(24);
          expect(link.fontSize).toBe('12px');
          expect(link.backdropFilter).toBe('none');
        }
        await expect
          .poll(() =>
            page.evaluate(() =>
              Number.parseFloat(getComputedStyle(document.querySelector('.editor-nav')!).opacity),
            ),
          )
          .toBeCloseTo(0.65, 1);

        // Hover and focus-within raise desktop .editor-nav opacity to 1.0
        await page.locator('#editor-files-drawer-btn').hover();
        await expect
          .poll(() =>
            page.evaluate(() =>
              Number.parseFloat(getComputedStyle(document.querySelector('.editor-nav')!).opacity),
            ),
          )
          .toBe(1);
        await page.mouse.move(10, 10);
        await expect
          .poll(() =>
            page.evaluate(() =>
              Number.parseFloat(getComputedStyle(document.querySelector('.editor-nav')!).opacity),
            ),
          )
          .toBeCloseTo(0.65, 1);

        await page.locator('#nav-settings-link').focus();
        await expect
          .poll(() =>
            page.evaluate(() =>
              Number.parseFloat(getComputedStyle(document.querySelector('.editor-nav')!).opacity),
            ),
          )
          .toBe(1);
        await page.locator('#editor-canvas').click();
      }
    }

    // Coarse-pointer desktop-sized viewport keeps >= 44px touch targets on .editor-nav-link
    const coarseContext = await page.context().browser()!.newContext({
      viewport: { width: 1280, height: 800 },
      hasTouch: true,
    });
    try {
      const coarsePage = await coarseContext.newPage();
      await openEditor(coarsePage, daemon.url, { width: 1280, height: 800 });
      await expect(coarsePage.locator('.editor-shell')).toHaveAttribute('data-device-mode', 'tablet');
      await assertMinTouchHeight(coarsePage.locator('.editor-nav-link'));
      // Even if desktop attribute were set directly, @media (pointer: coarse) preserves >= 44px
      await coarsePage.evaluate(() => {
        document.querySelector('.editor-shell')?.setAttribute('data-device-mode', 'desktop');
      });
      await assertMinTouchHeight(coarsePage.locator('.editor-nav-link'));
    } finally {
      await coarseContext.close();
    }

    // Check /settings view overscroll-behavior and zero horizontal overflow on phone viewport
    await page.locator('#nav-sessions-link').click();
    await expect(page).toHaveURL(`${daemon.url}/`);
    await page.locator('#nav-settings-link').click();
    await expect(page).toHaveURL(`${daemon.url}/settings`);
    await page.setViewportSize({ width: 393, height: 852 });
    const settingsLayout = await page.evaluate(() => {
      const view = document.querySelector('.settings-view');
      const docEl = document.documentElement;
      return {
        scrollWidth: docEl.scrollWidth,
        innerWidth: window.innerWidth,
        viewOverscroll: view ? getComputedStyle(view).overscrollBehavior : '',
      };
    });
    expect(settingsLayout.scrollWidth).toBeLessThanOrEqual(settingsLayout.innerWidth);
    expect(settingsLayout.viewOverscroll).toBe('none');
  } finally {
    await daemon.stop();
  }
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

    await openEditor(page, daemon.url, { focusCanvas: false });
    const tabCalls = await page.evaluate(
      () => (window as unknown as { __kbdCalls: Array<{ type: string }> }).__kbdCalls,
    );
    expect(tabCalls.filter((c) => c.type === 'lock')).toHaveLength(0);

    // Case B: Standalone PWA mode -> lock(['KeyW', 'KeyT', 'KeyN']), unlock on /settings, re-lock on /, Ctrl+W/T/N forwarded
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

    // Navigating to / calls unlock() via dispose()
    await standalonePage.locator('#nav-sessions-link').click();
    await expect(standalonePage).toHaveURL(`${daemon.url}/`);
    const callsAfterSettings = await standalonePage.evaluate(
      () => (window as unknown as { __kbdCalls: Array<{ type: string }> }).__kbdCalls,
    );
    expect(callsAfterSettings.some((c) => c.type === 'unlock')).toBe(true);

    // Re-opening default session re-acquires keyboard lock
    await standalonePage.locator('[data-session-id="default"] .session-open-btn').click();
    await expect(standalonePage).toHaveURL(`${daemon.url}/s/default`);
    await waitForEditorConnected(standalonePage);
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

test('executes interactive :terminal commands and exits Terminal mode via <C-\\><C-n>', async ({
  page,
}) => {
  const daemon = await startDaemon();
  try {
    await openEditor(page, daemon.url, {
      width: 1024,
      height: 700,
      expectedText: 'hello world',
      expectedRow: 0,
    });

    // Open interactive :terminal running POSIX sh and enter Terminal mode
    await page.keyboard.type(':terminal sh', { delay: 10 });
    await page.keyboard.press('Enter');
    await page.keyboard.press('i');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'terminal');

    // Execute a shell command interactively inside :terminal
    await page.keyboard.type('echo webnvim_term_e2e_42', { delay: 10 });
    await page.keyboard.press('Enter');

    await waitForCanvasText(page, 'webnvim_term_e2e_42');

    // Exit Terminal mode back to Normal mode via <C-\><C-n>
    await page.keyboard.press('Control+Backslash');
    await page.keyboard.press('Control+n');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');

    // Confirm Normal mode commands execute after leaving Terminal mode
    await page.keyboard.type(':bd!', { delay: 10 });
    await page.keyboard.press('Enter');
    await waitForCanvasText(page, 'hello world', { row: 0 });
  } finally {
    await daemon.stop();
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

test('desktop and mobile sessions maintain independent viewport grid dimensions', async ({
  browser,
}) => {
  const daemon = await startDaemon();
  const desktopContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const mobileContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const desktopPage = await desktopContext.newPage();
  const mobilePage = await mobileContext.newPage();

  try {
    await desktopPage.goto(daemon.url);
    await desktopPage.locator('#new-session-title').fill('Desktop Session');
    await desktopPage.locator('#create-session-btn').click();
    const desktopCard = desktopPage.locator('.session-card', { hasText: 'Desktop Session' });
    const desktopId = (await desktopCard.getAttribute('data-session-id'))!;

    await desktopPage.locator('#new-session-title').fill('Mobile Session');
    await desktopPage.locator('#create-session-btn').click();
    const mobileCard = desktopPage.locator('.session-card', { hasText: 'Mobile Session' });
    const mobileId = (await mobileCard.getAttribute('data-session-id'))!;

    await desktopPage.goto(`${daemon.url}/s/${desktopId}`);
    await mobilePage.goto(`${daemon.url}/s/${mobileId}`);

    await waitForEditorConnected(desktopPage);
    await waitForEditorConnected(mobilePage);

    const desktopDims = await desktopPage.evaluate(() => ({
      cols: window.__webnvim!.cols(),
      rows: window.__webnvim!.rows(),
    }));
    const mobileDims = await mobilePage.evaluate(() => ({
      cols: window.__webnvim!.cols(),
      rows: window.__webnvim!.rows(),
    }));

    expect(desktopDims.cols).toBeGreaterThan(mobileDims.cols * 2);
    expect(desktopDims.rows).toBeGreaterThanOrEqual(mobileDims.rows - 2);

    // Verify daemon REST state reflects independent dimensions with no clamping
    const sessions = await desktopPage.evaluate(async () => {
      const res = await fetch('/api/sessions');
      return (await res.json()) as Array<{ id: string; cols: number; rows: number }>;
    });
    const dEntry = sessions.find((s) => s.id === desktopId)!;
    const mEntry = sessions.find((s) => s.id === mobileId)!;
    expect(dEntry.cols).toBe(desktopDims.cols);
    expect(dEntry.rows).toBe(desktopDims.rows);
    expect(mEntry.cols).toBe(mobileDims.cols);
    expect(mEntry.rows).toBe(mobileDims.rows);
  } finally {
    await desktopContext.close();
    await mobileContext.close();
    await daemon.stop();
  }
});
