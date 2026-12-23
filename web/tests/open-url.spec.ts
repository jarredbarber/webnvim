import { expect, test, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import {
  openEditor,
  runNvimLua,
  startDaemon,
  waitForCanvasText,
  type DaemonHandle,
} from './helpers';

const NOTICE = '.editor-url-notice';
const URL_A = 'https://example.test/a';

let daemon: DaemonHandle;

test.beforeEach(async ({ context }) => {
  daemon = await startDaemon({ initialContent: `${URL_A}\n` });
  await context.route('https://example.test/**', (route) =>
    route.fulfill({ contentType: 'text/html', body: 'ok' }),
  );
});

test.afterEach(async () => {
  await daemon.stop();
});

/** Replace `window.open` with a recorder, and set what `userActivation.isActive` reports. */
async function stubOpen(page: Page, isActive: boolean): Promise<void> {
  await page.addInitScript((active) => {
    const calls: unknown[][] = [];
    Object.assign(window, { openCalls: calls });
    window.open = (...args) => {
      calls.push(args);
      return null;
    };
    Object.defineProperty(navigator, 'userActivation', { value: { isActive: active } });
  }, isActive);
}

const openCalls = (page: Page): Promise<unknown[][]> =>
  page.evaluate(() => (window as unknown as { openCalls: unknown[][] }).openCalls);

/** Puts the value of a Lua expression in the first buffer line and waits to see it. */
async function expectLua(page: Page, expression: string, text: string): Promise<void> {
  await runNvimLua(page, `vim.api.nvim_buf_set_lines(0, 0, 1, false, { ${expression} })`);
  await waitForCanvasText(page, text);
}

test('gx opens one new tab and reports no error', async ({ page, context }) => {
  await openEditor(page, daemon.url, { expectedText: URL_A });
  await runNvimLua(page, `vim.v.errmsg = ''`);
  const opened = context.waitForEvent('page');
  await page.keyboard.type('gx');
  const tab = await opened;
  await expect(tab).toHaveURL(URL_A);
  await expectLua(page, `'err=[' .. vim.v.errmsg .. ']'`, 'err=[]');
  expect(context.pages()).toHaveLength(2);
  await expect(page.locator(NOTICE)).toHaveCount(0);
});

test('without user activation a notice links the URLs', async ({ page, context }) => {
  await stubOpen(page, false);
  await openEditor(page, daemon.url);
  await expectLua(
    page,
    `'code=' .. vim.ui.open('${URL_A}'):wait().code`,
    'code=0',
  );
  await runNvimLua(page, `vim.ui.open('HTTP://example.test/b')`);
  const links = page.locator(`${NOTICE} a`);
  await expect(links).toHaveText([URL_A, 'http://example.test/b']);
  await expect(links.first()).toHaveAttribute('target', '_blank');
  await expect(links.first()).toHaveAttribute('rel', 'noopener noreferrer');
  expect(await openCalls(page)).toEqual([]);

  const opened = context.waitForEvent('page');
  await links.first().click();
  await expect(await opened).toHaveURL(URL_A);
  await expect(links).toHaveText(['http://example.test/b']);
  await expect(page.locator('textarea:focus')).toHaveCount(1);

  await page.locator(`${NOTICE} button`).click();
  await expect(page.locator(NOTICE)).toHaveCount(0);
  await expect(page.locator('textarea:focus')).toHaveCount(1);
});

for (const isMacApp of [false, true]) {
  const name = isMacApp ? 'the macOS app opens the URL' : 'Safari lists the URL in the notice';
  test(name, async ({ page }) => {
    await stubOpen(page, true);
    await page.addInitScript((app) => {
      Object.defineProperty(navigator, 'vendor', { value: 'Apple Computer, Inc.' });
      if (app) Object.assign(window, { webkit: { messageHandlers: { clipboard: {} } } });
    }, isMacApp);
    await openEditor(page, daemon.url);
    await runNvimLua(page, `vim.ui.open('${URL_A}')`);
    await expect.poll(async () => (await openCalls(page)).length).toBe(isMacApp ? 1 : 0);
    await expect(page.locator(`${NOTICE} a`)).toHaveText(isMacApp ? [] : [URL_A]);
  });
}

test('only http and https URLs reach window.open', async ({ page }) => {
  const config = path.join(daemon.workdir, '.config', 'nvim');
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(
    path.join(config, 'init.lua'),
    "vim.ui.open = function(p) vim.g.passed = (vim.g.passed or '') .. p .. ';' end\n",
  );
  await stubOpen(page, true);
  await openEditor(page, daemon.url);

  await runNvimLua(
    page,
    `for _, p in ipairs({ 'file:///x', 'javascript:alert(1)', '/x' }) do vim.ui.open(p) end`,
  );
  await runNvimLua(page, `vim.ui.open('https://example.test/cmd', { cmd = { 'x' } })`);
  // The page checks the scheme again: send it what the Lua side would never send.
  await runNvimLua(
    page,
    `for _, u in ipairs({ 'javascript:alert(1)', 'file:///x', 'x' }) do require('webnvim.rpc').notify('webnvim_open_url', u) end`,
  );
  await runNvimLua(page, `vim.ui.open('${URL_A}')`);

  await expect.poll(() => openCalls(page)).toEqual([[URL_A, '_blank', 'noopener,noreferrer']]);
  await expectLua(
    page,
    `vim.g.passed`,
    'file:///x;javascript:alert(1);/x;https://example.test/cmd;',
  );
});
