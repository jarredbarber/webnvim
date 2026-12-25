import { expect, test, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { startDaemon, type DaemonHandle } from './helpers';

const PHONE = { width: 390, height: 844 };
const PREVIEW_IFRAME = 'iframe.editor-preview';
const SETTINGS_KEY = 'webnvim.mobile.settings.v1';

const DAEMON_BIN = process.env.CARGO_TARGET_DIR
  ? path.join(process.env.CARGO_TARGET_DIR, 'debug', 'webnvim-daemon')
  : undefined;

test.use({ hasTouch: true, viewport: PHONE });

let daemon: DaemonHandle;

test.beforeEach(async () => {
  daemon = await startDaemon({ initialContent: 'hello world', daemonBin: DAEMON_BIN });
});

test.afterEach(async () => {
  await daemon.stop();
});

function write(rel: string, content: string): string {
  const file = path.join(daemon.workdir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
  return file;
}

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

async function openSettingsFromFiles(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Settings', exact: true }).tap();
  await page.locator('#mobile-settings').waitFor({ state: 'visible' });
}

async function closeSettingsToFiles(page: Page): Promise<void> {
  await page.locator('#ms-back-btn').tap();
  await page.locator('#mobile-browser').waitFor({ state: 'visible' });
}

async function openFileFromFiles(page: Page, name: string): Promise<void> {
  await page.locator('.mb-row-main', { hasText: name }).first().tap();
  await page.locator('.cm-content').waitFor({ state: 'visible', timeout: 10_000 });
}

const inFrame = (page: Page, selector: string) =>
  page.frameLocator(PREVIEW_IFRAME).locator(selector);

test('Settings opens from Files with >= 44px controls, >= 16px inputs, and zero WASM requests', async ({
  page,
}) => {
  const requested = await openBrowser(page);
  await openSettingsFromFiles(page);

  expect(requested.some((u) => /nvim\.wasm|nvim\.data|webnvim_wasm_bg-/.test(u))).toBe(false);

  const violations = await page.evaluate(() => {
    const root = document.getElementById('mobile-settings');
    if (!root) return ['missing #mobile-settings'];
    const els = root.querySelectorAll<HTMLElement>('button, input, select');
    const bad: string[] = [];
    for (const el of els) {
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      if (rect.width < 44 || rect.height < 44) {
        bad.push(`target ${el.id || el.textContent?.trim()}: ${Math.round(rect.width)}x${Math.round(rect.height)}`);
      }
      if (el.tagName === 'INPUT') {
        const fontSize = Number.parseFloat(style.fontSize);
        if (fontSize < 16) {
          bad.push(`input ${el.id} font-size ${fontSize}px < 16px`);
        }
      }
    }
    return bad;
  });
  expect(violations).toEqual([]);

  // No Save button should exist; changes apply immediately.
  await expect(page.locator('#mobile-settings').getByRole('button', { name: /^save$/i })).toHaveCount(0);

  await closeSettingsToFiles(page);
});

test('theme defaults to system, tracks prefers-color-scheme live, and overrides all screens + preview', async ({
  page,
}) => {
  write('doc.md', '# Theme Test\n\nBody text.\n');
  await page.emulateMedia({ colorScheme: 'light' });
  await openBrowser(page, daemon.workdir);

  // Default theme is system -> follows light immediately on Files.
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(239, 241, 245)');

  // Live switch to dark tracks prefers-color-scheme.
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(30, 30, 46)');

  // Override to light in Settings -> applies immediately without Save.
  await openSettingsFromFiles(page);
  await page.locator('#ms-theme-light').tap();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(239, 241, 245)');
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#eff1f5');

  // Even if OS prefers dark, explicit light persists after reload.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('#mobile-browser').waitFor({ state: 'visible' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');

  // Editor inherits explicit light theme.
  await openFileFromFiles(page, 'doc.md');
  await expect(page.locator('.cm-editor')).toHaveCSS('background-color', 'rgb(239, 241, 245)');

  // Preview inherits explicit light theme (even though OS prefers dark).
  await page.getByRole('button', { name: 'Preview', exact: true }).tap();
  await expect(page.locator('.mobile-preview-pane')).toHaveAttribute('data-theme', 'light');
  await expect(inFrame(page, 'body')).toHaveCSS('background-color', 'rgb(239, 241, 245)');
  await expect(inFrame(page, 'body')).toHaveCSS('color', 'rgb(76, 79, 105)');

  // Switch back to Files -> Settings -> Dark -> overrides light OS scheme.
  await page.getByRole('button', { name: 'Back', exact: true }).tap();
  await page.locator('#mobile-back-btn').tap();
  await page.locator('#mobile-browser').waitFor({ state: 'visible' });
  await page.emulateMedia({ colorScheme: 'light' });
  await openSettingsFromFiles(page);
  await page.locator('#ms-theme-dark').tap();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#1e1e2e');

  await closeSettingsToFiles(page);
  await openFileFromFiles(page, 'doc.md');
  await expect(page.locator('.cm-editor')).toHaveCSS('background-color', 'rgb(30, 30, 46)');
  await page.getByRole('button', { name: 'Preview', exact: true }).tap();
  await expect(page.locator('.mobile-preview-pane')).toHaveAttribute('data-theme', 'dark');
  await expect(inFrame(page, 'body')).toHaveCSS('background-color', 'rgb(30, 30, 46)');
});

test('font size defaults to >= 16px, applies immediately, and persists across reload', async ({
  page,
}) => {
  const file = write('size.txt', 'Sample text line.\n');
  await page.goto(`${daemon.url}/mobile/?file=${encodeURIComponent(file)}`, {
    waitUntil: 'domcontentloaded',
  });
  await page.locator('.cm-editor').waitFor({ state: 'visible' });

  const defaultSize = await page.locator('.cm-editor').evaluate((el) =>
    Number.parseFloat(getComputedStyle(el).fontSize),
  );
  expect(defaultSize).toBeGreaterThanOrEqual(16);

  await page.locator('#mobile-back-btn').tap();
  await page.locator('#mobile-browser').waitFor({ state: 'visible' });
  await openSettingsFromFiles(page);

  await page.locator('#ms-font-size-input').fill('22');
  await page.locator('#ms-font-size-input').dispatchEvent('change');
  await closeSettingsToFiles(page);
  await openFileFromFiles(page, 'size.txt');
  await expect(page.locator('.cm-editor')).toHaveCSS('font-size', '22px');

  // Persists across reload.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('.cm-editor').waitFor({ state: 'visible' });
  await expect(page.locator('.cm-editor')).toHaveCSS('font-size', '22px');

  // Decrement button updates immediately too.
  await page.locator('#mobile-back-btn').tap();
  await page.locator('#mobile-browser').waitFor({ state: 'visible' });
  await openSettingsFromFiles(page);
  await page.locator('#ms-font-size-dec').tap();
  await expect(page.locator('#ms-font-size-input')).toHaveValue('21');

  // Clearing the input and committing restores the previous size instead of clamping to 12px.
  await page.locator('#ms-font-size-input').fill('');
  await page.locator('#ms-font-size-input').dispatchEvent('change');
  await expect(page.locator('#ms-font-size-input')).toHaveValue('21');

  await closeSettingsToFiles(page);
  await openFileFromFiles(page, 'size.txt');
  await expect(page.locator('.cm-editor')).toHaveCSS('font-size', '21px');
});

test('line wrap toggles wrapping immediately and persists across reload', async ({ page }) => {
  const longLine = 'word '.repeat(60);
  write('wrap.txt', longLine);
  await openBrowser(page, daemon.workdir);

  // Default: line wrap on -> .cm-lineWrapping class is present and no horizontal overflow.
  await openFileFromFiles(page, 'wrap.txt');
  await expect(page.locator('.cm-content')).toHaveClass(/cm-lineWrapping/);

  // Turn line wrap off -> persists and removes .cm-lineWrapping.
  await page.locator('#mobile-back-btn').tap();
  await page.locator('#mobile-browser').waitFor({ state: 'visible' });
  await openSettingsFromFiles(page);
  const toggle = page.locator('#ms-line-wrap');
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await toggle.tap();
  await expect(toggle).toHaveAttribute('aria-checked', 'false');

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('#mobile-browser').waitFor({ state: 'visible' });
  await openFileFromFiles(page, 'wrap.txt');
  await expect(page.locator('.cm-content')).not.toHaveClass(/cm-lineWrapping/);
  const overflow = await page.locator('.cm-scroller').evaluate((el) => el.scrollWidth > el.clientWidth);
  expect(overflow).toBe(true);
});

test('autocorrect toggles for prose (.md/.txt), persists, and stays off for code (.ts)', async ({
  page,
}) => {
  write('prose.md', '# Heading\n');
  write('plain.txt', 'Plain text.\n');
  write('code.ts', 'const a = 1;\n');

  await openBrowser(page, daemon.workdir);

  // Default on: prose has it on, code has it off.
  await openFileFromFiles(page, 'prose.md');
  await expect(page.locator('.cm-content')).toHaveAttribute('autocorrect', 'on');
  await expect(page.locator('.cm-content')).toHaveAttribute('autocapitalize', 'sentences');
  await expect(page.locator('.cm-content')).toHaveAttribute('spellcheck', 'true');

  // Turn autocorrect off in Settings.
  await page.locator('#mobile-back-btn').tap();
  await page.locator('#mobile-browser').waitFor({ state: 'visible' });
  await openSettingsFromFiles(page);
  const toggle = page.locator('#ms-autocorrect');
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await toggle.tap();
  await expect(toggle).toHaveAttribute('aria-checked', 'false');

  await closeSettingsToFiles(page);
  await openFileFromFiles(page, 'prose.md');
  await expect(page.locator('.cm-content')).toHaveAttribute('autocorrect', 'off');
  await expect(page.locator('.cm-content')).toHaveAttribute('autocapitalize', 'off');
  await expect(page.locator('.cm-content')).toHaveAttribute('spellcheck', 'false');

  // Persists after reload for .txt too.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('.cm-content').waitFor({ state: 'visible' });
  await expect(page.locator('.cm-content')).toHaveAttribute('autocorrect', 'off');
  await page.locator('#mobile-back-btn').tap();
  await page.locator('#mobile-browser').waitFor({ state: 'visible' });
  await openFileFromFiles(page, 'plain.txt');
  await expect(page.locator('.cm-content')).toHaveAttribute('autocorrect', 'off');

  // Turn autocorrect back on -> prose on, code STILL off.
  await page.locator('#mobile-back-btn').tap();
  await page.locator('#mobile-browser').waitFor({ state: 'visible' });
  await openSettingsFromFiles(page);
  await toggle.tap();
  await expect(toggle).toHaveAttribute('aria-checked', 'true');

  await closeSettingsToFiles(page);
  await openFileFromFiles(page, 'code.ts');
  await expect(page.locator('.cm-content')).toHaveAttribute('autocorrect', 'off');
  await expect(page.locator('.cm-content')).toHaveAttribute('autocapitalize', 'off');
  await expect(page.locator('.cm-content')).toHaveAttribute('spellcheck', 'false');
});

test('hidden files setting and Files toggle stay in sync both ways and persist', async ({
  page,
}) => {
  write('.secret', 'hidden content');
  write('visible.txt', 'hello');
  await openBrowser(page, daemon.workdir);

  await expect(page.locator('#mb-hidden-btn')).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('.mb-row-name', { hasText: '.secret' })).toHaveCount(0);

  // Toggle ON in Settings -> Files button and rows update immediately.
  await openSettingsFromFiles(page);
  const settingsToggle = page.locator('#ms-hidden');
  await expect(settingsToggle).toHaveAttribute('aria-checked', 'false');
  await settingsToggle.tap();
  await expect(settingsToggle).toHaveAttribute('aria-checked', 'true');
  await closeSettingsToFiles(page);

  await expect(page.locator('#mb-hidden-btn')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#mb-hidden-btn')).toHaveAttribute('aria-label', 'Hidden: On');
  await expect(page.locator('.mb-row-name', { hasText: '.secret' })).toBeVisible();

  // Persists across reload.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('#mobile-browser').waitFor({ state: 'visible' });
  await expect(page.locator('#mb-hidden-btn')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.mb-row-name', { hasText: '.secret' })).toBeVisible();

  // Toggle OFF in Files -> Settings reflects OFF immediately.
  await page.locator('#mb-hidden-btn').tap();
  await expect(page.locator('#mb-hidden-btn')).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('.mb-row-name', { hasText: '.secret' })).toHaveCount(0);

  await openSettingsFromFiles(page);
  await expect(settingsToggle).toHaveAttribute('aria-checked', 'false');
});

test('fixed start folder opens on load, persists, and falls back to workspace with message when missing or a file', async ({
  page,
}) => {
  const targetDir = path.join(daemon.workdir, 'projects');
  fs.mkdirSync(targetDir);
  write('projects/alpha.txt', 'alpha');
  const otherDir = path.join(daemon.workdir, 'other');
  fs.mkdirSync(otherDir);
  write('other/beta.txt', 'beta');

  await openBrowser(page, targetDir);
  await openSettingsFromFiles(page);
  await page.locator('#ms-start-fixed').tap();
  await expect(page.locator('#ms-start-folder-path')).toHaveValue(targetDir);
  await closeSettingsToFiles(page);

  // Navigate elsewhere so "last folder" differs from fixed start folder.
  await page.goto(`${daemon.url}/mobile/?dir=${encodeURIComponent(otherDir)}`, {
    waitUntil: 'domcontentloaded',
  });
  await page.locator('#mobile-browser').waitFor({ state: 'visible' });
  await expect(page.locator('#mb-breadcrumbs')).toContainText('other');

  // Opening /mobile/ uses the fixed start folder instead of last folder.
  await page.goto(`${daemon.url}/mobile/`, { waitUntil: 'domcontentloaded' });
  await page.locator('#mobile-browser').waitFor({ state: 'visible' });
  await expect(page.locator('#mb-breadcrumbs')).toContainText('projects');
  await expect(page.locator('#mb-notice')).toBeHidden();

  // Typing a multi-segment path sequentially preserves slashes mid-keystroke.
  await openSettingsFromFiles(page);
  const pathInput = page.locator('#ms-start-folder-path');
  await pathInput.fill('');
  await pathInput.pressSequentially('/a/b');
  await expect(pathInput).toHaveValue('/a/b');
  await pathInput.dispatchEvent('change');
  const storedPath = await page.evaluate((key) => {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as { startFolderPath?: string }).startFolderPath : null;
  }, SETTINGS_KEY);
  expect(storedPath).toBe('/a/b');

  // Delete the configured start folder -> falls back to workspace root with notice.
  await page.evaluate(
    ({ key, folder }) => {
      const raw = JSON.parse(window.localStorage.getItem(key) ?? '{}') as Record<string, unknown>;
      raw.startFolderPath = folder;
      window.localStorage.setItem(key, JSON.stringify(raw));
    },
    { key: SETTINGS_KEY, folder: targetDir },
  );
  fs.rmSync(targetDir, { recursive: true, force: true });
  await page.goto(`${daemon.url}/mobile/`, { waitUntil: 'domcontentloaded' });
  await page.locator('#mobile-browser').waitFor({ state: 'visible' });
  await expect(page.locator('#mb-breadcrumbs')).toContainText(path.basename(daemon.workdir));
  await expect(page.locator('#mb-notice')).toBeVisible();
  await expect(page.locator('#mb-notice')).toContainText(/projects/);

  // Replace the path with a regular file -> still falls back to workspace root with notice.
  fs.writeFileSync(targetDir, 'not a dir', 'utf8');
  await page.goto(`${daemon.url}/mobile/`, { waitUntil: 'domcontentloaded' });
  await page.locator('#mobile-browser').waitFor({ state: 'visible' });
  await expect(page.locator('#mb-breadcrumbs')).toContainText(path.basename(daemon.workdir));
  await expect(page.locator('#mb-notice')).toBeVisible();
  await expect(page.locator('#mb-notice')).toContainText(/projects/);
});

test('missing or damaged stored settings fall back to defaults without errors', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));

  const damagedValues = [
    '{not valid json',
    'null',
    '[]',
    JSON.stringify({
      theme: 'neon',
      fontSize: 'huge',
      lineWrap: 'yes',
      autocorrect: 123,
      startFolderMode: 'somewhere',
      startFolderPath: 'relative/path',
    }),
    JSON.stringify({
      fontSize: 999,
    }),
    JSON.stringify({
      fontSize: 2,
    }),
  ];

  await page.emulateMedia({ colorScheme: 'dark' });
  await openBrowser(page, daemon.workdir);
  for (const raw of damagedValues) {
    await page.evaluate(
      ({ key, value }) => {
        window.localStorage.setItem(key, value);
      },
      { key: SETTINGS_KEY, value: raw },
    );
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('#mobile-browser').waitFor({ state: 'visible', timeout: 10_000 });
    await openSettingsFromFiles(page);

    if (raw.includes('999')) {
      await expect(page.locator('#ms-font-size-input')).toHaveValue('32');
    } else if (raw.includes('"fontSize":2')) {
      await expect(page.locator('#ms-font-size-input')).toHaveValue('12');
    } else {
      await expect(page.locator('#ms-theme-system')).toHaveAttribute('aria-pressed', 'true');
      await expect(page.locator('#ms-font-size-input')).toHaveValue('16');
      await expect(page.locator('#ms-line-wrap')).toHaveAttribute('aria-checked', 'true');
      await expect(page.locator('#ms-autocorrect')).toHaveAttribute('aria-checked', 'true');
      await expect(page.locator('#ms-start-last')).toHaveAttribute('aria-pressed', 'true');
    }
    await closeSettingsToFiles(page);
  }

  expect(errors).toEqual([]);
});
