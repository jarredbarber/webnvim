import { expect, test, type Page } from '@playwright/test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  installMockVisualViewport,
  setMockVisualViewport,
  startDaemon,
  type DaemonHandle,
} from './helpers';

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
  await daemon.stop();
});

async function openMobile(page: Page, filePath: string): Promise<string[]> {
  await page.setViewportSize(PHONE);
  const requested: string[] = [];
  page.on('request', (req) => requested.push(req.url()));
  const url = `${daemon.url}/mobile/?file=${encodeURIComponent(filePath)}`;
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  return requested;
}

async function waitForEditor(page: Page): Promise<void> {
  await page.locator('.cm-content').waitFor({ state: 'visible', timeout: 10_000 });
}

test('daemon serves /mobile/ with COOP/COEP, no-cache, and zero Neovim/WASM requests', async ({
  page,
}) => {
  await page.setViewportSize(PHONE);
  const requested: string[] = [];
  page.on('request', (req) => requested.push(req.url()));

  const resp = await page.goto(`${daemon.url}/mobile/?file=${encodeURIComponent(daemon.targetFile)}`, {
    waitUntil: 'networkidle',
  });
  expect(resp).not.toBeNull();
  expect(resp!.status()).toBe(200);
  expect(resp!.headers()['cross-origin-opener-policy']).toBe('same-origin');
  expect(resp!.headers()['cross-origin-embedder-policy']).toBe('require-corp');
  expect(resp!.headers()['cache-control']).toBe('no-cache');

  await waitForEditor(page);

  expect(requested.some((u) => /nvim\.wasm|nvim\.data|webnvim_wasm_bg-/.test(u))).toBe(false);

  const fsOrder = requested
    .map((u) => new URL(u).pathname)
    .filter((p) => p === '/api/fs/stat' || p === '/api/fs/read');
  expect(fsOrder.slice(0, 2)).toEqual(['/api/fs/stat', '/api/fs/read']);
});

test('Vite dev server serves /mobile/ with COOP/COEP headers', async ({ request }) => {
  const webDir = path.resolve(import.meta.dirname, '..');
  const viteBin = path.join(webDir, 'node_modules', '.bin', 'vite');
  const proc = spawn(viteBin, ['--host', '127.0.0.1', '--port', '0', '--strictPort'], {
    cwd: webDir,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    const url = await new Promise<string>((resolve, reject) => {
      let logs = '';
      const timer = setTimeout(() => reject(new Error(`Vite timed out:\n${logs}`)), 15_000);
      const onData = (chunk: Buffer): void => {
        logs += chunk.toString('utf8');
        const clean = logs.replace(/\x1b\[[0-9;]*m/g, '');
        const match = clean.match(/Local:\s+(http:\/\/127\.0\.0\.1:\d+)/);
        if (match) {
          clearTimeout(timer);
          resolve(match[1]);
        }
      };
      proc.stdout?.on('data', onData);
      proc.stderr?.on('data', onData);
      proc.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Vite exited (${code}):\n${logs}`));
      });
    });

    const resp = await request.get(`${url}/mobile/`);
    expect(resp.status()).toBe(200);
    expect(resp.headers()['cross-origin-opener-policy']).toBe('same-origin');
    expect(resp.headers()['cross-origin-embedder-policy']).toBe('require-corp');
    const html = await resp.text();
    expect(html).toContain('mobile-editor');
  } finally {
    proc.kill('SIGTERM');
    await new Promise<void>((resolve) => {
      proc.once('exit', () => resolve());
      setTimeout(() => {
        proc.kill('SIGKILL');
        resolve();
      }, 2000);
    });
  }
});

test('typing autosaves after pause and Undo/Redo work from the key row', async ({ page }) => {
  await openMobile(page, daemon.targetFile);
  await waitForEditor(page);

  await expect(page.locator('#mobile-status')).toHaveText('saved');
  const content = page.locator('.cm-content');
  await content.click();
  await page.keyboard.press('End');
  await page.keyboard.type(' updated');

  await expect.poll(() => fs.readFileSync(daemon.targetFile, 'utf8')).toBe('hello world updated');
  await expect(page.locator('#mobile-status')).toHaveText('saved');

  await page.getByRole('button', { name: 'Undo', exact: true }).tap();
  await expect.poll(() => fs.readFileSync(daemon.targetFile, 'utf8')).toBe('hello world');

  await page.getByRole('button', { name: 'Redo', exact: true }).tap();
  await expect.poll(() => fs.readFileSync(daemon.targetFile, 'utf8')).toBe('hello world updated');
});

test('Markdown enables list continuation and prose input attrs; code disables prose attrs', async ({
  page,
}) => {
  const mdFile = path.join(daemon.workdir, 'notes.md');
  fs.writeFileSync(mdFile, '- first item', 'utf8');
  await openMobile(page, mdFile);
  await waitForEditor(page);

  const mdContent = page.locator('.cm-content');
  await expect(mdContent).toHaveAttribute('autocorrect', 'on');
  await expect(mdContent).toHaveAttribute('autocapitalize', 'sentences');
  await expect(mdContent).toHaveAttribute('spellcheck', 'true');

  await mdContent.click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('second item');
  await expect.poll(() => fs.readFileSync(mdFile, 'utf8')).toBe('- first item\n- second item');

  const codeFile = path.join(daemon.workdir, 'app.ts');
  fs.writeFileSync(codeFile, 'const x = 1;\n', 'utf8');
  await openMobile(page, codeFile);
  await waitForEditor(page);

  const codeContent = page.locator('.cm-content');
  await expect(codeContent).toHaveAttribute('autocorrect', 'off');
  await expect(codeContent).toHaveAttribute('autocapitalize', 'off');
  await expect(codeContent).toHaveAttribute('spellcheck', 'false');
});

test('host edit causes conflict, keeps host edit, and both choices work without overwriting copies', async ({
  page,
}) => {
  const mdFile = path.join(daemon.workdir, 'doc.md');
  fs.writeFileSync(mdFile, 'base', 'utf8');
  // Seed an existing conflict copy to verify keep-as-copy never overwrites it.
  const existingCopy = path.join(daemon.workdir, 'doc.conflict.md');
  fs.writeFileSync(existingCopy, 'preexisting copy', 'utf8');

  await openMobile(page, mdFile);
  await waitForEditor(page);

  // External host edit with a distinct mtime.
  await page.waitForTimeout(20);
  fs.writeFileSync(mdFile, 'host change', 'utf8');

  await page.locator('.cm-content').click();
  await page.keyboard.press('End');
  await page.keyboard.type(' phone edit');

  await expect(page.locator('#mobile-status')).toHaveText('conflict');
  await expect(page.locator('#mobile-conflict')).toBeVisible();
  expect(fs.readFileSync(mdFile, 'utf8')).toBe('host change');

  // Keep as copy creates doc.conflict-2.md and leaves existing copy and host file untouched.
  await page.getByRole('button', { name: 'Keep as copy' }).click();
  const secondCopy = path.join(daemon.workdir, 'doc.conflict-2.md');
  await expect.poll(() => fs.existsSync(secondCopy)).toBe(true);
  expect(fs.readFileSync(existingCopy, 'utf8')).toBe('preexisting copy');
  expect(fs.readFileSync(secondCopy, 'utf8')).toBe('base phone edit');
  expect(fs.readFileSync(mdFile, 'utf8')).toBe('host change');

  // Reload host version replaces editor text and clears conflict.
  await page.getByRole('button', { name: 'Reload host version' }).click();
  await expect(page.locator('#mobile-status')).toHaveText('saved');
  await expect(page.locator('#mobile-conflict')).toBeHidden();
  await expect(page.locator('.cm-content')).toContainText('host change');
});

test('lost save reply reconciles silently without showing a conflict', async ({ page }) => {
  let droppedFirst = false;
  await page.route('**/api/fs/write*', async (route) => {
    if (!droppedFirst) {
      droppedFirst = true;
      // Forward the write so it lands on the host, then drop the reply.
      const resp = await route.fetch();
      expect(resp.status()).toBe(200);
      await route.abort('failed');
      return;
    }
    await route.continue();
  });

  await openMobile(page, daemon.targetFile);
  await waitForEditor(page);

  await page.locator('.cm-content').click();
  await page.keyboard.press('End');
  await page.keyboard.type(' saved');

  await expect.poll(() => fs.readFileSync(daemon.targetFile, 'utf8')).toBe('hello world saved');
  await expect(page.locator('#mobile-status')).toHaveText('offline');

  // Retry (triggered by online event) gets 409 ESTALE, re-reads matching host text, reconciles.
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(page.locator('#mobile-status')).toHaveText('saved');
  await expect(page.locator('#mobile-conflict')).toBeHidden();
});

test('offline typing survives reload and reaches host when connection returns', async ({
  page,
}) => {
  await openMobile(page, daemon.targetFile);
  await waitForEditor(page);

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
  await page.keyboard.type(' offline');
  await expect(page.locator('#mobile-status')).toHaveText('offline');
  expect(fs.readFileSync(daemon.targetFile, 'utf8')).toBe('hello world');

  // Reload while still offline: draft restores and stays offline.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await waitForEditor(page);
  await expect(page.locator('.cm-content')).toContainText('hello world offline');
  await expect(page.locator('#mobile-status')).toHaveText('offline');

  // Connection returns: draft syncs cleanly to host.
  offline = false;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect.poll(() => fs.readFileSync(daemon.targetFile, 'utf8')).toBe('hello world offline');
  await expect(page.locator('#mobile-status')).toHaveText('saved');
});

test('preserves CRLF line endings, UTF-8 BOM, and missing final newline', async ({ page }) => {
  const crlfFile = path.join(daemon.workdir, 'win.txt');
  const initial = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from('line1\r\nline2', 'utf8'),
  ]);
  fs.writeFileSync(crlfFile, initial);

  await openMobile(page, crlfFile);
  await waitForEditor(page);

  await page.locator('.cm-line').last().click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('line3');

  const expected = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from('line1\r\nline2\r\nline3', 'utf8'),
  ]);
  await expect
    .poll(() => Buffer.compare(fs.readFileSync(crlfFile), expected))
    .toBe(0);
});

async function pasteText(page: Page, text: string): Promise<void> {
  await page.locator('.cm-content').evaluate((el, value) => {
    const dt = new DataTransfer();
    dt.setData('text/plain', value);
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, text);
}

test('mixed CRLF and LF files render separate lines without autosaving until edited', async ({
  page,
}) => {
  const cases = [
    { name: 'crlf-maj.txt', raw: 'a\r\nb\r\nc\nd', expectedSaved: 'a\r\nb\r\nc\r\nd!' },
    { name: 'lf-maj.txt', raw: 'a\r\nb\nc\nd', expectedSaved: 'a\nb\nc\nd!' },
    { name: 'tie.txt', raw: 'a\r\nb\nc', expectedSaved: 'a\nb\nc!' },
  ];

  for (const c of cases) {
    const filePath = path.join(daemon.workdir, c.name);
    fs.writeFileSync(filePath, c.raw, 'utf8');
    let writeCount = 0;
    const onRequest = (req: import('@playwright/test').Request): void => {
      if (new URL(req.url()).pathname === '/api/fs/write') writeCount += 1;
    };
    page.on('request', onRequest);

    try {
      await openMobile(page, filePath);
      await waitForEditor(page);

      const lines = await page.locator('.cm-line').allTextContents();
      expect(lines, c.name).toEqual(c.raw.split(/\r\n|\n|\r/));
      expect(lines.some((line) => line.includes('\n') || line.includes('\r'))).toBe(false);

      // Opening without editing must not write back or alter host bytes.
      await page.waitForTimeout(700);
      expect(writeCount, c.name).toBe(0);
      expect(fs.readFileSync(filePath, 'utf8'), c.name).toBe(c.raw);

      await page.locator('.cm-line').last().click();
      await page.keyboard.press('End');
      await page.keyboard.type('!');

      await expect.poll(() => fs.readFileSync(filePath, 'utf8'), { message: c.name }).toBe(c.expectedSaved);
    } finally {
      page.off('request', onRequest);
    }
  }
});

test('pasting opposite line endings splits lines instead of collapsing', async ({ page }) => {
  const crlfFile = path.join(daemon.workdir, 'paste-crlf.txt');
  fs.writeFileSync(crlfFile, 'one\r\ntwo', 'utf8');
  await openMobile(page, crlfFile);
  await waitForEditor(page);

  await page.locator('.cm-line').last().click();
  await page.keyboard.press('End');
  await pasteText(page, '\nthree\nfour');

  await expect(page.locator('.cm-line')).toHaveText(['one', 'two', 'three', 'four']);
  await expect
    .poll(() => fs.readFileSync(crlfFile, 'utf8'))
    .toBe('one\r\ntwo\r\nthree\r\nfour');

  const lfFile = path.join(daemon.workdir, 'paste-lf.txt');
  fs.writeFileSync(lfFile, 'one\ntwo', 'utf8');
  await openMobile(page, lfFile);
  await waitForEditor(page);

  await page.locator('.cm-line').last().click();
  await page.keyboard.press('End');
  await pasteText(page, '\r\nthree\r\nfour');

  await expect(page.locator('.cm-line')).toHaveText(['one', 'two', 'three', 'four']);
  await expect
    .poll(() => fs.readFileSync(lfFile, 'utf8'))
    .toBe('one\ntwo\nthree\nfour');
});

test('reloadHostVersion splits mixed host edits and switches to reloaded dominant EOL', async ({
  page,
}) => {
  const filePath = path.join(daemon.workdir, 'reload-mixed.txt');
  fs.writeFileSync(filePath, 'base', 'utf8');
  await openMobile(page, filePath);
  await waitForEditor(page);

  // External edit introduces mixed CRLF-majority content.
  await page.waitForTimeout(20);
  fs.writeFileSync(filePath, 'h1\r\nh2\r\nh3\nh4', 'utf8');

  // Trigger conflict with a local edit.
  await page.locator('.cm-content').click();
  await page.keyboard.press('End');
  await page.keyboard.type(' local');
  await expect(page.locator('#mobile-status')).toHaveText('conflict');

  // Reload host version: should split all 4 lines cleanly and adopt CRLF as dominant EOL.
  await page.getByRole('button', { name: 'Reload host version' }).click();
  await expect(page.locator('#mobile-status')).toHaveText('saved');
  await expect(page.locator('.cm-line')).toHaveText(['h1', 'h2', 'h3', 'h4']);

  await page.locator('.cm-line').last().click();
  await page.keyboard.press('End');
  await page.keyboard.type('!');
  await expect
    .poll(() => fs.readFileSync(filePath, 'utf8'))
    .toBe('h1\r\nh2\r\nh3\r\nh4!');
});

test('refuses binary, invalid UTF-8, and files over 1 MiB without mounting editor', async ({
  page,
}) => {
  const binaryFile = path.join(daemon.workdir, 'bin.dat');
  fs.writeFileSync(binaryFile, Buffer.from([0x61, 0x00, 0x62]));

  const invalidUtf8 = path.join(daemon.workdir, 'bad.txt');
  fs.writeFileSync(invalidUtf8, Buffer.from([0xff, 0xfe, 0x41]));

  const bigFile = path.join(daemon.workdir, 'huge.txt');
  fs.writeFileSync(bigFile, Buffer.alloc(1024 * 1024 + 1, 0x61));

  for (const [file, pattern] of [
    [binaryFile, /binary/i],
    [invalidUtf8, /utf-8/i],
    [bigFile, /1 MiB/i],
  ] as const) {
    await openMobile(page, file);
    await expect(page.locator('#mobile-message')).toBeVisible();
    await expect(page.locator('#mobile-message')).toContainText(pattern);
    await expect(page.locator('.cm-editor')).toHaveCount(0);
  }
});

test('read-only file opens without editing', async ({ page }) => {
  const roFile = path.join(daemon.workdir, 'ro.txt');
  fs.writeFileSync(roFile, 'locked content', 'utf8');
  fs.chmodSync(roFile, 0o444);
  try {
    await openMobile(page, roFile);
    await waitForEditor(page);

    await expect(page.locator('#mobile-readonly')).toBeVisible();
    await expect(page.locator('#mobile-key-row')).toBeHidden();
    await page.locator('.cm-content').click();
    await page.keyboard.type(' nope');
    await expect(page.locator('.cm-content')).toContainText('locked content');
    expect(fs.readFileSync(roFile, 'utf8')).toBe('locked content');
  } finally {
    fs.chmodSync(roFile, 0o644);
  }
});

test('key row stays above on-screen keyboard and inside safe area', async ({ page }) => {
  await installMockVisualViewport(page, { width: PHONE.width, height: PHONE.height });
  await openMobile(page, daemon.targetFile);
  await waitForEditor(page);

  await setMockVisualViewport(page, { height: 500, offsetTop: 0 });
  const keyRowBox = await page.locator('#mobile-key-row').boundingBox();
  expect(keyRowBox).not.toBeNull();
  expect(keyRowBox!.y + keyRowBox!.height).toBeLessThanOrEqual(500);
  expect(keyRowBox!.y).toBeGreaterThanOrEqual(400);

  // Reserved slot for #482 Preview button exists.
  await expect(page.locator('#mobile-key-row [data-slot="preview"]')).toHaveCount(1);

  const shellPadding = await page.locator('#mobile-app').evaluate((el) => {
    const raw = getComputedStyle(el);
    return {
      bottom: raw.paddingBottom,
      top: raw.paddingTop,
    };
  });
  // Verify viewport-fit=cover and safe-area-inset styles are wired in HTML.
  const html = await page.content();
  expect(html).toContain('viewport-fit=cover');
  expect(html).toContain('safe-area-inset-bottom');
  expect(shellPadding.bottom).toMatch(/px$/);
});
