import { expect, test, type Page } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readFileDuringSave, startDaemon, type DaemonHandle } from './helpers';

const PHONE = { width: 390, height: 844 };

test.use({ hasTouch: true, viewport: PHONE });

const DAEMON_BIN = process.env.CARGO_TARGET_DIR
  ? path.join(process.env.CARGO_TARGET_DIR, 'debug', 'webnvim-daemon')
  : undefined;

let daemon: DaemonHandle;

test.beforeEach(async () => {
  daemon = await startDaemon({ initialContent: 'hello world', daemonBin: DAEMON_BIN });
});

test.afterEach(async () => {
  if (daemon) await daemon.stop();
});

async function openBrowser(page: Page, dir?: string): Promise<string[]> {
  await page.setViewportSize(PHONE);
  const requested: string[] = [];
  page.on('request', (req) => requested.push(req.url()));
  const url = dir
    ? `${daemon.url}/mobile/?dir=${encodeURIComponent(dir)}`
    : `${daemon.url}/mobile/`;
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.locator('#mobile-browser').waitFor({ state: 'visible', timeout: 10_000 });
  return requested;
}

async function waitForEntry(page: Page, name: string): Promise<void> {
  await page.locator('.mb-row-main', { hasText: name }).first().waitFor({ state: 'visible' });
}

test('opens at workspace root, reopens at last folder, shows recents, and loads zero WASM or /ws', async ({
  page,
}) => {
  const subDir = path.join(daemon.workdir, 'docs');
  fs.mkdirSync(subDir);
  const nestedFile = path.join(subDir, 'guide.md');
  fs.writeFileSync(nestedFile, '# Guide\n', 'utf8');

  const wsUrls: string[] = [];
  page.on('websocket', (ws) => wsUrls.push(ws.url()));

  const requested = await openBrowser(page);
  await waitForEntry(page, 'docs');
  expect(requested.some((u) => /nvim\.wasm|nvim\.data|webnvim_wasm_bg-/.test(u))).toBe(false);
  expect(wsUrls).toHaveLength(0);

  // Navigate into docs and open guide.md
  await page.locator('.mb-row-main', { hasText: 'docs' }).tap();
  await expect(page).toHaveURL(/dir=/);
  await waitForEntry(page, 'guide.md');

  await page.locator('.mb-row-main', { hasText: 'guide.md' }).tap();
  await page.locator('.cm-content').waitFor({ state: 'visible' });

  // Reopen /mobile/ without query params -> opens at last folder (docs) with guide.md in recents
  await page.goto(`${daemon.url}/mobile/`, { waitUntil: 'domcontentloaded' });
  await page.locator('#mobile-browser').waitFor({ state: 'visible' });
  await expect(page.locator('#mb-breadcrumbs')).toContainText('docs');
  await expect(page.locator('#mb-recents')).toContainText('guide.md');
  expect(wsUrls).toHaveLength(0);
});

test('phone viewport: browse to nested file, edit it, and go back to same folder and scroll position', async ({
  page,
}) => {
  const deepDir = path.join(daemon.workdir, 'nested');
  fs.mkdirSync(deepDir);
  for (let i = 0; i < 60; i += 1) {
    fs.writeFileSync(path.join(deepDir, `file-${String(i).padStart(3, '0')}.txt`), `body ${i}`, 'utf8');
  }

  await openBrowser(page, daemon.workdir);
  await waitForEntry(page, 'nested');

  await page.locator('.mb-row-main', { hasText: 'nested' }).tap();
  await waitForEntry(page, 'file-000.txt');

  // Scroll down to mid-list
  const scroller = page.locator('#mb-scroll');
  await scroller.evaluate((el) => {
    el.scrollTop = 900;
  });
  await page.waitForTimeout(100);
  const savedScroll = await scroller.evaluate((el) => el.scrollTop);
  expect(savedScroll).toBeGreaterThan(700);

  // Open a visible row at the scrolled position
  const targetName = 'file-020.txt';
  const targetBtn = page.locator('.mb-row-main', { hasText: targetName });
  await expect(targetBtn).toBeVisible();
  await targetBtn.tap();

  await page.locator('.cm-content').waitFor({ state: 'visible' });
  await page.locator('.cm-content').click();
  await page.keyboard.press('End');
  await page.keyboard.type(' edited');
  await expect
    .poll(() => fs.readFileSync(path.join(deepDir, targetName), 'utf8'))
    .toContain(' edited');

  // Browser Back returns to same folder and scroll position
  await page.goBack();
  await page.locator('#mobile-browser').waitFor({ state: 'visible' });
  await expect(page.locator('#mb-breadcrumbs')).toContainText('nested');
  await expect
    .poll(() => scroller.evaluate((el, expected) => Math.abs(el.scrollTop - expected), savedScroll))
    .toBeLessThan(10);
});

test('breadcrumbs, folders-first sorting, sort mode toggle, and hidden toggle', async ({
  page,
}) => {
  const dirA = path.join(daemon.workdir, 'z-folder');
  fs.mkdirSync(dirA);
  fs.mkdirSync(path.join(dirA, 'child'));
  const oldFile = path.join(daemon.workdir, 'alpha.txt');
  const newFile = path.join(daemon.workdir, 'beta.txt');
  const hiddenFile = path.join(daemon.workdir, '.secret');
  fs.writeFileSync(oldFile, 'old', 'utf8');
  fs.writeFileSync(newFile, 'new', 'utf8');
  fs.writeFileSync(hiddenFile, 'shh', 'utf8');
  const oldTime = new Date(Date.now() - 60_000);
  const newTime = new Date();
  fs.utimesSync(oldFile, oldTime, oldTime);
  fs.utimesSync(newFile, newTime, newTime);

  await openBrowser(page, daemon.workdir);
  await waitForEntry(page, 'z-folder');

  // Folders come first; hidden file stays hidden by default
  const namesByDefault = await page.locator('.mb-row-name').allTextContents();
  expect(namesByDefault[0]).toBe('z-folder');
  expect(namesByDefault).not.toContain('.secret');
  expect(namesByDefault.indexOf('alpha.txt')).toBeLessThan(namesByDefault.indexOf('beta.txt'));

  // Sort by modified time -> folders still first, newest file before older file
  await page.getByRole('button', { name: /sort/i }).tap();
  await expect
    .poll(async () => {
      const names = await page.locator('.mb-row-name').allTextContents();
      return names[0] === 'z-folder' && names.indexOf('beta.txt') < names.indexOf('alpha.txt');
    })
    .toBe(true);

  // Toggle hidden files on -> .secret appears
  await page.getByRole('button', { name: /hidden/i }).tap();
  await expect(page.locator('.mb-row-name', { hasText: '.secret' })).toBeVisible();

  // Enter nested folder and jump back via breadcrumb
  await page.locator('.mb-row-main', { hasText: 'z-folder' }).tap();
  await waitForEntry(page, 'child');
  const workdirBase = path.basename(daemon.workdir);
  await page.locator('#mb-breadcrumbs button', { hasText: workdirBase }).tap();
  await waitForEntry(page, 'alpha.txt');
});

test('rg name search finds subfolder files, respects hidden and ignore, and opens on tap', async ({
  page,
}) => {
  fs.mkdirSync(path.join(daemon.workdir, '.git'));
  fs.writeFileSync(path.join(daemon.workdir, '.gitignore'), 'ignored-dir/\n', 'utf8');
  fs.mkdirSync(path.join(daemon.workdir, 'ignored-dir'));
  fs.writeFileSync(path.join(daemon.workdir, 'ignored-dir', 'skip-me.txt'), 'skip', 'utf8');

  const sub = path.join(daemon.workdir, 'sub', 'deep');
  fs.mkdirSync(sub, { recursive: true });
  const target = path.join(sub, 'needle-note.md');
  fs.writeFileSync(target, 'found it', 'utf8');
  fs.writeFileSync(path.join(daemon.workdir, '.hidden-needle'), 'secret', 'utf8');

  await openBrowser(page, daemon.workdir);
  await waitForEntry(page, 'sub');

  const search = page.getByRole('searchbox', { name: /search files/i });
  await search.fill('needle');

  await expect(page.locator('.mb-row-name', { hasText: 'needle-note.md' })).toBeVisible({
    timeout: 10_000,
  });
  await expect(page.locator('.mb-row-name', { hasText: '.hidden-needle' })).toHaveCount(0);

  // Ignored file is excluded
  await search.fill('skip-me');
  await page.waitForTimeout(300);
  await expect(page.locator('.mb-row-name', { hasText: 'skip-me.txt' })).toHaveCount(0);

  // Hidden toggle applies to search too
  await page.getByRole('button', { name: /hidden/i }).tap();
  await search.fill('needle');
  await expect(page.locator('.mb-row-name', { hasText: '.hidden-needle' })).toBeVisible({
    timeout: 10_000,
  });

  // Tapping result opens the file in the editor
  await page.locator('.mb-row-main', { hasText: 'needle-note.md' }).tap();
  await page.locator('.cm-content').waitFor({ state: 'visible' });
  await expect(page.locator('.cm-content')).toContainText('found it');
});

test('missing rg shows notice and filters current folder only', async ({ page }) => {
  const emptyBin = fs.mkdtempSync(path.join(os.tmpdir(), 'webnvim-no-rg-'));
  const noRgDaemon = await startDaemon({
    daemonBin: DAEMON_BIN,
    env: { PATH: emptyBin },
  });
  try {
    fs.writeFileSync(path.join(noRgDaemon.workdir, 'here-match.txt'), 'local', 'utf8');
    const sub = path.join(noRgDaemon.workdir, 'sub');
    fs.mkdirSync(sub);
    fs.writeFileSync(path.join(sub, 'deep-match.txt'), 'nested', 'utf8');

    await page.goto(`${noRgDaemon.url}/mobile/?dir=${encodeURIComponent(noRgDaemon.workdir)}`, {
      waitUntil: 'domcontentloaded',
    });
    await page.locator('#mobile-browser').waitFor({ state: 'visible' });
    await waitForEntry(page, 'here-match.txt');

    await page.getByRole('searchbox', { name: /search files/i }).fill('match');
    await expect(page.locator('#mb-notice')).toContainText(/rg|ripgrep/i);
    await expect(page.locator('.mb-row-name', { hasText: 'here-match.txt' })).toBeVisible();
    await expect(page.locator('.mb-row-name', { hasText: 'deep-match.txt' })).toHaveCount(0);
  } finally {
    await noRgDaemon.stop();
    fs.rmSync(emptyBin, { recursive: true, force: true });
  }
});

test('new search cancels previous rg process and caps displayed results', async ({ page }) => {
  const fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), 'webnvim-slow-rg-'));
  const fakeRg = path.join(fakeBin, 'rg');
  fs.writeFileSync(fakeRg, '#!/bin/sh\nexec sleep 10\n', { mode: 0o755 });

  const slowDaemon = await startDaemon({
    daemonBin: DAEMON_BIN,
    env: { PATH: `${fakeBin}:${process.env.PATH ?? ''}` },
  });
  try {
    const sentFrames: Array<{ method?: string; params?: { stream_id?: number } }> = [];
    page.on('websocket', (ws) => {
      ws.on('framesent', (ev) => {
        try {
          sentFrames.push(JSON.parse(String(ev.payload)));
        } catch {
          // ignore
        }
      });
    });

    await page.goto(`${slowDaemon.url}/mobile/?dir=${encodeURIComponent(slowDaemon.workdir)}`, {
      waitUntil: 'domcontentloaded',
    });
    await page.locator('#mobile-browser').waitFor({ state: 'visible' });
    await waitForEntry(page, 'note.txt');

    const search = page.getByRole('searchbox', { name: /search files/i });
    await search.fill('first');
    await expect
      .poll(() => sentFrames.some((f) => f.method === 'spawn_start'))
      .toBe(true);
    const firstStreamId = sentFrames.find((f) => f.method === 'spawn_start')?.params?.stream_id;
    expect(typeof firstStreamId).toBe('number');

    await search.fill('second');
    await expect
      .poll(() =>
        sentFrames.some(
          (f) => f.method === 'spawn_kill' && f.params?.stream_id === firstStreamId,
        ),
      )
      .toBe(true);
  } finally {
    await slowDaemon.stop();
    fs.rmSync(fakeBin, { recursive: true, force: true });
  }

  // Now verify result capping with real rg on the default daemon
  const manyDir = path.join(daemon.workdir, 'many-matches');
  fs.mkdirSync(manyDir);
  for (let i = 0; i < 240; i += 1) {
    fs.writeFileSync(path.join(manyDir, `match-${String(i).padStart(3, '0')}.txt`), 'x', 'utf8');
  }
  await openBrowser(page, manyDir);
  await waitForEntry(page, 'match-000.txt');

  await page.getByRole('searchbox', { name: /search files/i }).fill('match-');
  await expect(page.locator('#mb-notice')).toContainText(/200/);
});

test('create, rename, move, duplicate (files only), delete, and collisions never replace existing entries', async ({
  page,
}) => {
  const destDir = path.join(daemon.workdir, 'dest');
  fs.mkdirSync(destDir);
  const existing = path.join(daemon.workdir, 'existing.txt');
  fs.writeFileSync(existing, 'keep-existing', 'utf8');
  const existingInDest = path.join(destDir, 'renamed.txt');
  fs.writeFileSync(existingInDest, 'keep-dest', 'utf8');

  await openBrowser(page, daemon.workdir);
  await waitForEntry(page, 'dest');

  const dialog = page.locator('#mb-dialog');

  // Create new file
  await page.getByRole('button', { name: 'New file' }).tap();
  await dialog.getByRole('textbox', { name: /file name/i }).fill('created.txt');
  await dialog.getByRole('button', { name: 'Create', exact: true }).tap();
  await expect.poll(() => fs.existsSync(path.join(daemon.workdir, 'created.txt'))).toBe(true);
  await waitForEntry(page, 'created.txt');

  // Create colliding file -> error, existing unchanged
  await page.getByRole('button', { name: 'New file' }).tap();
  await dialog.getByRole('textbox', { name: /file name/i }).fill('existing.txt');
  await dialog.getByRole('button', { name: 'Create', exact: true }).tap();
  await expect(page.locator('#mb-dialog-error')).toBeVisible();
  expect(fs.readFileSync(existing, 'utf8')).toBe('keep-existing');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).tap();

  // Create new folder
  await page.getByRole('button', { name: 'New folder' }).tap();
  await dialog.getByRole('textbox', { name: /folder name/i }).fill('empty-dir');
  await dialog.getByRole('button', { name: 'Create', exact: true }).tap();
  await expect.poll(() => fs.statSync(path.join(daemon.workdir, 'empty-dir')).isDirectory()).toBe(
    true,
  );
  await waitForEntry(page, 'empty-dir');

  // Folder action menu has NO duplicate action
  await page.getByRole('button', { name: 'Actions for empty-dir' }).tap();
  await expect(page.getByRole('menuitem', { name: 'Rename' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Move' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Delete' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Duplicate' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Close menu' }).tap();

  // Write content to created.txt so we can verify duplicate/rename/move content integrity
  fs.writeFileSync(path.join(daemon.workdir, 'created.txt'), 'created-body', 'utf8');

  // Duplicate colliding with existing.txt -> error, both unchanged
  await page.getByRole('button', { name: 'Actions for created.txt' }).tap();
  await page.getByRole('menuitem', { name: 'Duplicate' }).tap();
  await dialog.getByRole('textbox', { name: /name/i }).fill('existing.txt');
  await dialog.getByRole('button', { name: 'Duplicate', exact: true }).tap();
  await expect(page.locator('#mb-dialog-error')).toBeVisible();
  expect(fs.readFileSync(existing, 'utf8')).toBe('keep-existing');
  expect(fs.readFileSync(path.join(daemon.workdir, 'created.txt'), 'utf8')).toBe('created-body');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).tap();

  // Duplicate to a new name
  await page.getByRole('button', { name: 'Actions for created.txt' }).tap();
  await page.getByRole('menuitem', { name: 'Duplicate' }).tap();
  await dialog.getByRole('textbox', { name: /name/i }).fill('cloned.txt');
  await dialog.getByRole('button', { name: 'Duplicate', exact: true }).tap();
  await expect
    .poll(() => readFileDuringSave(path.join(daemon.workdir, 'cloned.txt')))
    .toBe('created-body');
  await waitForEntry(page, 'cloned.txt');

  // Rename colliding with existing.txt -> error, both unchanged
  await page.getByRole('button', { name: 'Actions for created.txt' }).tap();
  await page.getByRole('menuitem', { name: 'Rename' }).tap();
  await dialog.getByRole('textbox', { name: /name/i }).fill('existing.txt');
  await dialog.getByRole('button', { name: 'Rename', exact: true }).tap();
  await expect(page.locator('#mb-dialog-error')).toBeVisible();
  expect(fs.readFileSync(existing, 'utf8')).toBe('keep-existing');
  expect(fs.readFileSync(path.join(daemon.workdir, 'created.txt'), 'utf8')).toBe('created-body');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).tap();

  // Rename to renamed.txt
  await page.getByRole('button', { name: 'Actions for created.txt' }).tap();
  await page.getByRole('menuitem', { name: 'Rename' }).tap();
  await dialog.getByRole('textbox', { name: /name/i }).fill('renamed.txt');
  await dialog.getByRole('button', { name: 'Rename', exact: true }).tap();
  await expect.poll(() => fs.existsSync(path.join(daemon.workdir, 'renamed.txt'))).toBe(true);
  await waitForEntry(page, 'renamed.txt');

  // Move colliding with dest/renamed.txt -> error, both unchanged
  await page.getByRole('button', { name: 'Actions for renamed.txt' }).tap();
  await page.getByRole('menuitem', { name: 'Move' }).tap();
  await dialog.getByRole('textbox', { name: /destination folder/i }).fill(destDir);
  await dialog.getByRole('button', { name: 'Move', exact: true }).tap();
  await expect(page.locator('#mb-dialog-error')).toBeVisible();
  expect(fs.readFileSync(existingInDest, 'utf8')).toBe('keep-dest');
  expect(fs.readFileSync(path.join(daemon.workdir, 'renamed.txt'), 'utf8')).toBe('created-body');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).tap();

  // Delete asks confirmation naming the entry
  await page.getByRole('button', { name: 'Actions for cloned.txt' }).tap();
  await page.getByRole('menuitem', { name: 'Delete' }).tap();
  await expect(dialog).toContainText('cloned.txt');
  await dialog.getByRole('button', { name: 'Delete', exact: true }).tap();
  await expect.poll(() => fs.existsSync(path.join(daemon.workdir, 'cloned.txt'))).toBe(false);

  // Move renamed.txt to empty-dir succeeds
  const targetDir = path.join(daemon.workdir, 'empty-dir');
  await page.getByRole('button', { name: 'Actions for renamed.txt' }).tap();
  await page.getByRole('menuitem', { name: 'Move' }).tap();
  await dialog.getByRole('textbox', { name: /destination folder/i }).fill(targetDir);
  await dialog.getByRole('button', { name: 'Move', exact: true }).tap();
  await expect
    .poll(() => fs.existsSync(path.join(targetDir, 'renamed.txt')))
    .toBe(true);

  // Delete non-empty folder fails with clear message
  await page.getByRole('button', { name: 'Actions for empty-dir' }).tap();
  await page.getByRole('menuitem', { name: 'Delete' }).tap();
  await dialog.getByRole('button', { name: 'Delete', exact: true }).tap();
  await expect(page.locator('#mb-dialog-error')).toContainText(/not empty/i);
  expect(fs.existsSync(targetDir)).toBe(true);
});

test('renaming or moving a file preserves its unsaved offline draft', async ({ page }) => {
  const original = path.join(daemon.workdir, 'draft-orig.txt');
  fs.writeFileSync(original, 'base', 'utf8');

  await openBrowser(page, daemon.workdir);
  await waitForEntry(page, 'draft-orig.txt');
  await page.locator('.mb-row-main', { hasText: 'draft-orig.txt' }).tap();
  await page.locator('.cm-content').waitFor({ state: 'visible' });

  let offline = true;
  await page.route('**/api/fs/write*', async (route) => {
    if (offline) {
      await route.abort('internetdisconnected');
      return;
    }
    await route.continue();
  });

  await page.locator('.cm-content').click();
  await page.keyboard.press('End');
  await page.keyboard.type(' unsaved');
  await expect(page.locator('#mobile-status')).toHaveText('offline');

  // Go back to browser and rename the file
  const dialog = page.locator('#mb-dialog');
  await page.goBack();
  await page.locator('#mobile-browser').waitFor({ state: 'visible' });
  await page.getByRole('button', { name: 'Actions for draft-orig.txt' }).tap();
  await page.getByRole('menuitem', { name: 'Rename' }).tap();
  await dialog.getByRole('textbox', { name: /name/i }).fill('draft-renamed.txt');
  await dialog.getByRole('button', { name: 'Rename', exact: true }).tap();
  await waitForEntry(page, 'draft-renamed.txt');

  // Also move the file while still offline and confirm draft follows it
  const subDir = path.join(daemon.workdir, 'moved-drafts');
  fs.mkdirSync(subDir);
  await page.getByRole('button', { name: 'Actions for draft-renamed.txt' }).tap();
  await page.getByRole('menuitem', { name: 'Move' }).tap();
  await dialog.getByRole('textbox', { name: /destination folder/i }).fill(subDir);
  await dialog.getByRole('button', { name: 'Move', exact: true }).tap();
  await expect(dialog).toBeHidden();
  expect(fs.existsSync(path.join(subDir, 'draft-renamed.txt'))).toBe(true);

  // Reopen under new path -> unsaved draft restored and syncs when back online
  await page.goto(`${daemon.url}/mobile/?dir=${encodeURIComponent(subDir)}`, {
    waitUntil: 'domcontentloaded',
  });
  await waitForEntry(page, 'draft-renamed.txt');
  await page.locator('.mb-row-main', { hasText: 'draft-renamed.txt' }).tap();
  await page.locator('.cm-content').waitFor({ state: 'visible' });
  await expect(page.locator('.cm-content')).toContainText('base unsaved');

  offline = false;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect
    .poll(() => fs.readFileSync(path.join(subDir, 'draft-renamed.txt'), 'utf8'))
    .toBe('base unsaved');
});

test('unreadable folder and broken symlink show errors or marks while list remains usable', async ({
  page,
}) => {
  const locked = path.join(daemon.workdir, 'locked');
  fs.mkdirSync(locked);
  fs.writeFileSync(path.join(locked, 'secret.txt'), 'hidden', 'utf8');
  fs.symlinkSync('/nonexistent/target/file', path.join(daemon.workdir, 'broken-link'));
  fs.writeFileSync(path.join(daemon.workdir, 'ok.txt'), 'readable', 'utf8');
  fs.chmodSync(locked, 0o000);
  try {
    await openBrowser(page, daemon.workdir);
    await waitForEntry(page, 'broken-link');
    await expect(page.locator('.mb-row', { hasText: 'broken-link' })).toContainText(/broken/i);
    await expect(page.locator('.mb-row-main', { hasText: 'ok.txt' })).toBeVisible();

    await page.locator('.mb-row-main', { hasText: 'locked' }).tap();
    await expect(page.locator('#mb-notice')).toContainText(/permission|EACCES/i);

    // Breadcrumb still works to return to parent
    await page.locator('#mb-breadcrumbs button', { hasText: path.basename(daemon.workdir) }).tap();
    await waitForEntry(page, 'ok.txt');
  } finally {
    fs.chmodSync(locked, 0o755);
  }
});

test('5,000-entry folder uses windowed rendering and scrolls smoothly on phone viewport', async ({
  page,
}) => {
  const bigDir = path.join(daemon.workdir, 'big');
  fs.mkdirSync(bigDir);
  for (let i = 0; i < 5000; i += 1) {
    fs.writeFileSync(path.join(bigDir, `f-${String(i).padStart(4, '0')}.txt`), '', 'utf8');
  }

  await openBrowser(page, bigDir);
  await waitForEntry(page, 'f-0000.txt');

  // Must not render all 5,000 rows in the DOM
  const initialRowCount = await page.locator('.mb-row').count();
  expect(initialRowCount).toBeGreaterThan(5);
  expect(initialRowCount).toBeLessThan(120);

  // Scroll to row 50 (50 * 52 = 2600px) and verify f-0050.txt sits at the top of the viewport.
  const scroller = page.locator('#mb-scroll');
  await scroller.evaluate((el) => {
    el.scrollTop = 2600;
  });
  await expect(page.locator('.mb-row-name', { hasText: 'f-0050.txt' })).toBeVisible();
  const topOffset = await page.evaluate(() => {
    const scrollerRect = document.getElementById('mb-scroll')!.getBoundingClientRect();
    const row = [...document.querySelectorAll('.mb-row')].find((r) =>
      r.textContent?.includes('f-0050.txt'),
    );
    return row ? Math.abs(row.getBoundingClientRect().top - scrollerRect.top) : 9999;
  });
  expect(topOffset).toBeLessThan(8);

  // Scroll to bottom and confirm last entry renders
  await scroller.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await expect(page.locator('.mb-row-name', { hasText: 'f-4999.txt' })).toBeVisible();
  const bottomRowCount = await page.locator('.mb-row').count();
  expect(bottomRowCount).toBeLessThan(120);
});

test('every interactive touch target is at least 44px and long press opens action menu', async ({
  page,
}) => {
  await openBrowser(page, daemon.workdir);
  await waitForEntry(page, 'note.txt');

  const smallTargets = await page.evaluate(() => {
    const root = document.getElementById('mobile-browser');
    if (!root) return ['missing #mobile-browser'];
    const els = root.querySelectorAll<HTMLElement>('button, input, a, [role="menuitem"]');
    const bad: string[] = [];
    for (const el of els) {
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      if (rect.height < 44 || rect.width < 44) {
        bad.push(`${el.tagName}(${el.textContent?.trim() || el.getAttribute('aria-label')}): ${Math.round(rect.width)}x${Math.round(rect.height)}`);
      }
    }
    return bad;
  });
  expect(smallTargets).toEqual([]);

  // Header controls stay compact on single lines without wrapping or horizontal overflow at phone width.
  const layoutIssues = await page.evaluate(() => {
    const issues: string[] = [];
    const top = document.querySelector('.mb-top');
    if (top && top.scrollWidth > top.clientWidth + 1) {
      issues.push(`.mb-top overflows horizontally (${top.scrollWidth} > ${top.clientWidth})`);
    }
    for (const selector of ['.mb-header-row', '.mb-search-row']) {
      const row = document.querySelector(selector);
      if (!row) {
        issues.push(`missing ${selector}`);
        continue;
      }
      const rect = row.getBoundingClientRect();
      if (rect.height > 48) {
        issues.push(`${selector} wrapped/too tall (${Math.round(rect.height)}px)`);
      }
    }
    return issues;
  });
  expect(layoutIssues).toEqual([]);

  // Long press via pointerdown held > 500ms opens menu
  const rowMain = page.locator('.mb-row-main', { hasText: 'note.txt' });
  const box = await rowMain.boundingBox();
  expect(box).not.toBeNull();
  const cx = box!.x + box!.width / 2;
  const cy = box!.y + box!.height / 2;
  await page.evaluate(
    async ({ x, y }) => {
      const el = document.elementFromPoint(x, y);
      if (!el) throw new Error('no element');
      el.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          pointerId: 1,
          pointerType: 'touch',
          clientX: x,
          clientY: y,
          isPrimary: true,
        }),
      );
      await new Promise((r) => setTimeout(r, 600));
      el.dispatchEvent(
        new PointerEvent('pointerup', {
          bubbles: true,
          cancelable: true,
          pointerId: 1,
          pointerType: 'touch',
          clientX: x,
          clientY: y,
          isPrimary: true,
        }),
      );
    },
    { x: cx, y: cy },
  );
  await expect(page.getByRole('menu')).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Rename' })).toBeVisible();

  // Check touch targets inside action menu too
  const smallMenuTargets = await page.evaluate(() => {
    const menu = document.querySelector('[role="menu"]');
    if (!menu) return ['missing menu'];
    const els = menu.querySelectorAll<HTMLElement>('button, [role="menuitem"]');
    const bad: string[] = [];
    for (const el of els) {
      const rect = el.getBoundingClientRect();
      if (rect.height < 44 || rect.width < 44) {
        bad.push(`${el.textContent?.trim()}: ${Math.round(rect.width)}x${Math.round(rect.height)}`);
      }
    }
    return bad;
  });
  expect(smallMenuTargets).toEqual([]);

  // Dismissing the long-press menu resets suppressNextClick so the very next tap opens the file.
  await page.getByRole('button', { name: 'Close menu' }).tap();
  await expect(page.getByRole('menu')).toBeHidden();
  await rowMain.tap();
  await page.locator('.cm-content').waitFor({ state: 'visible' });
});

test('search error clears when query is cleared', async ({ page }) => {
  await page.routeWebSocket(/\/ws$/, (ws) => {
    ws.onMessage((msg) => {
      const parsed = JSON.parse(String(msg)) as { id?: number; method?: string };
      if (parsed.method === 'spawn_start' && typeof parsed.id === 'number') {
        ws.send(
          JSON.stringify({
            jsonrpc: '2.0',
            id: parsed.id,
            kind: 'error',
            result: { code: 'io_error', message: 'search boom', retryable: false },
          }),
        );
      }
    });
  });

  await openBrowser(page, daemon.workdir);
  await waitForEntry(page, 'note.txt');

  const search = page.getByRole('searchbox', { name: /search files/i });
  await search.fill('boom');
  await expect(page.locator('#mb-notice')).toContainText('search boom');

  await search.fill('');
  await expect(page.locator('#mb-notice')).toBeHidden();
  await waitForEntry(page, 'note.txt');
});
