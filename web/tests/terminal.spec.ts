import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { runNvimCommand, runNvimLua, startDaemon, waitForSystemConnected } from './helpers';

test('E2E: nvim_open_term renders nvim_chan_send into the buffer', async ({ page }) => {
  const daemon = await startDaemon();
  const out = path.join(daemon.workdir, 'out.txt');
  try {
    await page.goto(daemon.url, { waitUntil: 'domcontentloaded' });
    await waitForSystemConnected(page);
    await page.locator('#editor-canvas').click();

    // Enough lines to fill the scrollback and many terminal pages.
    await runNvimLua(
      page,
      `local b = vim.api.nvim_create_buf(true, true) vim.api.nvim_set_current_buf(b) ` +
        `_G.chan = vim.api.nvim_open_term(b, {}) ` +
        `for i = 1, 20000 do vim.api.nvim_chan_send(_G.chan, ('\\27[%dmline %d\\27[0m\\r\\n'):format(31 + i % 6, i)) end`,
    );
    const write =
      `vim.wait(2000, function() return vim.fn.search('^line 20000$', 'nw') > 0 end) ` +
      `vim.fn.writefile({ tostring(_G.chan > 0), tostring(vim.fn.search('^line 20000$', 'nw') > 0), vim.bo.buftype }, ${JSON.stringify(out)})`;
    await runNvimLua(page, write);
    await expect
      .poll(() => fs.existsSync(out) && fs.readFileSync(out, 'utf8'), { timeout: 15_000 })
      .toBe('true\ntrue\nterminal\n');

    // The editor still accepts keys, also after it closes the terminal.
    await runNvimCommand(page, ':bwipeout!');
    await runNvimCommand(page, `:call writefile(['alive'], ${JSON.stringify(out)})`);
    await expect.poll(() => fs.readFileSync(out, 'utf8')).toBe('alive\n');
  } finally {
    await daemon.stop();
  }
});

test('E2E: a running terminal job guards the page against close', async ({ page }) => {
  const daemon = await startDaemon();
  const asks = () =>
    page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
  try {
    await page.goto(daemon.url, { waitUntil: 'domcontentloaded' });
    await waitForSystemConnected(page);
    await page.locator('#editor-canvas').click();
    expect(await asks()).toBe(false);

    await runNvimCommand(page, ':terminal cat');
    await expect.poll(asks).toBe(true);
    expect(await page.evaluate(() => window.__webnvim?.hasUnsavedWork())).toBe(false);

    // The job ends, so there is nothing to lose.
    await runNvimCommand(page, ':bwipeout!');
    await expect.poll(asks).toBe(false);
  } finally {
    await daemon.stop();
  }
});
