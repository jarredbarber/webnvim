import { expect, test, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { readFileDuringSave, startDaemon, type DaemonHandle } from './helpers';

test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

let daemon: DaemonHandle;

test.beforeEach(async () => {
  daemon = await startDaemon({ initialContent: 'hello world' });
});

test.afterEach(async () => {
  await daemon.stop();
});

async function openDir(page: Page): Promise<void> {
  await page.goto(`${daemon.url}/mobile/?dir=${encodeURIComponent(daemon.workdir)}`);
  await page.locator('#mobile-browser').waitFor({ state: 'visible' });
}

async function openEntry(page: Page, name: string): Promise<void> {
  await page.locator('.mb-row-main', { hasText: name }).first().tap();
  await page.locator('.cm-content').waitFor({ state: 'visible' });
}

async function append(page: Page, text: string): Promise<void> {
  await page.locator('.cm-content').click();
  await page.keyboard.press('End');
  await page.keyboard.type(text);
}

/** Holds the first request that matches `url` until the returned function runs. */
async function holdFirst(page: Page, url: string): Promise<{ held: () => boolean; release: () => void }> {
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = false;
  await page.route(url, async (route) => {
    if (!held) {
      held = true;
      await gate;
    }
    await route.continue();
  });
  return { held: () => held, release };
}

test('leaving during a save still sends what was typed after it', async ({ page }) => {
  await openDir(page);
  await openEntry(page, 'note.txt');
  const write = await holdFirst(page, '**/api/fs/write*');
  await append(page, ' one');
  await expect.poll(write.held).toBe(true);
  await page.keyboard.type(' two');
  await page.goBack();
  await page.locator('#mobile-browser').waitFor({ state: 'visible' });
  write.release();
  await expect.poll(() => readFileDuringSave(daemon.targetFile)).toBe('hello world one two');
  await openEntry(page, 'note.txt');
  await expect(page.locator('#mobile-status')).toHaveText('saved');
  await expect(page.locator('#mobile-conflict')).toBeHidden();
});

test('a late reload reply does not change the next file', async ({ page }) => {
  fs.writeFileSync(path.join(daemon.workdir, 'other.txt'), 'other', 'utf8');
  await openDir(page);
  await openEntry(page, 'note.txt');
  await page.waitForTimeout(20);
  fs.writeFileSync(daemon.targetFile, 'host change', 'utf8');
  await append(page, ' phone');
  await expect(page.locator('#mobile-status')).toHaveText('conflict');

  const read = await holdFirst(page, '**/api/fs/read?*note.txt*');
  await page.getByRole('button', { name: 'Reload host version' }).click();
  await expect.poll(read.held).toBe(true);
  await page.goBack();
  await openEntry(page, 'other.txt');
  const reply = page.waitForResponse((r) => r.url().includes('/api/fs/read'));
  read.release();
  await reply;
  await page.waitForTimeout(100);
  await expect(page.locator('.cm-content')).toHaveText('other');
});

test('Back leaves Settings and stays in the folder', async ({ page }) => {
  await openDir(page);
  await page.locator('#mb-settings-btn').tap();
  await expect(page.locator('#mobile-browser')).toBeHidden();
  await page.goBack();
  await expect(page.locator('#mobile-browser')).toBeVisible();
  expect(new URL(page.url()).searchParams.get('dir')).toBe(daemon.workdir);
});

test('delete removes the draft of the file', async ({ page }) => {
  await openDir(page);
  const key = `webnvim.mobile.draft.v1:${daemon.targetFile}`;
  await page.evaluate((k) => localStorage.setItem(k, '{}'), key);
  await page.getByRole('button', { name: 'Actions for note.txt' }).tap();
  await page.getByRole('menuitem', { name: 'Delete' }).tap();
  await page.locator('#mb-dialog').getByRole('button', { name: 'Delete', exact: true }).tap();
  await expect(page.locator('#mb-dialog')).toBeHidden();
  expect(await page.evaluate((k) => localStorage.getItem(k), key)).toBeNull();
});

test('search with hidden files on skips .git, and failed opens are not recent', async ({ page }) => {
  fs.mkdirSync(path.join(daemon.workdir, '.git'));
  fs.writeFileSync(path.join(daemon.workdir, '.git', 'needle-ref'), 'x');
  fs.writeFileSync(path.join(daemon.workdir, '.needle'), Buffer.from([0, 1, 2]));
  await openDir(page);
  await page.locator('#mb-hidden-btn').tap();
  await page.locator('#mb-search').fill('needle');
  const rows = page.locator('.mb-row-main');
  await expect(rows).toHaveCount(1);
  await rows.first().tap();
  await expect(page.locator('#mobile-message')).toHaveAttribute('data-error', 'true');
  await page.goBack();
  await expect(page.locator('#mobile-browser')).toBeVisible();
  await expect(page.locator('#mb-recents')).toBeHidden();
});
