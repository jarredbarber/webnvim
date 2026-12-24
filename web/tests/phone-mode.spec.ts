import { devices, expect, test, type CDPSession, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import {
  installMockVisualViewport,
  openEditor,
  readFileDuringSave,
  runNvimCommand,
  setMockVisualViewport,
  startDaemon,
  waitForAnimationFrames,
  waitForAnimationsSettled,
  waitForCanvasText,
  waitForSystemConnected,
  type DaemonHandle,
} from './helpers';

const LINES = Array.from({ length: 200 }, (_, i) => `line ${i + 1} alpha beta`);
const PHONE = { width: 390, height: 844 };
const BAR = '.phone-bar';
const MENU = '.phone-menu';
const LONG_PRESS_MS = 650;

let daemon: DaemonHandle;

test.beforeEach(async () => {
  daemon = await startDaemon({ initialContent: `${LINES.join('\n')}\n` });
  fs.writeFileSync(path.join(daemon.workdir, 'other.txt'), 'other file\n');
});

test.afterEach(async () => {
  await daemon.stop();
});

const expectMode = (page: Page, mode: string): Promise<void> =>
  expect.poll(() => page.evaluate(() => window.__webnvim!.mode())).toBe(mode);

/** The mode is still `mode` after late events had time to arrive. */
async function expectModeStays(page: Page, mode: string): Promise<void> {
  await expectMode(page, mode);
  await page.waitForTimeout(300);
  await expectMode(page, mode);
}

const cursor = (page: Page): Promise<{ row: number; col: number }> =>
  page.evaluate(() => ({
    row: window.__webnvim!.cursorRow(),
    col: window.__webnvim!.cursorCol(),
  }));

const tapButton = (page: Page, name: string): Promise<void> =>
  page.getByRole('button', { name, exact: true }).tap();

/** Runs an Ex command with the Command button and the keyboard. */
async function runEx(page: Page, command: string): Promise<void> {
  await tapButton(page, 'Command');
  await expectMode(page, 'cmdline_normal');
  await page.keyboard.type(command);
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => !window.__webnvim!.mode().startsWith('cmdline'));
}

async function cellCenter(page: Page, row: number, col: number): Promise<{ x: number; y: number }> {
  return page.evaluate(
    (cell) => {
      const rect = document.getElementById('editor-canvas')!.getBoundingClientRect();
      const w = window.__webnvim!;
      const dpr = window.devicePixelRatio;
      return {
        x: rect.left + ((cell.col + 0.5) * w.cellWidth()) / dpr,
        y: rect.top + ((cell.row + 0.5) * w.cellHeight()) / dpr,
      };
    },
    { row, col },
  );
}

async function sendTouch(
  cdp: CDPSession,
  type: 'touchStart' | 'touchMove' | 'touchEnd',
  point?: { x: number; y: number },
): Promise<void> {
  await cdp.send('Input.dispatchTouchEvent', { type, touchPoints: point ? [point] : [] });
}

async function tapCell(page: Page, row: number, col: number): Promise<void> {
  const { x, y } = await cellCenter(page, row, col);
  await page.touchscreen.tap(x, y);
}

/** A long-press at the first cell, with a drag through the other cells before the release. */
async function longPress(page: Page, ...cells: Array<[number, number]>): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await sendTouch(cdp, 'touchStart', await cellCenter(page, ...cells[0]));
  await page.waitForTimeout(LONG_PRESS_MS);
  for (const cell of cells.slice(1)) {
    await sendTouch(cdp, 'touchMove', await cellCenter(page, ...cell));
    await page.waitForTimeout(50);
  }
  await sendTouch(cdp, 'touchEnd');
}

async function openPhone(page: Page): Promise<void> {
  await page.goto(`${daemon.url}/?arg=note.txt`, { waitUntil: 'domcontentloaded' });
  await waitForSystemConnected(page);
  await waitForCanvasText(page, 'line 1 alpha', { row: 0 });
  await waitForAnimationsSettled(page, { mode: 'insert' });
}

async function saved(page: Page): Promise<string[]> {
  await runEx(page, 'silent write');
  return readFileDuringSave(daemon.targetFile).split('\n');
}

test.describe('phone', () => {
  const { userAgent } = devices['Pixel 7'];
  test.use({ viewport: PHONE, hasTouch: true, isMobile: true, userAgent });

  test.beforeEach(async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: daemon.url });
    await openPhone(page);
  });

  test('a file opens in insert mode, and other windows do not', async ({ page }) => {
    await expect(page.locator(`${BAR} .phone-bar-mode`)).toHaveText('insert');
    for (const button of await page.locator(`${BAR} button`).all()) {
      expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }

    await runEx(page, 'help');
    await expectModeStays(page, 'normal');
    await runEx(page, 'close');
    await expectModeStays(page, 'insert');

    // The two ways that a plugin makes a window.
    await runEx(page, 'new | setlocal buftype=nofile');
    await expectModeStays(page, 'normal');
    await runEx(page, 'close');
    await expectModeStays(page, 'insert');
    await runEx(
      page,
      "lua vim.api.nvim_open_win(vim.api.nvim_create_buf(false, true), true, { relative='editor', row=2, col=2, width=20, height=5 })",
    );
    await expectModeStays(page, 'normal');
    await runEx(page, 'close');
    await expectModeStays(page, 'insert');

    await runEx(page, 'edit other.txt');
    await waitForCanvasText(page, 'other file', { row: 0 });
    await expectModeStays(page, 'insert');
  });

  test('a plugin window can start insert mode itself', async ({ page }) => {
    await runEx(page, 'exe "lua vim.cmd.enew()" | setlocal buftype=nofile modifiable');
    await expectModeStays(page, 'normal');
    await runEx(
      page,
      'lua vim.api.nvim_win_set_buf(0, vim.api.nvim_create_buf(false, true)); vim.cmd.startinsert()',
    );
    await expectModeStays(page, 'insert');
  });

  test('a tap moves the cursor and stays in the mode', async ({ page }) => {
    await tapCell(page, 4, 7);
    await expect.poll(() => cursor(page)).toEqual({ row: 4, col: 7 });
    await expectModeStays(page, 'insert');
    await expect(page.locator('#editor-input')).toBeFocused();
    await page.keyboard.type('X');
    expect((await saved(page))[4]).toBe('line 5 Xalpha beta');

    await tapButton(page, 'Normal');
    await expectMode(page, 'normal');
    await expect(page.locator('#editor-input')).toBeFocused();
    await tapCell(page, 6, 2);
    await expect.poll(() => cursor(page)).toEqual({ row: 6, col: 2 });
    await expectModeStays(page, 'normal');
  });

  test('a swipe scrolls and does not select or open the keyboard', async ({ page }) => {
    const cdp = await page.context().newCDPSession(page);
    const start = await cellCenter(page, 25, 10);
    await sendTouch(cdp, 'touchStart', start);
    for (let i = 1; i <= 10; i += 1) {
      await sendTouch(cdp, 'touchMove', { x: start.x + 3 * i, y: start.y - 30 * i });
    }
    await sendTouch(cdp, 'touchEnd');
    await expect
      .poll(() => page.evaluate(() => window.__webnvim!.getRowText(0)))
      .not.toContain('line 1 alpha');
    await expectModeStays(page, 'insert');
    await expect(page.locator(MENU)).toBeHidden();
    await expect(page.locator('#editor-input')).not.toBeFocused();
  });

  test('a long-press selects, a drag extends, and Copy and Cut return to insert', async ({
    page,
  }) => {
    await longPress(page, [2, 7], [2, 9], [2, 11]);
    await expectModeStays(page, 'visual');
    await expect(page.locator(MENU)).toBeVisible();
    await expect(page.locator('#editor-input')).not.toBeFocused();
    await tapButton(page, 'Copy');
    await expect(page.locator(MENU)).toBeHidden();
    await expectModeStays(page, 'insert');
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('alpha');

    // Without a move, the selection stays open after the release.
    await longPress(page, [3, 7]);
    await expectModeStays(page, 'visual');
    await tapButton(page, 'Cut');
    await expectModeStays(page, 'insert');
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('a');
    expect((await saved(page))[3]).toBe('line 4 lpha beta');
  });

  test('Copy and Cut work when the browser refuses a write after the tap', async ({ page }) => {
    // Safari does this to the write of the `+` register.
    await page.evaluate(() => {
      navigator.clipboard.writeText = () => Promise.reject(new Error('refused'));
    });
    const clipboard = (): Promise<string> => page.evaluate(() => navigator.clipboard.readText());
    await longPress(page, [2, 7], [2, 9], [3, 5]);
    await tapButton(page, 'Copy');
    await expect.poll(clipboard).toBe('alpha beta\nline 4');
    await longPress(page, [5, 7], [5, 9], [5, 11]);
    await tapButton(page, 'Cut');
    await expect.poll(clipboard).toBe('alpha');
    expect((await saved(page))[5]).toBe('line 6  beta');
  });

  test('Paste replaces a selection, and inserts at a long-press without a drag', async ({
    page,
  }) => {
    const copy = (text: string): Promise<void> =>
      page.evaluate((value) => navigator.clipboard.writeText(value), text);
    await copy('NEW');
    await longPress(page, [2, 7], [2, 9], [2, 11]);
    await tapButton(page, 'Paste');
    await expect(page.locator(MENU)).toBeHidden();
    await waitForCanvasText(page, 'line 3 NEW beta');
    await expectModeStays(page, 'insert');

    await longPress(page, [3, 7]);
    await tapButton(page, 'Paste');
    await waitForCanvasText(page, 'line 4 NEWalpha beta');
    await expectModeStays(page, 'insert');
    await page.keyboard.type('+');

    await copy('one\ntwo ');
    await longPress(page, [4, 7]);
    await tapButton(page, 'Paste');
    await waitForCanvasText(page, 'two alpha beta');
    expect((await saved(page)).slice(2, 7)).toEqual([
      'line 3 NEW beta',
      'line 4 NEW+alpha beta',
      'line 5 one',
      'two alpha beta',
      'line 6 alpha beta',
    ]);

    // After the end of a line.
    await copy('END');
    await longPress(page, [8, 30]);
    await tapButton(page, 'Paste');
    await waitForCanvasText(page, 'line 8 alpha betaEND');

    await copy('one\ntwo ');
    await runEx(page, 'enew');
    await expectMode(page, 'insert');
    await longPress(page, [0, 0]);
    await tapButton(page, 'Paste');
    await waitForCanvasText(page, 'one', { row: 0 });
    await waitForCanvasText(page, 'two', { row: 1 });
    await expectModeStays(page, 'insert');
  });

  test('the input keeps text, so that iOS repeats a held delete key', async ({ page }) => {
    await tapCell(page, 0, 18);
    const input = page.locator('#editor-input');
    await expect(input).toHaveValue(' ');
    await page.keyboard.type('xy');
    // Text that arrives without a `beforeinput` event, as from some keyboards.
    await page.waitForTimeout(100);
    await input.evaluate((el: HTMLTextAreaElement) => {
      el.value += 'zz';
      el.dispatchEvent(new InputEvent('input', { bubbles: true }));
    });
    await waitForCanvasText(page, 'line 1 alpha betaxyzz', { row: 0 });
    await expect(input).toHaveValue(' ');

    // 4 single characters, then one slow repeat that stands for a word.
    const press = (repeat: boolean): Promise<void> =>
      input.evaluate((el, value) => {
        const init = { key: 'Backspace', repeat: value, bubbles: true, cancelable: true };
        el.dispatchEvent(new KeyboardEvent('keydown', init));
      }, repeat);
    await press(false);
    await page.waitForTimeout(400);
    await press(true);
    await press(true);
    await press(true);
    await waitForCanvasText(page, 'line 1 alpha beta', { row: 0 });
    await page.waitForTimeout(350);
    await press(true);
    await expect(input).toHaveValue(' ');
    expect((await saved(page))[0]).toBe('line 1 alph');
  });

  test('Paste returns to the sticky Normal mode', async ({ page }) => {
    await page.evaluate(() => navigator.clipboard.writeText('NEW'));
    await tapButton(page, 'Normal');
    await expectMode(page, 'normal');
    await longPress(page, [2, 7], [2, 9], [2, 11]);
    await tapButton(page, 'Paste');
    await waitForCanvasText(page, 'line 3 NEW beta');
    await expectModeStays(page, 'normal');
    await longPress(page, [3, 7]);
    await tapButton(page, 'Paste');
    await waitForCanvasText(page, 'line 4 NEWalpha beta');
    await expectModeStays(page, 'normal');
  });

  test('a long-press inside the selection opens the menu again', async ({ page }) => {
    await longPress(page, [2, 7], [2, 9], [4, 11]);
    await expect(page.locator(MENU)).toBeVisible();
    await tapButton(page, 'Copy');
    await expectMode(page, 'insert');
    await longPress(page, [2, 7], [2, 9], [4, 11]);
    await expect(page.locator(MENU)).toBeVisible();

    // A swipe closes the menu and keeps the selection.
    const cdp = await page.context().newCDPSession(page);
    const start = await cellCenter(page, 20, 10);
    await sendTouch(cdp, 'touchStart', start);
    await sendTouch(cdp, 'touchMove', { x: start.x, y: start.y - 15 });
    await sendTouch(cdp, 'touchEnd');
    await expect(page.locator(MENU)).toBeHidden();
    await expectMode(page, 'visual');

    await longPress(page, [3, 2]);
    await expect(page.locator(MENU)).toBeVisible();
    await tapButton(page, 'Cut');
    await expectModeStays(page, 'insert');
    expect((await saved(page))[2]).toBe('line 3  beta');

    // Outside the selection, it starts a new one.
    await longPress(page, [5, 7], [5, 9]);
    await longPress(page, [8, 7], [8, 8]);
    await expect(page.locator(MENU)).toBeVisible();
    await tapButton(page, 'Cut');
    await expectModeStays(page, 'insert');
    const lines = await saved(page);
    expect(lines[5]).toBe('line 8 alpha beta');
    expect(lines[8]).toBe('line 11lpha beta');
  });

  test('a tap cancels the selection and returns to the mode before it', async ({ page }) => {
    await longPress(page, [2, 7], [2, 11]);
    await expect(page.locator(MENU)).toBeVisible();
    await tapCell(page, 12, 3);
    await expect(page.locator(MENU)).toBeHidden();
    await expectModeStays(page, 'insert');
    expect(await cursor(page)).toEqual({ row: 12, col: 3 });

    await tapButton(page, 'Normal');
    await expectMode(page, 'normal');
    await longPress(page, [2, 7], [2, 11]);
    await expectMode(page, 'visual');
    await tapCell(page, 14, 3);
    await expectModeStays(page, 'normal');
  });

  test('Command returns to insert mode when it runs and when it is cancelled', async ({ page }) => {
    await runEx(page, 'let g:x = 1');
    await expectModeStays(page, 'insert');
    await tapButton(page, 'Command');
    await expectMode(page, 'cmdline_normal');
    await page.keyboard.press('Escape');
    await expectModeStays(page, 'insert');
    // Text that is typed directly after the button goes to the command line.
    await page.evaluate(() => {
      const press = (key: string): boolean =>
        window.dispatchEvent(new KeyboardEvent('keydown', { key, cancelable: true }));
      document.querySelectorAll<HTMLButtonElement>('.phone-bar button')[2].click();
      for (const key of ['5', 'd', 'Enter']) press(key);
    });
    await expectModeStays(page, 'insert');
    expect((await saved(page))[4]).toBe('line 6 alpha beta');
  });

  test('Normal stays on after a buffer change, until Insert', async ({ page }) => {
    await tapButton(page, 'Normal');
    await expectMode(page, 'normal');
    await runEx(page, 'edit other.txt');
    await waitForCanvasText(page, 'other file', { row: 0 });
    await expectModeStays(page, 'normal');
    await tapButton(page, 'Insert');
    await expectModeStays(page, 'insert');
    await runEx(page, 'edit note.txt');
    await expectModeStays(page, 'insert');

    // Every button also works from a command line, a selection and a hit-enter prompt.
    await tapButton(page, 'Command');
    await expectMode(page, 'cmdline_normal');
    await tapButton(page, 'Normal');
    await expectModeStays(page, 'normal');
    await longPress(page, [2, 7]);
    await expectMode(page, 'visual');
    await tapButton(page, 'Insert');
    await expectModeStays(page, 'insert');
    await longPress(page, [2, 7]);
    await expectMode(page, 'visual');
    await tapButton(page, 'Normal');
    await expectModeStays(page, 'normal');
    await runEx(page, 'echo "a\\nb\\nc"');
    await waitForCanvasText(page, 'Press ENTER');
    await tapButton(page, 'Insert');
    await expectModeStays(page, 'insert');
    await runEx(page, 'for i in range(200) | echo i | endfor');
    await waitForCanvasText(page, '-- More --');
    await tapButton(page, 'Command');
    await expectMode(page, 'cmdline_normal');
    await page.keyboard.press('Escape');
    await expectModeStays(page, 'insert');
  });

  // Neovim does not report `blocking` for a prompt that a timer or a plugin opens.
  for (const [button, mode] of [
    ['Insert', 'insert'],
    ['Normal', 'normal'],
    ['Command', 'cmdline_normal'],
  ]) {
    test(`${button} closes the prompt of a message from a timer`, async ({ page }) => {
      await runEx(page, 'lua vim.defer_fn(function() vim.notify("a\\nb\\nc") end, 500)');
      await expectMode(page, 'insert');
      await waitForCanvasText(page, 'Press ENTER');
      await tapButton(page, button);
      await expectModeStays(page, mode);
    });
  }

  test('buttons and long-press ignore key maps', async ({ page }) => {
    await runEx(
      page,
      'nnoremap : ;| nnoremap v <Nop>| inoremap <C-o> XX| inoremap <Esc> <Nop>| xnoremap " <Nop>',
    );
    await tapButton(page, 'Normal');
    await expectModeStays(page, 'normal');
    await tapButton(page, 'Command');
    await expectMode(page, 'cmdline_normal');
    await page.keyboard.press('Escape');
    await expectMode(page, 'normal');
    await longPress(page, [2, 7], [2, 11]);
    await expectMode(page, 'visual');
    await tapButton(page, 'Insert');
    await expectModeStays(page, 'insert');
    await longPress(page, [2, 7], [2, 11]);
    await expectMode(page, 'visual');
    await tapButton(page, 'Cut');
    await expectModeStays(page, 'insert');
    const lines = await saved(page);
    expect(lines[2]).toBe('line 3  beta');
    expect(lines.join('\n')).not.toContain('XX');
  });

  test('the mouse is on in every mode', async ({ page }) => {
    await runEx(page, 'put =&mouse');
    await waitForCanvasText(page, 'a', { row: 1 });
    expect((await saved(page))[1]).toBe('a');
  });
});

test('the grid fits above the on-screen keyboard', async ({ browser }) => {
  const context = await browser.newContext({ viewport: PHONE, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  await installMockVisualViewport(page, PHONE);
  await openPhone(page);
  const rows = await page.evaluate(() => window.__webnvim!.rows());
  await setMockVisualViewport(page, { height: 500, offsetTop: 40 });
  await expect.poll(() => page.evaluate(() => window.__webnvim!.rows())).toBeLessThan(rows);
  await waitForAnimationFrames(page);
  const bar = (await page.locator(BAR).boundingBox())!;
  const canvas = (await page.locator('#editor-canvas').boundingBox())!;
  expect(bar.y).toBe(40);
  expect(canvas.y).toBe(84);
  expect(canvas.y + canvas.height).toBe(540);
  await context.close();
});

test('a desktop viewport has no top bar and starts in normal mode', async ({ page }) => {
  await openEditor(page, daemon.url, { width: 1024, height: 700, expectedText: 'line 1 alpha' });
  await expect(page.locator(BAR)).toHaveCount(0);
  await expect(page.locator('#editor-input')).toHaveValue('');
  await expectModeStays(page, 'normal');

  // `lazy.nvim` removes the webnvim directory from 'runtimepath'.
  await runNvimCommand(page, ':set runtimepath=$VIMRUNTIME');

  // The mode follows the size of the window.
  await page.setViewportSize(PHONE);
  await expect(page.locator(BAR)).toBeVisible();
  await expectModeStays(page, 'insert');
  await page.setViewportSize({ width: 1024, height: 700 });
  await expect(page.locator(BAR)).toHaveCount(0);
});
