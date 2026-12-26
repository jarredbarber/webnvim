import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import {
  openEditor,
  runNvimCommand,
  startDaemon,
  waitForAnimationsSettled,
  waitForCanvasText,
  waitForEditorConnected,
  waitForSystemConnected,
} from './helpers';

function tinyPng(): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(20, 0);
  header.writeUInt32BE(20, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.from([0, ...Array.from({ length: 20 }, () => [255, 0, 0]).flat()]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: 20 }, () => row)))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

test('E2E: top-right gear opens settings modal, live-updates all 8 settings, persists across reload, and resets', async ({
  page,
}) => {
  const daemon = await startDaemon();
  fs.writeFileSync(path.join(daemon.workdir, 'pic.png'), tinyPng());
  fs.writeFileSync(path.join(daemon.workdir, 'doc.md'), '![pic](pic.png)\nhello\n');

  try {
    await openEditor(page, daemon.url, { openFile: 'doc.md', width: 1024, height: 700 });
    await expect.poll(() => page.evaluate(() => window.__webnvim?.imageCount() ?? 0)).toBeGreaterThan(0);

    const gear = page.getByRole('button', { name: 'Settings' });
    await expect(gear).toBeVisible();
    await gear.click();

    const dialog = page.getByRole('dialog', { name: 'Settings' });
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAttribute('aria-modal', 'true');

    // Change font size and line height
    const fontInput = dialog.getByRole('spinbutton', { name: 'Font size' });
    await fontInput.fill('20');
    await fontInput.dispatchEvent('change');
    await expect.poll(() => page.evaluate(() => window.__webnvim?.fontSize())).toBe(20);

    const lineHeightInput = dialog.getByRole('spinbutton', { name: 'Line height' });
    await lineHeightInput.fill('1.6');
    await lineHeightInput.dispatchEvent('change');
    await expect.poll(() => page.evaluate(() => window.__webnvim?.lineHeight())).toBe(1.6);

    // Toggle booleans
    await dialog.getByRole('switch', { name: 'Smooth scroll' }).click();
    await dialog.getByRole('switch', { name: 'Cursor animation' }).click();
    await dialog.getByRole('switch', { name: 'Clipboard sync' }).click();
    await dialog.getByRole('switch', { name: 'Markdown images' }).click();
    await dialog.getByRole('switch', { name: 'Check files on focus' }).click();

    // Backdrop blur tri-state: Off
    const blurGroup = dialog.getByRole('group', { name: 'Backdrop blur' });
    await blurGroup.getByRole('button', { name: 'Off' }).click();

    await expect
      .poll(() => page.evaluate(() => window.__webnvim?.settings()))
      .toEqual({
        fontSize: 20,
        lineHeight: 1.6,
        smoothScroll: false,
        cursorAnimation: true,
        clipboardSync: false,
        backdropBlur: false,
        markdownImages: false,
        focusCheck: false,
      });

    // Toggling Markdown images off removed the automatic image extmark
    await expect.poll(() => page.evaluate(() => window.__webnvim?.imageCount())).toBe(0);

    // Reload page and verify all settings persist from localStorage (including markdownImages=false)
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitForEditorConnected(page);
    await waitForSystemConnected(page);
    await waitForAnimationsSettled(page);

    await expect
      .poll(() => page.evaluate(() => window.__webnvim?.settings()))
      .toEqual({
        fontSize: 20,
        lineHeight: 1.6,
        smoothScroll: false,
        cursorAnimation: true,
        clipboardSync: false,
        backdropBlur: false,
        markdownImages: false,
        focusCheck: false,
      });

    // Re-open modal and click Reset to Defaults
    await page.getByRole('button', { name: 'Settings' }).click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Reset to Defaults' }).click();

    await expect
      .poll(() => page.evaluate(() => window.__webnvim?.settings()))
      .toEqual({
        fontSize: 14,
        lineHeight: 1.25,
        smoothScroll: true,
        cursorAnimation: false,
        clipboardSync: true,
        backdropBlur: true,
        markdownImages: true,
        focusCheck: true,
      });
  } finally {
    await daemon.stop();
  }
});

test('E2E: settings modal pauses editor input while open and closes via Escape, Close, and backdrop', async ({
  page,
}) => {
  const daemon = await startDaemon({ initialContent: 'baseline\n' });
  try {
    await openEditor(page, daemon.url, { expectedText: 'baseline', width: 1024, height: 700 });

    const gear = page.getByRole('button', { name: 'Settings' });
    const dialog = page.getByRole('dialog', { name: 'Settings' });

    // 1. Open and type: keys must not enter Neovim
    await gear.click();
    await expect(dialog).toBeVisible();
    await page.keyboard.type('iSHOULD_NOT_TYPE');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();

    // Focus returned to Neovim: typing works immediately
    await page.keyboard.type('IAFTER_ESC');
    await page.keyboard.press('Escape');
    await waitForCanvasText(page, 'AFTER_ESCbaseline');
    const row0 = await page.evaluate(() => window.__webnvim?.getRowText(0) ?? '');
    expect(row0).not.toContain('SHOULD_NOT_TYPE');

    // 2. Close button closes modal and restores focus
    await gear.click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Close settings' }).click();
    await expect(dialog).toBeHidden();

    await page.keyboard.type('A_BTN');
    await page.keyboard.press('Escape');
    await waitForCanvasText(page, 'AFTER_ESCbaseline_BTN');

    // 3. Backdrop click closes modal and restores focus
    await gear.click();
    await expect(dialog).toBeVisible();
    await page.locator('.editor-settings-backdrop').click({ position: { x: 8, y: 8 } });
    await expect(dialog).toBeHidden();

    await page.keyboard.type('A_BG');
    await page.keyboard.press('Escape');
    await waitForCanvasText(page, 'AFTER_ESCbaseline_BTN_BG');
  } finally {
    await daemon.stop();
  }
});

test('E2E: settings modal adapts to prefers-color-scheme and gear avoids phone bar and preview header', async ({
  page,
}) => {
  const daemon = await startDaemon();
  fs.writeFileSync(path.join(daemon.workdir, 'doc.md'), '# Title\n\nBody\n');
  try {
    await openEditor(page, daemon.url, { openFile: 'doc.md', width: 1024, height: 700 });

    // Light vs dark prefers-color-scheme
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.getByRole('button', { name: 'Settings' }).click();
    const dialog = page.getByRole('dialog', { name: 'Settings' });
    await expect(dialog).toBeVisible();
    const darkBg = await dialog.evaluate((el) => getComputedStyle(el).backgroundColor);

    await page.emulateMedia({ colorScheme: 'light' });
    const lightBg = await dialog.evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(lightBg).not.toBe(darkBg);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();

    // Preview open: gear must not overlap .editor-preview-header
    await runNvimCommand(page, ':WebnvimPreview');
    const previewHeader = page.locator('.editor-preview-header');
    await expect(previewHeader).toBeVisible();
    const gear = page.getByRole('button', { name: 'Settings' });
    const gearBoxPreview = await gear.boundingBox();
    const headerBox = await previewHeader.boundingBox();
    expect(gearBoxPreview).not.toBeNull();
    expect(headerBox).not.toBeNull();
    const overlapsPreview =
      gearBoxPreview!.x < headerBox!.x + headerBox!.width &&
      gearBoxPreview!.x + gearBoxPreview!.width > headerBox!.x &&
      gearBoxPreview!.y < headerBox!.y + headerBox!.height &&
      gearBoxPreview!.y + gearBoxPreview!.height > headerBox!.y;
    expect(overlapsPreview).toBe(false);
    await runNvimCommand(page, ':WebnvimPreview');

    // Phone mode: gear must not overlap .phone-bar
    await page.setViewportSize({ width: 390, height: 844 });
    const phoneBar = page.locator('.phone-bar');
    await expect(phoneBar).toBeVisible();
    const gearBoxPhone = await gear.boundingBox();
    const phoneBarBox = await phoneBar.boundingBox();
    expect(gearBoxPhone).not.toBeNull();
    expect(phoneBarBox).not.toBeNull();
    const overlapsPhone =
      gearBoxPhone!.x < phoneBarBox!.x + phoneBarBox!.width &&
      gearBoxPhone!.x + gearBoxPhone!.width > phoneBarBox!.x &&
      gearBoxPhone!.y < phoneBarBox!.y + phoneBarBox!.height &&
      gearBoxPhone!.y + gearBoxPhone!.height > phoneBarBox!.y;
    expect(overlapsPhone).toBe(false);
  } finally {
    await daemon.stop();
  }
});
