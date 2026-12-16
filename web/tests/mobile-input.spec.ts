import { test, expect } from '@playwright/test';
import {
  KeyboardController,
  encodeAccessoryKey,
  encodeKeyboardEvent,
  encodeTextForNvim,
} from '../src/input';
import { AccessoryBar, classifyNeovimMode } from '../src/ui/AccessoryBar';
import { createDefaultDeviceSettings, saveDeviceSettings } from '../src/ui/settingsStore';
import {
  installMockVisualViewport,
  openEditor,
  runNvimCommand,
  runNvimLua,
  setMockVisualViewport,
  startDaemon,
  waitForCanvasText,
  waitForEditorConnected,
} from './helpers';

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

test('KeyboardController isPaused suppresses composition, beforeinput, and input and clears transient state', async () => {
  type Listener = (ev: unknown) => void;
  const makeEmitter = () => {
    const listeners = new Map<string, Set<Listener>>();
    return {
      listeners,
      addEventListener(type: string, cb: Listener) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(cb);
      },
      removeEventListener(type: string, cb: Listener) {
        listeners.get(type)?.delete(cb);
      },
      dispatch(type: string, event: Record<string, unknown> = {}) {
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
    };
  };

  const target = makeEmitter();
  const inputBase = makeEmitter();
  const fakeInput = {
    ...inputBase,
    value: '',
    focus() {},
    contains: (node: unknown) => node === fakeInput,
    closest: () => null,
  };

  let paused = false;
  const sent: string[] = [];
  const controller = new KeyboardController({
    target: target as unknown as HTMLElement,
    inputElement: fakeInput as unknown as HTMLTextAreaElement,
    keyboardLock: false,
    isPaused: () => paused,
    onInput: (keys) => sent.push(keys),
  });

  // Start IME composition while active, then pause (e.g. drawer opens and blurs editor)
  fakeInput.dispatch('compositionstart', { data: '' });
  fakeInput.value = 'ni';

  paused = true;
  fakeInput.dispatch('compositionend', { data: '你好' });
  fakeInput.dispatch('beforeinput', {
    target: fakeInput,
    inputType: 'insertFromComposition',
    data: '你好',
  });
  fakeInput.dispatch('beforeinput', {
    target: fakeInput,
    inputType: 'insertText',
    data: 'x',
  });
  fakeInput.dispatch('beforeinput', {
    target: fakeInput,
    inputType: 'insertLineBreak',
  });
  fakeInput.dispatch('beforeinput', {
    target: fakeInput,
    inputType: 'deleteContentBackward',
  });
  fakeInput.value = 'stale';
  fakeInput.dispatch('input', { target: fakeInput });
  fakeInput.dispatch('compositionstart', { data: '' });
  fakeInput.dispatch('compositionend', { data: 'abc' });

  expect(sent).toEqual([]);
  expect(fakeInput.value).toBe('');

  // Unpause -> composition and leftover state were cleared, so typing works cleanly
  paused = false;
  fakeInput.dispatch('beforeinput', {
    target: fakeInput,
    inputType: 'insertText',
    data: 'k',
  });
  await new Promise((r) => setTimeout(r, 0));
  fakeInput.value = 'z';
  fakeInput.dispatch('input', { target: fakeInput });

  expect(sent).toEqual(['k', 'z']);
  controller.dispose();
});

test('KeyboardController handleBeforeInput dispatches and suppresses Enter/Backspace/Delete uniformly', async () => {
  type Listener = (ev: unknown) => void;
  const makeEmitter = () => {
    const listeners = new Map<string, Set<Listener>>();
    return {
      addEventListener(type: string, cb: Listener) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(cb);
      },
      removeEventListener(type: string, cb: Listener) {
        listeners.get(type)?.delete(cb);
      },
      dispatch(type: string, event: Record<string, unknown> = {}) {
        let defaultPrevented = false;
        const ev = {
          preventDefault() {
            defaultPrevented = true;
          },
          stopPropagation() {},
          shiftKey: false,
          ctrlKey: false,
          altKey: false,
          metaKey: false,
          isComposing: false,
          ...event,
        };
        for (const cb of listeners.get(type) ?? []) {
          cb(ev);
        }
        return defaultPrevented;
      },
    };
  };

  const target = makeEmitter();
  const inputBase = makeEmitter();
  const fakeInput = {
    ...inputBase,
    value: '',
    focus() {},
    contains: (node: unknown) => node === fakeInput,
    closest: () => null,
  };

  const sent: string[] = [];
  const controller = new KeyboardController({
    target: target as unknown as HTMLElement,
    inputElement: fakeInput as unknown as HTMLTextAreaElement,
    keyboardLock: false,
    onInput: (keys) => sent.push(keys),
  });

  // Unsuppressed special beforeinput events
  for (const inputType of [
    'insertLineBreak',
    'insertParagraph',
    'deleteContentBackward',
    'deleteContentForward',
  ]) {
    fakeInput.value = 'dirty';
    const prevented = fakeInput.dispatch('beforeinput', {
      target: fakeInput,
      inputType,
    });
    expect(prevented).toBe(true);
    expect(fakeInput.value).toBe('');
  }
  expect(sent).toEqual(['<CR>', '<CR>', '<BS>', '<Del>']);

  // Keydown followed by matching beforeinput suppresses duplicate dispatch
  sent.length = 0;
  for (const [key, inputType] of [
    ['Enter', 'insertParagraph'],
    ['Backspace', 'deleteContentBackward'],
    ['Delete', 'deleteContentForward'],
  ] as const) {
    target.dispatch('keydown', { target: fakeInput, key });
    fakeInput.value = 'stale';
    const prevented = fakeInput.dispatch('beforeinput', {
      target: fakeInput,
      inputType,
    });
    expect(prevented).toBe(true);
    expect(fakeInput.value).toBe('');
    target.dispatch('keyup', { target: fakeInput, key });
  }
  expect(sent).toEqual(['<CR>', '<BS>', '<Del>']);

  controller.dispose();
});

test('hidden textarea disables IME assistance, focuses on canvas tap, and handles keydown + beforeinput + compositionend without duplicates', async ({
  page,
}) => {
  const daemon = await startDaemon({ initialContent: 'alpha\n' });
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await openEditor(page, daemon.url, {
      expectedText: 'alpha',
      expectedRow: 0,
      focusCanvas: false,
    });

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
  const daemon = await startDaemon({ initialContent: 'hello world\nsecond line\n' });
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await installMockVisualViewport(page, { width: 390, height: 844, offsetTop: 0, offsetLeft: 0 });
    await openEditor(page, daemon.url, {
      expectedText: 'hello world',
      expectedRow: 0,
      focusCanvas: false,
    });

    const bar = page.locator('#editor-accessory-bar');
    // No soft keyboard visible initially -> bar is hidden
    await expect(bar).toBeHidden();

    const fullMetrics = await page.evaluate(() => ({
      rows: window.__webnvim!.rows(),
      canvasRect: document.getElementById('editor-canvas')!.getBoundingClientRect().toJSON(),
    }));

    // Simulate soft keyboard opening with offsetTop = 20 and height = 500
    await setMockVisualViewport(page, { width: 390, height: 500, offsetTop: 20 });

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
    await setMockVisualViewport(page, { width: 390, height: 844, offsetTop: 0 });

    await expect(bar).toBeHidden();
    await page.waitForFunction(
      (expectedRows) => window.__webnvim?.rows() === expectedRows,
      fullMetrics.rows,
    );

    // Resize to iPad Air with hardware keyboard (820x1180, no soft keyboard open)
    await page.setViewportSize({ width: 820, height: 1180 });
    await setMockVisualViewport(page, { width: 820, height: 1180, offsetTop: 0 });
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
  const daemon = await startDaemon({ initialContent: 'first line\n' });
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

    await openEditor(page, daemon.url, {
      expectedText: 'first line',
      expectedRow: 0,
      focusCanvas: false,
    });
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

test('unit: KeyboardController beforeinput insertFromPaste/insertReplacementText and classifyNeovimMode', () => {
  expect(classifyNeovimMode('normal')).toBe('normal');
  expect(classifyNeovimMode('visual')).toBe('normal');
  expect(classifyNeovimMode('operator')).toBe('normal');
  expect(classifyNeovimMode('insert')).toBe('insert');
  expect(classifyNeovimMode('replace')).toBe('insert');
  expect(classifyNeovimMode('cmdline_normal')).toBe('insert');
  expect(classifyNeovimMode('cmdline_insert')).toBe('insert');
  expect(classifyNeovimMode('terminal')).toBe('insert');

  type Listener = (ev: unknown) => void;
  const makeEmitter = () => {
    const listeners = new Map<string, Set<Listener>>();
    return {
      addEventListener(type: string, cb: Listener) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(cb);
      },
      removeEventListener(type: string, cb: Listener) {
        listeners.get(type)?.delete(cb);
      },
      dispatch(type: string, event: Record<string, unknown> = {}) {
        let defaultPrevented = false;
        const ev = {
          preventDefault() {
            defaultPrevented = true;
          },
          stopPropagation() {},
          shiftKey: false,
          ctrlKey: false,
          altKey: false,
          metaKey: false,
          isComposing: false,
          ...event,
        };
        for (const cb of listeners.get(type) ?? []) {
          cb(ev);
        }
        return defaultPrevented;
      },
    };
  };

  const target = makeEmitter();
  const fakeInput = {
    ...makeEmitter(),
    value: '',
    focus() {},
    contains: (node: unknown) => node === fakeInput,
    closest: () => null,
  };

  const sent: string[] = [];
  const controller = new KeyboardController({
    target: target as unknown as HTMLElement,
    inputElement: fakeInput as unknown as HTMLTextAreaElement,
    keyboardLock: false,
    onInput: (keys) => sent.push(keys),
  });

  // insertFromPaste encodes special characters, clears textarea value, and prevents default
  fakeInput.value = 'raw';
  expect(
    fakeInput.dispatch('beforeinput', {
      target: fakeInput,
      inputType: 'insertFromPaste',
      data: 'a<b>\nc',
    }),
  ).toBe(true);
  expect(fakeInput.value).toBe('');
  expect(sent).toEqual(['a<lt>b><CR>c']);

  // insertFromPaste consumes sticky modifier when set
  controller.toggleStickyModifier('ctrl');
  expect(
    fakeInput.dispatch('beforeinput', {
      target: fakeInput,
      inputType: 'insertFromPaste',
      data: 'v',
    }),
  ).toBe(true);
  expect(controller.getStickyModifiers()).toEqual({ ctrl: false, alt: false });
  expect(sent).toEqual(['a<lt>b><CR>c', '<C-v>']);

  // insertReplacementText dispatches text and ignores empty payloads
  fakeInput.value = 'old';
  expect(
    fakeInput.dispatch('beforeinput', {
      target: fakeInput,
      inputType: 'insertReplacementText',
      data: 'replacement',
    }),
  ).toBe(true);
  expect(fakeInput.value).toBe('');
  expect(
    fakeInput.dispatch('beforeinput', {
      target: fakeInput,
      inputType: 'insertReplacementText',
      data: '',
    }),
  ).toBe(false);
  expect(
    fakeInput.dispatch('beforeinput', {
      target: fakeInput,
      inputType: 'insertFromPaste',
      data: null,
    }),
  ).toBe(false);

  expect(sent).toEqual(['a<lt>b><CR>c', '<C-v>', 'replacement']);
  controller.dispose();
});

test('unit: AccessoryBar updates live on subscribeDeviceSettings accessoryKeys changes, leader updates, and terminal/cmdline modes', () => {
  type Listener = (ev: unknown) => void;
  interface FakeEl {
    tagName: string;
    id: string;
    type: string;
    tabIndex: number;
    className: string;
    textContent: string;
    hidden: boolean;
    scrollLeft: number;
    value: string;
    dataset: Record<string, string>;
    style: Record<string, string>;
    attributes: Record<string, string>;
    children: FakeEl[];
    classList: {
      toggle: (name: string, force?: boolean) => boolean;
      contains: (name: string) => boolean;
    };
    setAttribute: (k: string, v: string) => void;
    getAttribute: (k: string) => string | null;
    addEventListener: (type: string, cb: Listener) => void;
    removeEventListener: (type: string, cb: Listener) => void;
    dispatchEvent: (ev: { type: string; preventDefault?: () => void }) => boolean;
    append: (...nodes: FakeEl[]) => void;
    replaceChildren: (...nodes: FakeEl[]) => void;
    remove: () => void;
    getBoundingClientRect: () => { height: number; width: number; top: number; left: number };
    contains: (node: unknown) => boolean;
    closest: () => null;
    focus: () => void;
  }

  const makeEl = (tagName: string): FakeEl => {
    const listeners = new Map<string, Set<Listener>>();
    const classes = new Set<string>();
    const el: FakeEl = {
      tagName: tagName.toUpperCase(),
      id: '',
      type: '',
      tabIndex: 0,
      className: '',
      textContent: '',
      hidden: false,
      scrollLeft: 0,
      value: '',
      dataset: {},
      style: {},
      attributes: {},
      children: [],
      classList: {
        toggle(name, force) {
          if (force === undefined) {
            if (classes.has(name)) {
              classes.delete(name);
              return false;
            }
            classes.add(name);
            return true;
          }
          if (force) classes.add(name);
          else classes.delete(name);
          return force;
        },
        contains(name) {
          return classes.has(name);
        },
      },
      setAttribute(k, v) {
        el.attributes[k] = v;
      },
      getAttribute(k) {
        return el.attributes[k] ?? null;
      },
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
      dispatchEvent(ev) {
        for (const cb of listeners.get(ev.type) ?? []) {
          cb({ preventDefault() {}, stopPropagation() {}, ...ev });
        }
        return true;
      },
      append(...nodes) {
        for (const node of nodes) {
          if (node.tagName === '#FRAGMENT') {
            el.children.push(...node.children);
          } else {
            el.children.push(node);
          }
        }
      },
      replaceChildren(...nodes) {
        el.children = [];
        el.append(...nodes);
      },
      remove() {},
      getBoundingClientRect() {
        return { height: 44, width: 390, top: 0, left: 0 };
      },
      contains: (node) => node === el,
      closest: () => null,
      focus() {},
    };
    return el;
  };

  const origDoc = (globalThis as { document?: unknown }).document;
  const origWin = (globalThis as { window?: unknown }).window;

  const docListeners = new Map<string, Set<Listener>>();
  const winListeners = new Map<string, Set<Listener>>();
  const storageMap = new Map<string, string>();
  const fakeInput = makeEl('textarea');

  (globalThis as { document: unknown }).document = {
    body: makeEl('body'),
    documentElement: makeEl('html'),
    activeElement: fakeInput,
    createElement: (tag: string) => makeEl(tag),
    createDocumentFragment: () => makeEl('#FRAGMENT'),
    addEventListener(type: string, cb: Listener) {
      let set = docListeners.get(type);
      if (!set) {
        set = new Set();
        docListeners.set(type, set);
      }
      set.add(cb);
    },
    removeEventListener(type: string, cb: Listener) {
      docListeners.get(type)?.delete(cb);
    },
  };

  const fakeVv = {
    width: 390,
    height: 500,
    offsetTop: 0,
    offsetLeft: 0,
    scale: 1,
    addEventListener() {},
    removeEventListener() {},
  };

  (globalThis as { window: unknown }).window = {
    innerHeight: 844,
    visualViewport: fakeVv,
    localStorage: {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storageMap.set(k, v);
      },
      removeItem: (k: string) => {
        storageMap.delete(k);
      },
    },
    addEventListener(type: string, cb: Listener) {
      let set = winListeners.get(type);
      if (!set) {
        set = new Set();
        winListeners.set(type, set);
      }
      set.add(cb);
    },
    removeEventListener(type: string, cb: Listener) {
      winListeners.get(type)?.delete(cb);
    },
  };

  try {
    const shell = makeEl('div');
    const sent: string[] = [];
    const keyboard = new KeyboardController({
      target: fakeInput as unknown as HTMLElement,
      inputElement: fakeInput as unknown as HTMLTextAreaElement,
      keyboardLock: false,
      onInput: (keys) => sent.push(keys),
    });

    const initialSettings = {
      ...createDefaultDeviceSettings(),
      accessoryKeys: [{ label: 'Save', keys: ':w<CR>' }],
    };
    const bar = new AccessoryBar({
      shell: shell as unknown as HTMLElement,
      keyboard,
      initialMode: 'normal',
      initialSettings,
      leaderKeys: '<Space>',
    });

    const barEl = shell.children[0];
    const findBtn = (label: string): FakeEl | undefined =>
      barEl.children.find((btn) => btn.dataset.keyLabel === label);

    expect(bar.isVisible()).toBe(true);
    expect(barEl.dataset.modeGroup).toBe('normal');
    expect(findBtn('Leader')?.dataset.keySeq).toBe('<Space>');
    expect(findBtn('Save')?.dataset.keySeq).toBe(':w<CR>');

    // Live DeviceSettings.accessoryKeys update while editor is mounted
    saveDeviceSettings({
      ...initialSettings,
      accessoryKeys: [{ label: 'Fmt', keys: ':Format<CR>' }],
    });
    expect(findBtn('Save')).toBeUndefined();
    const fmtBtn = findBtn('Fmt');
    expect(fmtBtn?.dataset.keySeq).toBe(':Format<CR>');
    fmtBtn!.dispatchEvent({ type: 'click' });
    expect(sent).toEqual([':Format<CR>']);

    // Custom leader update in normal mode
    bar.setLeaderKeys(',');
    const leaderBtn = findBtn('Leader');
    expect(leaderBtn?.dataset.keySeq).toBe(',');
    leaderBtn!.dispatchEvent({ type: 'click' });
    expect(sent).toEqual([':Format<CR>', ',']);

    // cmdline and terminal modes swap to insert group with C-n/C-p/C-y/punctuation
    bar.setMode('cmdline_normal');
    expect(barEl.dataset.modeGroup).toBe('insert');
    expect(findBtn('C-n')?.dataset.keySeq).toBe('<C-n>');
    expect(findBtn('C-p')?.dataset.keySeq).toBe('<C-p>');
    expect(findBtn('C-y')?.dataset.keySeq).toBe('<C-y>');
    expect(findBtn('{')?.dataset.keySeq).toBe('{');

    bar.setMode('terminal');
    expect(barEl.dataset.modeGroup).toBe('insert');
    findBtn('C-n')!.dispatchEvent({ type: 'click' });
    expect(sent).toEqual([':Format<CR>', ',', '<C-n>']);

    bar.dispose();
    // Updating settings after dispose must not throw or re-render
    saveDeviceSettings(initialSettings);
    keyboard.dispose();
  } finally {
    (globalThis as { document: unknown }).document = origDoc;
    (globalThis as { window: unknown }).window = origWin;
  }
});

test('E2E: AccessoryBar switches to insert group in cmdline and terminal modes, queries custom mapleader on open, and handles insertFromPaste/insertReplacementText', async ({
  page,
}) => {
  const daemon = await startDaemon({ initialContent: 'alpha line\n' });
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await installMockVisualViewport(page, { width: 390, height: 500, offsetTop: 0, offsetLeft: 0 });
    await openEditor(page, daemon.url, {
      expectedText: 'alpha line',
      expectedRow: 0,
    });

    const bar = page.locator('#editor-accessory-bar');
    await expect(bar).toBeVisible();
    await expect(bar).toHaveAttribute('data-mode-group', 'normal');
    await expect(bar.locator('button[data-key-label="Leader"]')).toHaveAttribute(
      'data-key-seq',
      '<Space>',
    );

    // 1. cmdline mode (pressing ':') switches AccessoryBar to insert group
    await page.keyboard.press(':');
    await page.waitForFunction(() => (window.__webnvim?.mode() ?? '').startsWith('cmdline'));
    await expect(bar).toHaveAttribute('data-mode-group', 'insert');
    await expect(bar.locator('button[data-key-label="C-n"]')).toBeVisible();
    await expect(bar.locator('button[data-key-label="C-p"]')).toBeVisible();
    await expect(bar.locator('button[data-key-label="C-y"]')).toBeVisible();
    await expect(bar.locator('button[data-key-label="{"]')).toBeVisible();

    await bar.locator('button[data-key-label="Esc"]').click();
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');
    await expect(bar).toHaveAttribute('data-mode-group', 'normal');

    // 2. terminal mode (:terminal cat + 'i') switches AccessoryBar to insert group
    await page.keyboard.type(':terminal cat');
    await page.keyboard.press('Enter');
    await page.keyboard.press('i');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'terminal');
    await expect(bar).toHaveAttribute('data-mode-group', 'insert');
    await expect(bar).toHaveAttribute('data-mode', 'terminal');
    await expect(bar.locator('button[data-key-label="C-n"]')).toBeVisible();
    await expect(bar.locator('button[data-key-label="C-p"]')).toBeVisible();
    await expect(bar.locator('button[data-key-label="C-y"]')).toBeVisible();
    await expect(bar.locator('button[data-key-label="="]')).toBeVisible();

    // Exit terminal job cleanly back to buffer 1
    await page.keyboard.press('Control+Backslash');
    await page.keyboard.press('Control+n');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');
    await runNvimCommand(page, ':b1 | bd! #');
    await waitForCanvasText(page, 'alpha line', { row: 0 });

    // 3. Custom vim.g.mapleader (',') queried on RpcClient onOpen and dispatched by Leader button
    await runNvimLua(
      page,
      "vim.g.mapleader = ','; vim.keymap.set('n', '<Leader>z', 'A_LEADER<Esc>')",
    );

    await page.reload();
    await waitForEditorConnected(page);
    await waitForCanvasText(page, 'alpha line', { row: 0 });
    await page.locator('#editor-input').focus();
    await expect(page.locator('#editor-input')).toBeFocused();
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');

    const leaderBtn = bar.locator('button[data-key-label="Leader"]');
    await expect(leaderBtn).toBeVisible();
    await expect(leaderBtn).toHaveAttribute('data-key-seq', ',');
    await leaderBtn.click();
    await page.keyboard.press('z');
    await waitForCanvasText(page, 'alpha line_LEADER', { row: 0 });

    // 4. beforeinput insertFromPaste and insertReplacementText in Insert mode
    await page.keyboard.press('o');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'insert');
    await page.evaluate(() => {
      const el = document.getElementById('editor-input') as HTMLTextAreaElement;
      el.dispatchEvent(
        new InputEvent('beforeinput', {
          inputType: 'insertFromPaste',
          data: 'paste<1>',
          bubbles: true,
          cancelable: true,
        }),
      );
      el.dispatchEvent(
        new InputEvent('beforeinput', {
          inputType: 'insertReplacementText',
          data: '_repl',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await waitForCanvasText(page, 'paste<1>_repl', { row: 1 });
    await expect(page.locator('#editor-input')).toHaveValue('');
  } finally {
    await daemon.stop();
  }
});

test('unit: KeyboardController deduplicates keydown/compositionend/beforeinput/input via microtask with zero setTimeout timers', async () => {
  type Listener = (ev: unknown) => void;
  const makeEmitter = () => {
    const listeners = new Map<string, Set<Listener>>();
    return {
      addEventListener(type: string, cb: Listener) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(cb);
      },
      removeEventListener(type: string, cb: Listener) {
        listeners.get(type)?.delete(cb);
      },
      dispatch(type: string, event: Record<string, unknown> = {}) {
        const ev = {
          preventDefault() {},
          stopPropagation() {},
          shiftKey: false,
          ctrlKey: false,
          altKey: false,
          metaKey: false,
          isComposing: false,
          ...event,
        };
        for (const cb of listeners.get(type) ?? []) {
          cb(ev);
        }
      },
    };
  };

  const target = makeEmitter();
  const fakeInput = {
    ...makeEmitter(),
    value: '',
    focus() {},
    contains: (node: unknown) => node === fakeInput,
    closest: () => null,
  };

  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  let setTimeoutCalls = 0;
  let clearTimeoutCalls = 0;
  globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
    setTimeoutCalls += 1;
    return origSetTimeout(...args);
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((...args: Parameters<typeof clearTimeout>) => {
    clearTimeoutCalls += 1;
    return origClearTimeout(...args);
  }) as typeof clearTimeout;

  const sent: string[] = [];
  const controller = new KeyboardController({
    target: target as unknown as HTMLElement,
    inputElement: fakeInput as unknown as HTMLTextAreaElement,
    keyboardLock: false,
    onInput: (keys) => sent.push(keys),
  });

  try {
    // 1. keydown -> beforeinput -> input turn emits once and allocates zero setTimeout timers
    target.dispatch('keydown', { target: fakeInput, key: 'a' });
    fakeInput.value = 'a';
    fakeInput.dispatch('beforeinput', { target: fakeInput, inputType: 'insertText', data: 'a' });
    fakeInput.value = 'a';
    fakeInput.dispatch('input', { target: fakeInput });
    expect(sent).toEqual(['a']);
    expect(setTimeoutCalls).toBe(0);
    expect(clearTimeoutCalls).toBe(0);

    // 2. Microtask flush expires stale suppression so next input turn dispatches cleanly
    target.dispatch('keydown', { target: fakeInput, key: 'b' });
    await Promise.resolve();
    fakeInput.dispatch('beforeinput', { target: fakeInput, inputType: 'insertText', data: 'b' });
    await Promise.resolve();
    fakeInput.value = 'c';
    fakeInput.dispatch('input', { target: fakeInput });
    expect(sent).toEqual(['a', 'b', 'b', 'c']);
    expect(setTimeoutCalls).toBe(0);

    // 3. Multi-event synchronous turn does not let an earlier microtask clobber a newer keydown
    sent.length = 0;
    target.dispatch('keydown', { target: fakeInput, key: 'x' });
    await Promise.resolve();
    target.dispatch('keydown', { target: fakeInput, key: 'y' });
    // Before microtask runs, duplicate beforeinput for 'y' must still be suppressed
    fakeInput.dispatch('beforeinput', { target: fakeInput, inputType: 'insertText', data: 'y' });
    expect(sent).toEqual(['x', 'y']);

    // 4. IME compositionend -> insertFromComposition -> input deduplicates with zero timers
    sent.length = 0;
    fakeInput.dispatch('compositionstart', { data: '' });
    fakeInput.value = '你';
    fakeInput.dispatch('compositionend', { data: '你' });
    fakeInput.dispatch('beforeinput', {
      target: fakeInput,
      inputType: 'insertFromComposition',
      data: '你',
    });
    fakeInput.value = '你';
    fakeInput.dispatch('input', { target: fakeInput });
    expect(sent).toEqual(['你']);
    expect(setTimeoutCalls).toBe(0);

    // After microtask flush, a separate insertText with same character is allowed
    await Promise.resolve();
    fakeInput.dispatch('beforeinput', {
      target: fakeInput,
      inputType: 'insertText',
      data: '你',
    });
    expect(sent).toEqual(['你', '你']);
    expect(setTimeoutCalls).toBe(0);
    expect(clearTimeoutCalls).toBe(0);
  } finally {
    controller.dispose();
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  }
});

test('unit: AccessoryBar.syncViewport avoids getBoundingClientRect reflow when unhiding bar', () => {
  type Listener = (ev: unknown) => void;
  interface FakeEl {
    tagName: string;
    id: string;
    type: string;
    tabIndex: number;
    className: string;
    textContent: string;
    hidden: boolean;
    scrollLeft: number;
    value: string;
    dataset: Record<string, string>;
    style: Record<string, string>;
    attributes: Record<string, string>;
    children: FakeEl[];
    classList: {
      toggle: (name: string, force?: boolean) => boolean;
      contains: (name: string) => boolean;
    };
    setAttribute: (k: string, v: string) => void;
    getAttribute: (k: string) => string | null;
    addEventListener: (type: string, cb: Listener) => void;
    removeEventListener: (type: string, cb: Listener) => void;
    append: (...nodes: FakeEl[]) => void;
    replaceChildren: (...nodes: FakeEl[]) => void;
    remove: () => void;
    getBoundingClientRect: () => { height: number; width: number; top: number; left: number };
    contains: (node: unknown) => boolean;
    closest: () => null;
    focus: () => void;
  }

  let barRectCalls = 0;
  const makeEl = (tagName: string): FakeEl => {
    const listeners = new Map<string, Set<Listener>>();
    const el: FakeEl = {
      tagName: tagName.toUpperCase(),
      id: '',
      type: '',
      tabIndex: 0,
      className: '',
      textContent: '',
      hidden: false,
      scrollLeft: 0,
      value: '',
      dataset: {},
      style: {},
      attributes: {},
      children: [],
      classList: {
        toggle: (_name, force) => Boolean(force),
        contains: () => false,
      },
      setAttribute(k, v) {
        el.attributes[k] = v;
      },
      getAttribute(k) {
        return el.attributes[k] ?? null;
      },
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
      append(...nodes) {
        for (const node of nodes) {
          if (node.tagName === '#FRAGMENT') el.children.push(...node.children);
          else el.children.push(node);
        }
      },
      replaceChildren(...nodes) {
        el.children = [];
        el.append(...nodes);
      },
      remove() {},
      getBoundingClientRect() {
        if (el.id === 'editor-accessory-bar') {
          barRectCalls += 1;
        }
        return { height: 44, width: 390, top: 0, left: 0 };
      },
      contains: (node) => node === el,
      closest: () => null,
      focus() {},
    };
    return el;
  };

  const origDoc = (globalThis as { document?: unknown }).document;
  const origWin = (globalThis as { window?: unknown }).window;
  const fakeInput = makeEl('textarea');
  const fakeVv = {
    width: 390,
    height: 844,
    offsetTop: 0,
    offsetLeft: 0,
    scale: 1,
    addEventListener() {},
    removeEventListener() {},
  };

  (globalThis as { document: unknown }).document = {
    body: makeEl('body'),
    documentElement: makeEl('html'),
    activeElement: fakeInput,
    createElement: (tag: string) => makeEl(tag),
    createDocumentFragment: () => makeEl('#FRAGMENT'),
    addEventListener() {},
    removeEventListener() {},
  };
  (globalThis as { window: unknown }).window = {
    innerHeight: 844,
    visualViewport: fakeVv,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    addEventListener() {},
    removeEventListener() {},
  };

  try {
    const shell = makeEl('div');
    const keyboard = new KeyboardController({
      target: fakeInput as unknown as HTMLElement,
      inputElement: fakeInput as unknown as HTMLTextAreaElement,
      keyboardLock: false,
      onInput: () => {},
    });
    const bar = new AccessoryBar({
      shell: shell as unknown as HTMLElement,
      keyboard,
      initialSettings: createDefaultDeviceSettings(),
    });

    // Open soft keyboard -> unhides bar and shrinks shell without reading getBoundingClientRect()
    fakeVv.height = 500;
    bar.syncViewport();
    expect(bar.isVisible()).toBe(true);
    expect(bar.getVisibleHeight()).toBe(44);
    expect(shell.style.height).toBe('456px');
    expect(barRectCalls).toBe(0);

    bar.dispose();
    keyboard.dispose();
  } finally {
    (globalThis as { document: unknown }).document = origDoc;
    (globalThis as { window: unknown }).window = origWin;
  }
});
