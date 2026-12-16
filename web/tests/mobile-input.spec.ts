import { test, expect, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  encodeAccessoryKey,
  encodeKeyboardEvent,
  encodeTextForNvim,
} from '../src/input';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const DAEMON_BIN = path.join(REPO_ROOT, 'target', 'debug', 'webnvim-daemon');
const STATIC_DIR = path.join(REPO_ROOT, 'web', 'dist');

interface DaemonHandle {
  url: string;
  workdir: string;
  targetFile: string;
  stop: () => Promise<void>;
}

async function startDaemon(initialContent = 'hello world\nsecond line\n'): Promise<DaemonHandle> {
  if (!fs.existsSync(DAEMON_BIN)) {
    throw new Error(`Daemon binary not found at ${DAEMON_BIN}; run cargo build -p webnvim-daemon`);
  }
  if (!fs.existsSync(path.join(STATIC_DIR, 'index.html'))) {
    throw new Error(`Frontend dist not found at ${STATIC_DIR}; run npm run build`);
  }

  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'webnvim-mobile-e2e-'));
  const targetFile = path.join(workdir, 'note.txt');
  fs.writeFileSync(targetFile, initialContent, 'utf8');
  const configPath = path.join(workdir, 'webnvim-settings.json');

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
    stop: async () => {
      child.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
        setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, 2000);
      });
      fs.rmSync(workdir, { recursive: true, force: true });
    },
  };
}

/**
 * Installs a controllable `window.visualViewport` mock before page scripts run so tests
 * can simulate mobile soft keyboards opening/closing and `offsetTop` shifts cleanly.
 */
async function installMockVisualViewport(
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

async function openDefaultSession(
  page: Page,
  daemonUrl: string,
  expectedText = 'hello world',
): Promise<void> {
  await page.goto(`${daemonUrl}/s/default`);
  await page.waitForFunction(() => window.__webnvim?.isConnected() === true);
  await page.waitForFunction(
    (text) => window.__webnvim?.getRowText(0).includes(text) === true,
    expectedText,
  );
}

test('input encoding unit expectations for text, sticky modifiers, and accessory keys', () => {
  expect(encodeTextForNvim('hello')).toEqual({ encoded: 'hello', consumedSticky: false });
  expect(encodeTextForNvim('a<b>c\nd\r\ne')).toEqual({
    encoded: 'a<lt>b>c<CR>d<CR>e',
    consumedSticky: false,
  });
  expect(encodeTextForNvim('c', { ctrl: true, alt: false })).toEqual({
    encoded: '<C-c>',
    consumedSticky: true,
  });
  expect(encodeTextForNvim('x', { ctrl: false, alt: true })).toEqual({
    encoded: '<M-x>',
    consumedSticky: true,
  });
  expect(encodeTextForNvim('<', { ctrl: true, alt: true })).toEqual({
    encoded: '<C-M-lt>',
    consumedSticky: true,
  });
  expect(encodeTextForNvim('ab', { ctrl: true, alt: false })).toEqual({
    encoded: '<C-a>b',
    consumedSticky: true,
  });

  expect(encodeKeyboardEvent({ key: 'a', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false }, { ctrl: true, alt: false })).toBe('<C-a>');
  expect(encodeAccessoryKey('<Tab>', { ctrl: true, alt: false })).toEqual({
    encoded: '<C-Tab>',
    consumedSticky: true,
  });
  expect(encodeAccessoryKey(':w<CR>', { ctrl: true, alt: false })).toEqual({
    encoded: ':w<CR>',
    consumedSticky: false,
  });
});

test('hidden textarea disables IME assistance, focuses on canvas tap, and handles keydown + beforeinput + compositionend without duplicates', async ({
  page,
}) => {
  const daemon = await startDaemon('alpha\n');
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await openDefaultSession(page, daemon.url, 'alpha');

    const textarea = page.locator('#editor-input');
    await expect(textarea).toHaveAttribute('autocorrect', 'off');
    await expect(textarea).toHaveAttribute('autocapitalize', 'off');
    await expect(textarea).toHaveAttribute('spellcheck', 'false');
    await expect(textarea).toHaveAttribute('autocomplete', 'off');

    // Blur to body, then click canvas at (0, 0) -> hidden textarea receives focus
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.locator('#editor-canvas').click({ position: { x: 2, y: 2 } });
    await expect(textarea).toBeFocused();

    // Direct keydown enters Insert mode and types text
    await page.keyboard.press('i');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'insert');
    await page.keyboard.type('X<', { delay: 10 });
    await page.waitForFunction(() => window.__webnvim?.getRowText(0).startsWith('X<alpha'));

    // Simulated duplicate keydown + beforeinput for the same key must NOT double-send
    await page.evaluate(() => {
      const el = document.getElementById('editor-input') as HTMLTextAreaElement;
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Y', bubbles: true, cancelable: true }));
      el.dispatchEvent(
        new InputEvent('beforeinput', {
          inputType: 'insertText',
          data: 'Y',
          bubbles: true,
          cancelable: true,
        }),
      );
      el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Y', bubbles: true }));
    });
    await page.waitForFunction(() => window.__webnvim?.getRowText(0).startsWith('X<Yalpha'));
    expect(await page.evaluate(() => window.__webnvim!.getRowText(0))).not.toContain('X<YYalpha');

    // Simulated IME composition: intermediate insertCompositionText must NOT dispatch prematurely,
    // only compositionend commits once, and textarea value is cleared afterward.
    await page.evaluate(() => {
      const el = document.getElementById('editor-input') as HTMLTextAreaElement;
      el.dispatchEvent(new CompositionEvent('compositionstart', { data: '', bubbles: true }));
      el.value = 'ni';
      el.dispatchEvent(
        new InputEvent('beforeinput', {
          inputType: 'insertCompositionText',
          data: 'ni',
          isComposing: true,
          bubbles: true,
        }),
      );
      el.value = '你<好';
      el.dispatchEvent(new CompositionEvent('compositionend', { data: '你<好', bubbles: true }));
      el.dispatchEvent(
        new InputEvent('beforeinput', {
          inputType: 'insertFromComposition',
          data: '你<好',
          bubbles: true,
        }),
      );
    });
    await page.waitForFunction(() => window.__webnvim?.getRowText(0).startsWith('X<Y你<好alpha'));
    await expect(textarea).toHaveValue('');

    // Simulated soft-keyboard beforeinput without keydown (Unidentified/omitted keydown):
    // deleteContentBackward -> <BS>, insertText -> text, insertLineBreak -> <CR>
    await page.evaluate(() => {
      const el = document.getElementById('editor-input') as HTMLTextAreaElement;
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Unidentified', bubbles: true }));
      el.dispatchEvent(
        new InputEvent('beforeinput', {
          inputType: 'deleteContentBackward',
          bubbles: true,
          cancelable: true,
        }),
      );
      el.dispatchEvent(
        new InputEvent('beforeinput', {
          inputType: 'insertText',
          data: 'Z',
          bubbles: true,
          cancelable: true,
        }),
      );
      el.dispatchEvent(
        new InputEvent('beforeinput', {
          inputType: 'insertLineBreak',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await page.waitForFunction(
      () =>
        window.__webnvim?.getRowText(0).startsWith('X<Y你<Z') &&
        window.__webnvim?.getRowText(1).startsWith('alpha'),
    );
    // Also verify deleteContentForward (<Del>) deletes character under cursor on line 2
    await page.evaluate(() => {
      const el = document.getElementById('editor-input') as HTMLTextAreaElement;
      el.dispatchEvent(
        new InputEvent('beforeinput', {
          inputType: 'deleteContentForward',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await page.waitForFunction(() => window.__webnvim?.getRowText(1).startsWith('lpha'));
    await expect(textarea).toHaveValue('');

    // External UI inputs remain unintercepted when focused
    await page.evaluate(() => {
      const ext = document.createElement('input');
      ext.id = 'external-test-input';
      ext.style.cssText = 'position:fixed;top:10px;left:10px;z-index:30;';
      document.body.append(ext);
    });
    await page.locator('#external-test-input').focus();
    await page.keyboard.type('ext');
    await expect(page.locator('#external-test-input')).toHaveValue('ext');
  } finally {
    await daemon.stop();
  }
});

test('accessory bar docks above visualViewport soft keyboard, resizes grid, and hides on desktop and iPad hardware keyboard', async ({
  page,
}) => {
  const daemon = await startDaemon();
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await installMockVisualViewport(page, { width: 390, height: 844, offsetTop: 0, offsetLeft: 0 });
    await openDefaultSession(page, daemon.url);

    const bar = page.locator('#editor-accessory-bar');
    // No soft keyboard visible initially -> bar is hidden
    await expect(bar).toBeHidden();

    const fullMetrics = await page.evaluate(() => ({
      rows: window.__webnvim!.rows(),
      canvasRect: document.getElementById('editor-canvas')!.getBoundingClientRect().toJSON(),
    }));

    // Simulate soft keyboard opening with offsetTop = 20 and height = 500
    await page.evaluate(() => {
      (
        window as unknown as {
          __setMockVisualViewport: (next: {
            width?: number;
            height?: number;
            offsetTop?: number;
          }) => void;
        }
      ).__setMockVisualViewport({ width: 390, height: 500, offsetTop: 20 });
    });

    await expect(bar).toBeVisible();
    await page.waitForFunction(
      (prevRows) => (window.__webnvim?.rows() ?? prevRows) < prevRows,
      fullMetrics.rows,
    );

    const docked = await page.evaluate(() => {
      const barRect = document.getElementById('editor-accessory-bar')!.getBoundingClientRect();
      const canvasRect = document.getElementById('editor-canvas')!.getBoundingClientRect();
      return {
        barTop: barRect.top,
        barBottom: barRect.bottom,
        barWidth: barRect.width,
        canvasTop: canvasRect.top,
        canvasBottom: canvasRect.bottom,
        rows: window.__webnvim!.rows(),
      };
    });

    // Visual viewport spans y = 20..520; bar docks at bottom (520) and canvas ends above bar
    expect(Math.abs(docked.barBottom - 520)).toBeLessThanOrEqual(2);
    expect(Math.abs(docked.barWidth - 390)).toBeLessThanOrEqual(2);
    expect(docked.canvasTop).toBeGreaterThanOrEqual(19);
    expect(docked.canvasBottom).toBeLessThanOrEqual(docked.barTop + 1);
    expect(docked.rows).toBeLessThan(fullMetrics.rows);

    // Simulate soft keyboard closing (e.g. iPad Air / desktop / dismissed keyboard)
    await page.evaluate(() => {
      (
        window as unknown as {
          __setMockVisualViewport: (next: {
            width?: number;
            height?: number;
            offsetTop?: number;
          }) => void;
        }
      ).__setMockVisualViewport({ width: 390, height: 844, offsetTop: 0 });
    });

    await expect(bar).toBeHidden();
    await page.waitForFunction(
      (expectedRows) => window.__webnvim?.rows() === expectedRows,
      fullMetrics.rows,
    );

    // Resize to iPad Air with hardware keyboard (820x1180, no soft keyboard open)
    await page.setViewportSize({ width: 820, height: 1180 });
    await page.evaluate(() => {
      (
        window as unknown as {
          __setMockVisualViewport: (next: {
            width?: number;
            height?: number;
            offsetTop?: number;
          }) => void;
        }
      ).__setMockVisualViewport({ width: 820, height: 1180, offsetTop: 0 });
    });
    await page.locator('#editor-canvas').click();
    await expect(page.locator('#editor-input')).toBeFocused();
    await expect(bar).toBeHidden();
  } finally {
    await daemon.stop();
  }
});

test('accessory bar swaps keys on mode_change, applies sticky Ctrl/Alt one-shot, preserves focus, and loads /settings macros', async ({
  page,
}) => {
  const daemon = await startDaemon('first line\n');
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await installMockVisualViewport(page, { width: 390, height: 500, offsetTop: 0, offsetLeft: 0 });

    // Configure a custom macro on /settings first
    await page.goto(`${daemon.url}/settings`);
    await page.locator('#add-accessory-key-btn').click();
    const macroRows = page.locator('.accessory-key-row');
    const lastRow = macroRows.last();
    await lastRow.locator('input').nth(0).fill('AppendBang');
    await lastRow.locator('input').nth(1).fill('A!<Esc>');
    await page.locator('#save-settings-btn').click();
    await expect(page.locator('#settings-status')).toBeVisible();

    await openDefaultSession(page, daemon.url, 'first line');
    await page.locator('#editor-canvas').click();
    await expect(page.locator('#editor-input')).toBeFocused();

    const bar = page.locator('#editor-accessory-bar');
    await expect(bar).toBeVisible();
    await expect(bar).toHaveAttribute('data-mode-group', 'normal');

    // Normal mode buttons include :, /, Leader, Undo, Redo, and custom macros (without duplicating Esc/Tab)
    await expect(bar.locator('button[data-key-label="Esc"]')).toHaveCount(1);
    await expect(bar.locator('button[data-key-label="Tab"]')).toHaveCount(1);
    await expect(bar.locator('button[data-key-label=":"]')).toBeVisible();
    await expect(bar.locator('button[data-key-label="/"]')).toBeVisible();
    await expect(bar.locator('button[data-key-label="Leader"]')).toBeVisible();
    await expect(bar.locator('button[data-key-label="Undo"]')).toBeVisible();
    await expect(bar.locator('button[data-key-label="Redo"]')).toBeVisible();
    await expect(bar.locator('button[data-key-label="AppendBang"]')).toBeVisible();

    // Tap custom macro in Normal mode -> appends '!' and keeps hidden textarea focused
    await bar.locator('button[data-key-label="AppendBang"]').click();
    await page.waitForFunction(() => window.__webnvim?.getRowText(0).startsWith('first line!'));
    await expect(page.locator('#editor-input')).toBeFocused();

    // Tap Undo -> reverts '!' and Redo (<C-r>) -> brings '!' back
    await bar.locator('button[data-key-label="Undo"]').click();
    await page.waitForFunction(() => !window.__webnvim?.getRowText(0).includes('!'));
    await bar.locator('button[data-key-label="Redo"]').click();
    await page.waitForFunction(() => window.__webnvim?.getRowText(0).startsWith('first line!'));

    // Enter Insert mode -> accessory bar switches automatically to Insert mode key set
    await page.keyboard.press('i');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'insert');
    await expect(bar).toHaveAttribute('data-mode-group', 'insert');
    await expect(bar.locator('button[data-key-label="C-n"]')).toBeVisible();
    await expect(bar.locator('button[data-key-label="C-p"]')).toBeVisible();
    await expect(bar.locator('button[data-key-label="C-y"]')).toBeVisible();
    await expect(bar.locator('button[data-key-label="{"]')).toBeVisible();
    await expect(bar.locator('button[data-key-label="="]')).toBeVisible();

    // Sticky Ctrl applies one-shot to next beforeinput character: Ctrl + 'w' deletes previous word in Insert mode!
    const ctrlBtn = bar.locator('button[data-sticky-mod="ctrl"]');
    const altBtn = bar.locator('button[data-sticky-mod="alt"]');
    await ctrlBtn.click();
    await expect(ctrlBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#editor-input')).toBeFocused();

    // Pressing Shift alone must NOT clear sticky Ctrl
    await page.keyboard.press('Shift');
    await expect(ctrlBtn).toHaveAttribute('aria-pressed', 'true');

    // Type 'w' via IME beforeinput -> triggers <C-w> (deletes 'line' before cursor at end? move to end first or type 'abc' then <C-w>)
    await page.evaluate(() => {
      const el = document.getElementById('editor-input') as HTMLTextAreaElement;
      el.dispatchEvent(
        new InputEvent('beforeinput', {
          inputType: 'insertText',
          data: 'w',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    // Wait: let's also verify sticky Ctrl cleared automatically
    await expect(ctrlBtn).toHaveAttribute('aria-pressed', 'false');

    // Now test sticky Ctrl + 'v' + 'a' or sticky Ctrl on keydown: in Insert mode type 'foo' then sticky Ctrl + 'w' deletes 'foo'
    await page.keyboard.type('foo', { delay: 10 });
    await page.waitForFunction(() => window.__webnvim?.getRowText(0).includes('foo'));
    await ctrlBtn.click();
    await expect(ctrlBtn).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.press('w');
    await expect(ctrlBtn).toHaveAttribute('aria-pressed', 'false');
    await page.waitForFunction(() => !window.__webnvim?.getRowText(0).includes('foo'));

    // Sticky Alt toggle works one-shot and clears on compositionend
    await altBtn.click();
    await expect(altBtn).toHaveAttribute('aria-pressed', 'true');
    await page.evaluate(() => {
      const el = document.getElementById('editor-input') as HTMLTextAreaElement;
      el.dispatchEvent(new CompositionEvent('compositionstart', { data: '', bubbles: true }));
      el.dispatchEvent(new CompositionEvent('compositionend', { data: 'x', bubbles: true }));
    });
    await expect(altBtn).toHaveAttribute('aria-pressed', 'false');

    // Tap Esc on accessory bar -> switches back to Normal mode, swaps bar back, keeps textarea focused
    await bar.locator('button[data-key-label="Esc"]').click();
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');
    await expect(bar).toHaveAttribute('data-mode-group', 'normal');
    await expect(page.locator('#editor-input')).toBeFocused();
  } finally {
    await daemon.stop();
  }
});
