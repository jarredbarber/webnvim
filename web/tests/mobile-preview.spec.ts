import { expect, test, type Frame, type Page } from '@playwright/test';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { startDaemon, type DaemonHandle } from './helpers';

const PHONE = { width: 390, height: 844 };
const PANE = 'iframe.editor-preview';
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

const DAEMON_BIN = process.env.CARGO_TARGET_DIR
  ? path.join(process.env.CARGO_TARGET_DIR, 'debug', 'webnvim-daemon')
  : undefined;

test.use({ hasTouch: true, viewport: PHONE });

let daemon: DaemonHandle;

test.beforeEach(async () => {
  daemon = await startDaemon({ daemonBin: DAEMON_BIN });
});

test.afterEach(async () => {
  await daemon.stop();
});

function write(rel: string, content: string | Buffer): string {
  const file = path.join(daemon.workdir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

async function openMobile(page: Page, filePath: string): Promise<string[]> {
  await page.setViewportSize(PHONE);
  const requested: string[] = [];
  page.on('request', (req) => requested.push(req.url()));
  await page.goto(`${daemon.url}/mobile/?file=${encodeURIComponent(filePath)}`, {
    waitUntil: 'domcontentloaded',
  });
  await page.locator('.cm-content').waitFor({ state: 'visible', timeout: 10_000 });
  return requested;
}

async function openPreview(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Preview', exact: true }).tap();
  await expect(page.locator(PANE)).toBeVisible();
  await expect(page.locator(PANE)).toHaveAttribute('sandbox', 'allow-scripts');
}

async function previewFrame(page: Page): Promise<Frame> {
  const handle = await page.locator(PANE).elementHandle();
  return (await handle!.contentFrame())!;
}

const inFrame = (page: Page, selector: string) => page.frameLocator(PANE).locator(selector);

interface Sink {
  url: string;
  requests: string[];
  connections: () => number;
  close: () => Promise<void>;
}

async function startSink(): Promise<Sink> {
  const requests: string[] = [];
  let connections = 0;
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.writeHead(200, {
      'access-control-allow-origin': '*',
      'cross-origin-resource-policy': 'cross-origin',
    });
    res.end('ok');
  });
  server.on('connection', () => {
    connections += 1;
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    connections: () => connections,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function expectSinkReachable(page: Page, sink: Sink): Promise<void> {
  await page.evaluate((url) => fetch(`${url}/control`, { mode: 'no-cors' }), sink.url);
  expect(sink.requests).toContain('GET /control');
  sink.requests.length = 0;
}

test('Preview button is hidden for non-Markdown and visible for Markdown including read-only', async ({
  page,
}) => {
  const txt = write('notes.txt', 'plain text\n');
  await openMobile(page, txt);
  await expect(page.getByRole('button', { name: 'Preview', exact: true })).toBeHidden();

  const md = write('notes.md', '# Hello\n');
  await openMobile(page, md);
  await expect(page.getByRole('button', { name: 'Preview', exact: true })).toBeVisible();

  const roMd = write('readonly.md', '# Read Only\n');
  fs.chmodSync(roMd, 0o444);
  try {
    await openMobile(page, roMd);
    await expect(page.locator('#mobile-readonly')).toBeVisible();
    await expect(page.locator('#mobile-key-row')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Undo', exact: true })).toBeHidden();
    await expect(page.getByRole('button', { name: 'Redo', exact: true })).toBeHidden();
    await expect(page.getByRole('button', { name: 'Preview', exact: true })).toBeVisible();
    await openPreview(page);
    await expect(inFrame(page, 'h1')).toHaveText('Read Only');
  } finally {
    fs.chmodSync(roMd, 0o644);
  }
});

test('opening /mobile/ and preview makes zero Neovim or WASM requests and enforces CSP', async ({
  page,
}) => {
  const md = write('doc.md', '# Title\n\nSome text.\n');
  const requested = await openMobile(page, md);
  const csp = await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content');
  expect(csp).toBe("frame-src 'none'");

  await openPreview(page);
  await expect(inFrame(page, 'h1')).toHaveText('Title');

  const srcdoc = (await page.locator(PANE).getAttribute('srcdoc')) ?? '';
  expect(srcdoc.startsWith('<!doctype html><meta http-equiv="Content-Security-Policy"')).toBe(true);
  expect(requested.some((u) => /nvim\.wasm|nvim\.data|webnvim_wasm_bg-/.test(u))).toBe(false);
});

test('unsaved text appears in preview and Back returns near the same line', async ({ page }) => {
  const lines = Array.from({ length: 120 }, (_, i) => `para ${i + 1}\n`).join('\n');
  const md = write('long.md', lines);
  await openMobile(page, md);

  // Scroll down inside CodeMirror and edit a paragraph without letting autosave reach the host.
  const scrollTopBefore = await page.evaluate(() => {
    const scroller = document.querySelector('.cm-scroller')!;
    scroller.scrollTop = scroller.scrollHeight;
    return scroller.scrollTop;
  });
  expect(scrollTopBefore).toBeGreaterThan(500);

  let blockWrites = true;
  await page.route('**/api/fs/write*', async (route) => {
    if (blockWrites) {
      await route.abort('internetdisconnected');
      return;
    }
    await route.continue();
  });

  await page.locator('.cm-line').last().click();
  await page.keyboard.press('End');
  await page.keyboard.type(' UNSAVED_MARKER');
  await expect(page.locator('#mobile-status')).toHaveText('offline');
  expect(fs.readFileSync(md, 'utf8')).not.toContain('UNSAVED_MARKER');

  const scrollAfterEdit = await page.evaluate(
    () => document.querySelector('.cm-scroller')!.scrollTop,
  );
  await openPreview(page);
  await expect(inFrame(page, 'p').last()).toContainText('UNSAVED_MARKER');
  await expect(inFrame(page, 'p').last()).toBeInViewport();

  await page.getByRole('button', { name: 'Back', exact: true }).tap();
  await expect(page.locator(PANE)).toHaveCount(0);
  await expect(page.locator('.cm-content')).toContainText('UNSAVED_MARKER');
  const scrollAfterBack = await page.evaluate(
    () => document.querySelector('.cm-scroller')!.scrollTop,
  );
  expect(Math.abs(scrollAfterBack - scrollAfterEdit)).toBeLessThan(120);
  blockWrites = false;
});

test('scrolling preview and returning puts editor near the visible block', async ({ page }) => {
  const md = write(
    'scroll.md',
    Array.from({ length: 160 }, (_, i) => `block ${i + 1}\n`).join('\n'),
  );
  await openMobile(page, md);
  await openPreview(page);
  await expect(inFrame(page, 'p').first()).toHaveText('block 1');

  const frame = await previewFrame(page);
  const visibleBlockText = await frame.evaluate(async () => {
    const target = [...document.querySelectorAll('[data-line]')].find(
      (el) => el.textContent === 'block 100',
    )!;
    target.scrollIntoView({ block: 'start' });
    // Wait for the throttled scroll message to post.
    await new Promise((r) => setTimeout(r, 150));
    return target.textContent;
  });
  expect(visibleBlockText).toBe('block 100');

  await page.getByRole('button', { name: 'Back', exact: true }).tap();
  await expect(page.locator(PANE)).toHaveCount(0);
  await expect(page.locator('.cm-line', { hasText: 'block 100' })).toBeInViewport();
});

test('relative link opens other file, Back returns to first with unsaved text, Edit opens linked file', async ({
  page,
}) => {
  const first = write('docs/first.md', '# First\n\n[next](./sub/second.md?foo=1#top)\n');
  const second = write('docs/sub/second.md', '# Second\n\n[back](../first.md)\n');
  await openMobile(page, first);

  // Make an unsaved edit offline so we prove both Back and link-to-self preserve in-memory text.
  await page.route('**/api/fs/write*', (route) => route.abort('internetdisconnected'));
  await page.locator('.cm-line').last().click();
  await page.keyboard.press('End');
  await page.keyboard.type(' DRAFT_ONE');
  await expect(page.locator('#mobile-status')).toHaveText('offline');

  await openPreview(page);
  await expect(inFrame(page, 'h1')).toHaveText('First');
  await expect(inFrame(page, 'p')).toContainText('DRAFT_ONE');

  await inFrame(page, 'a').click();
  await expect(inFrame(page, 'h1')).toHaveText('Second');
  await expect(page.locator('#mobile-preview-path')).toHaveText(second);

  // Following a link back to the currently open editor file shows current in-memory text.
  await inFrame(page, 'a').click();
  await expect(inFrame(page, 'h1')).toHaveText('First');
  await expect(inFrame(page, 'p')).toContainText('DRAFT_ONE');

  // Back returns to Second.
  await page.getByRole('button', { name: 'Back', exact: true }).tap();
  await expect(inFrame(page, 'h1')).toHaveText('Second');

  // Back returns to First (still showing DRAFT_ONE).
  await page.getByRole('button', { name: 'Back', exact: true }).tap();
  await expect(inFrame(page, 'h1')).toHaveText('First');
  await expect(inFrame(page, 'p')).toContainText('DRAFT_ONE');

  // Forward to Second again, then Edit opens Second in the editor while keeping First's draft.
  await inFrame(page, 'a').click();
  await expect(inFrame(page, 'h1')).toHaveText('Second');
  await page.getByRole('button', { name: 'Edit', exact: true }).tap();
  await expect(page.locator(PANE)).toHaveCount(0);
  await expect(page.locator('#mobile-path')).toHaveText(second);
  await expect(page.locator('.cm-content')).toContainText('# Second');

  // Navigating back to First restores its offline draft without data loss.
  await page.unrouteAll();
  await openMobile(page, first);
  await expect(page.locator('.cm-content')).toContainText('DRAFT_ONE');
});

test('following a link and tapping Edit preserves unsaved text when dirty, offline, and conflicted', async ({
  page,
}) => {
  const b = write('b.md', '# B\n');

  // 1) Dirty (edit flushes to host before switching to B).
  const dirty = write('dirty.md', '# Dirty\n\n[go](b.md)');
  await openMobile(page, dirty);
  await page.locator('.cm-line').first().click();
  await page.keyboard.press('End');
  await page.keyboard.type(' FLUSHED');
  await openPreview(page);
  await inFrame(page, 'a').click();
  await expect(inFrame(page, 'h1')).toHaveText('B');
  await page.getByRole('button', { name: 'Edit', exact: true }).tap();
  await expect(page.locator('#mobile-path')).toHaveText(b);
  expect(fs.readFileSync(dirty, 'utf8')).toContain('FLUSHED');

  // 2) Offline (write fails; draft stays in localStorage when switching to B).
  const offline = write('offline.md', '# Offline\n\n[go](b.md)');
  await openMobile(page, offline);
  await page.route('**/api/fs/write*', (route) => route.abort('internetdisconnected'));
  await page.locator('.cm-line').first().click();
  await page.keyboard.press('End');
  await page.keyboard.type(' OFFLINE_EDIT');
  await expect(page.locator('#mobile-status')).toHaveText('offline');
  await openPreview(page);
  await inFrame(page, 'a').click();
  await expect(inFrame(page, 'h1')).toHaveText('B');
  await page.getByRole('button', { name: 'Edit', exact: true }).tap();
  await expect(page.locator('#mobile-path')).toHaveText(b);
  expect(fs.readFileSync(offline, 'utf8')).not.toContain('OFFLINE_EDIT');
  const offlineDraft = await page.evaluate((filePath) => {
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i)!;
      if (key.includes(filePath)) return localStorage.getItem(key);
    }
    return null;
  }, offline);
  expect(offlineDraft).toContain('OFFLINE_EDIT');
  await page.unrouteAll();

  // 3) Conflicted (host changed; draft for conflicted file stays in localStorage).
  const conflicted = write('conflicted.md', '# Base\n\n[go](b.md)');
  await openMobile(page, conflicted);
  await page.waitForTimeout(20);
  fs.writeFileSync(conflicted, '# Host Changed\n\n[go](b.md)', 'utf8');
  await page.locator('.cm-line').first().click();
  await page.keyboard.press('End');
  await page.keyboard.type(' LOCAL_EDIT');
  await expect(page.locator('#mobile-status')).toHaveText('conflict');

  await openPreview(page);
  await inFrame(page, 'a').click();
  await expect(inFrame(page, 'h1')).toHaveText('B');
  await page.getByRole('button', { name: 'Edit', exact: true }).tap();
  await expect(page.locator('#mobile-path')).toHaveText(b);
  expect(fs.readFileSync(conflicted, 'utf8')).toContain('# Host Changed');
  const savedDraft = await page.evaluate((filePath) => {
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i)!;
      if (key.includes(filePath)) return localStorage.getItem(key);
    }
    return null;
  }, conflicted);
  expect(savedDraft).toContain('LOCAL_EDIT');
});

test('heading links including duplicate headings scroll inside the frame', async ({ page }) => {
  const spacer = Array.from({ length: 80 }, (_, i) => `filler ${i}\n`).join('\n');
  const md = write(
    'headings.md',
    [
      '[Jump to second](#setup-1)',
      '[Jump to punctuation](#hello-world)',
      spacer,
      '## Setup',
      spacer,
      '## Setup',
      spacer,
      '## Hello, World!',
      spacer,
    ].join('\n\n'),
  );
  await openMobile(page, md);
  await openPreview(page);

  await inFrame(page, 'a[href="#setup-1"]').click();
  await expect(inFrame(page, '#setup-1')).toBeInViewport();

  await inFrame(page, 'a[href="#hello-world"]').evaluate((el) => (el as HTMLAnchorElement).click());
  await expect(inFrame(page, '#hello-world')).toBeInViewport();
});

test('preview colors follow prefers-color-scheme light and dark and update live', async ({
  page,
}) => {
  const md = write('theme.md', '# Theme\n\nBody text.\n');
  await page.emulateMedia({ colorScheme: 'light' });
  await openMobile(page, md);
  await openPreview(page);
  await expect(inFrame(page, 'body')).toHaveCSS('background-color', 'rgb(239, 241, 245)');
  await expect(inFrame(page, 'body')).toHaveCSS('color', 'rgb(76, 79, 105)');
  await expect(page.locator('.mobile-preview-pane')).toHaveAttribute('data-theme', 'light');

  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(inFrame(page, 'body')).toHaveCSS('background-color', 'rgb(30, 30, 46)');
  await expect(inFrame(page, 'body')).toHaveCSS('color', 'rgb(205, 214, 244)');
  await expect(page.locator('.mobile-preview-pane')).toHaveAttribute('data-theme', 'dark');
});

test('math renders with KaTeX fonts from data URLs', async ({ page }) => {
  const fontRequests: string[] = [];
  page.on('request', (req) => {
    const url = req.url();
    if (!url.startsWith('data:') && /KaTeX|\.(woff2?|ttf)\b/i.test(url)) {
      fontRequests.push(url);
    }
  });
  const md = write('math.md', 'inline $a^2$\n\n$$\n\\sum_{i=1}^n i\n$$\n');
  await openMobile(page, md);
  await openPreview(page);
  await expect(inFrame(page, '.katex')).toHaveCount(2);
  await expect(inFrame(page, '.katex-display')).toHaveCount(1);
  const frame = await previewFrame(page);
  await expect
    .poll(() =>
      frame.evaluate(() =>
        [...document.fonts].some((f) => f.family.includes('KaTeX') && f.status === 'loaded'),
      ),
    )
    .toBe(true);
  expect(fontRequests).toEqual([]);
});

test('security: hostile TeX makes no link, image, or request', async ({ page }) => {
  const sink = await startSink();
  try {
    const u = sink.url;
    const md = write(
      'tex.md',
      [
        `$\\href{${u}/href}{x}$`,
        `$\\url{${u}/url}$`,
        `$\\includegraphics{${u}/img.png}$`,
        `$\\htmlData{x=y}{z} \\htmlClass{c}{z} \\htmlStyle{background:url(${u}/s)}{z}$`,
        `$$\\href{javascript:window.__p=1}{y}$$`,
        `$\\frac{$ and $\\notacommand <img src=x onerror=window.__p=1>$`,
        `$\\def\\a{\\a}\\a$`,
        'end',
      ].join('\n\n'),
    );
    await openMobile(page, md);
    await expectSinkReachable(page, sink);
    const before = sink.connections();
    await openPreview(page);
    await expect(inFrame(page, 'p').last()).toHaveText('end');
    await expect(inFrame(page, '.katex').first()).toBeAttached();
    await page.waitForTimeout(400);
    await expect(inFrame(page, 'a, img, [data-x], .c')).toHaveCount(0);
    const frame = await previewFrame(page);
    expect(await frame.evaluate(() => (window as unknown as { __p?: number }).__p ?? null)).toBeNull();
    expect(sink.requests).toEqual([]);
    expect(sink.connections()).toBe(before);
  } finally {
    await sink.close();
  }
});

// Do not evaluate inside the frame here: a Playwright evaluation grants a user gesture.
test('security: markdown cannot take the keyboard by itself', async ({ page }) => {
  const md = write(
    'focus.md',
    `<input autofocus>\n\n<script>setInterval(() => { window.focus(); document.querySelector('input').focus(); }, 50)</script>\n\n<img src="x" autofocus onerror="window.focus()">\n`,
  );
  await openMobile(page, md);
  await openPreview(page);
  await page.waitForTimeout(500);
  await expect(page.locator(PANE)).not.toBeFocused();
});

test('security: markdown scripts, navigation, and DOM clobbering never run', async ({ page }) => {
  const sink = await startSink();
  try {
    const u = sink.url;
    const hostile = [
      `<script>window.__p=1</script>`,
      `<img src="x" onerror="window.__p=1">`,
      `<svg onload="window.__p=1"><a xlink:href="javascript:window.__p=1"><text y="20">svglink</text></a></svg>`,
      `[jslink](javascript:alert(1)) <a id="js" href="javascript:window.__p=1">rawjs</a>`,
      `<iframe srcdoc="<script>parent.window.__p=1;fetch('${u}/srcdoc')</script><link rel=preconnect href='${u}'>"></iframe>`,
      `<meta http-equiv="refresh" content="0;url=${u}/refresh">`,
      `<base href="${u}/">`,
      `<link rel="dns-prefetch" href="${u}"><link rel="preconnect" href="${u}"><link rel="stylesheet preconnect" href="${u}">`,
      `<template><link rel="preconnect" href="${u}"><meta http-equiv="refresh" content="0;url=${u}/t"></template>`,
      `<noscript><p title="</noscript><link rel=preconnect href='${u}'><meta http-equiv=refresh content='0;url=${u}/ns'>">ns</p></noscript>`,
      `<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;link rel=preconnect href='${u}'&gt;">`,
      `<object data="${u}/object"></object><embed src="${u}/embed">`,
      `<img src="${u}/remote.png" srcset="${u}/srcset.png 2x"> ![badge](${u}/badge.svg)`,
      `<style>@import url("${u}/import.css"); h1 { background: url("${u}/bg.png"); }</style>`,
      `<link rel="stylesheet" href="${u}/link.css">`,
      `<script type=" SpeculationRules ">{}</script>`,
      `<script src="${u}/script.js"></script>`,
      `<form action="${u}/form"><button id="submit">submit</button></form>`,
      `[out](${u}/click)`,
      `<svg height="30"><a id="setlink"><set attributeName="href" to="${u}/set"/><text y="20">setlink</text></a></svg>`,
      `<img name="documentElement"><img name="querySelector"><img name="querySelectorAll"><img name="body"><img name="getElementById">`,
      `<form name="clobber"><input name="removeAttribute"><input name="hasAttribute"><input name="remove"></form>`,
    ].join('\n\n');
    const md = write('hostile.md', `# fixture\n\n${hostile}\n`);
    await openMobile(page, md);
    await expectSinkReachable(page, sink);
    const before = sink.connections();
    await openPreview(page);

    await expect(inFrame(page, 'h1')).toHaveText('fixture');
    await expect(inFrame(page, '#js')).toHaveText('rawjs');
    await expect(inFrame(page, 'iframe')).toHaveCount(1);
    await inFrame(page, '#js').click();
    await inFrame(page, '#submit').click();
    await inFrame(page, `a[href="${u}/click"]`).click();
    await inFrame(page, '#setlink').click();
    await page.waitForTimeout(500);
    const frame = await previewFrame(page);
    expect(await frame.evaluate(() => (window as unknown as { __p?: number }).__p ?? null)).toBeNull();
    expect(
      await frame.evaluate(
        () =>
          Document.prototype.querySelectorAll.call(
            document,
            'meta[http-equiv], base, link:not([rel="stylesheet"]), noscript',
          ).length,
      ),
    ).toBe(2);
    await expect(inFrame(page, 'h1')).toHaveText('fixture');
    expect(sink.requests).toEqual([]);
    expect(sink.connections()).toBe(before);
  } finally {
    await sink.close();
  }
});

test('security: only allowed local assets are inlined, rooted at the shown linked file', async ({
  page,
}) => {
  for (const rel of [
    'x.png',
    'docs/ok.png',
    'docs/sub/ok.png',
    'docs/OK2.PnG',
    'docs/.ssh/key.png',
    'docs/.hidden.png',
    'docs/sub/x.constructor',
    'docs/png',
    'docs/sub/css',
  ]) {
    write(rel, PNG);
  }
  write('docs/secret.txt', 'top secret');
  write('docs/style.css', '#styled { color: rgb(1, 2, 3); }');
  write('docs/big.png', Buffer.alloc(10 * 1024 * 1024 + 1));
  fs.symlinkSync(path.join(daemon.workdir, 'x.png'), path.join(daemon.workdir, 'docs/link.png'));
  fs.symlinkSync(daemon.workdir, path.join(daemon.workdir, 'docs/linkdir'));
  const abs = path.join(daemon.workdir, 'docs/ok.png');

  const allowed = ['ok.png', './ok.png', 'sub/ok.png', 'OK2.PnG', 'ok.png?a#b', ' ok.png '];
  const denied = [
    '../x.png',
    '%2e%2e/x.png',
    '..%2fx.png',
    '.%2E/x.png',
    'sub/../ok.png',
    'sub%2Fok.png',
    'sub\\ok.png',
    'sub%5Cok.png',
    '..\\x.png',
    '%252e%252e/x.png',
    '.&#9;./x.png',
    '.&#10;./x.png',
    'ok.png%00',
    '%zz/../ok.png',
    '%c0%ae%c0%ae/x.png',
    abs,
    `/${abs}`,
    `file://${abs}`,
    `FILE:${abs}`,
    '.ssh/key.png',
    '%2Essh/key.png',
    '.hidden.png',
    'secret.txt',
    'sub/x.constructor',
    'link.png',
    'linkdir/x.png',
    'linkdir/docs/ok.png',
    'sub//ok.png',
    'big.png',
    'missing.png',
    'png',
  ];
  const md = write(
    'docs/doc.md',
    [
      '<link rel="stylesheet" href="style.css?v=1"><p id="styled">styled</p>',
      ...allowed.map((ref, i) => `<img id="ok${i}" src="${ref}">`),
      ...denied.map((ref, i) => `<img id="no${i}" src="${ref}">`),
      '<link rel="stylesheet" href="secret.txt">',
      '<link rel="stylesheet" href="sub/css">',
      '[linked](sub/child.md)',
      '<p id="end">end</p>',
    ].join('\n\n'),
  );
  write(
    'docs/sub/child.md',
    '# Child\n\n<img id="own" src="ok.png"><img id="parent" src="../ok.png">\n',
  );

  await openMobile(page, md);
  await openPreview(page);
  await expect(inFrame(page, '#end')).toHaveText('end');
  await expect(inFrame(page, '#styled')).toHaveCSS('color', 'rgb(1, 2, 3)');
  for (let i = 0; i < allowed.length; i += 1) {
    await expect(inFrame(page, `#ok${i}`), allowed[i]).toHaveAttribute('src', /^data:/);
  }
  for (let i = 0; i < denied.length; i += 1) {
    await expect(inFrame(page, `#no${i}`), denied[i]).not.toHaveAttribute('src', /^data:/);
  }
  const html = await (await previewFrame(page)).content();
  expect(html).not.toContain(Buffer.from('top secret').toString('base64'));

  // Following a link changes the asset root to the directory of the linked file.
  await inFrame(page, 'a').click();
  await expect(inFrame(page, 'h1')).toHaveText('Child');
  await expect(inFrame(page, '#own')).toHaveAttribute('src', /^data:/);
  await expect(inFrame(page, '#parent')).toHaveAttribute('src', '../ok.png');
});

test('security: one render inlines at most 25 MiB', async ({ page }) => {
  for (const name of ['a', 'b', 'c']) write(`${name}.png`, Buffer.alloc(9 * 1024 * 1024));
  const md = write(
    'budget.md',
    '<img id="a" src="a.png">\n<img id="b" src="b.png">\n<img id="c" src="c.png">\n',
  );
  await openMobile(page, md);
  await openPreview(page);
  await expect(inFrame(page, '#c')).toHaveAttribute('src', 'c.png', { timeout: 20_000 });
  await expect(inFrame(page, '#a')).toHaveAttribute('src', /^data:/);
  await expect(inFrame(page, '#b')).toHaveAttribute('src', /^data:/);
});

test('security: invalid messages posted to parent are ignored', async ({ page }) => {
  const md = write('safe.md', 'line 0\n\nline 2\n');
  write('other.md', '# Other\n');
  await openMobile(page, md);
  await openPreview(page);
  await expect(inFrame(page, 'p').first()).toHaveText('line 0');

  await page.evaluate(() => {
    window.dispatchEvent(new MessageEvent('message', { data: { link: 'other.md' } }));
    window.dispatchEvent(new MessageEvent('message', { data: { line: -1 } }));
    window.dispatchEvent(new MessageEvent('message', { data: { line: 1.5 } }));
    window.dispatchEvent(new MessageEvent('message', { data: { line: Number.NaN } }));
    window.dispatchEvent(new MessageEvent('message', { data: { line: Number.POSITIVE_INFINITY } }));
    window.dispatchEvent(new MessageEvent('message', { data: { line: 99999 } }));
  });
  await page.waitForTimeout(200);
  await expect(page.locator('#mobile-preview-path')).toHaveText(md);
  await expect(inFrame(page, 'p').first()).toHaveText('line 0');
});

test('double-tapping Edit on a slow linked file switches only once', async ({ page }) => {
  const first = write('docs/first.md', '# First\n\n[next](./second.md)\n');
  const second = write('docs/second.md', '# Second\n');
  await openMobile(page, first);
  await openPreview(page);
  await inFrame(page, 'a').click();
  await expect(inFrame(page, 'h1')).toHaveText('Second');

  let releaseRead!: () => void;
  const readGate = new Promise<void>((resolve) => {
    releaseRead = resolve;
  });
  let secondReadCount = 0;

  await page.route('**/api/fs/read*', async (route) => {
    const reqUrl = new URL(route.request().url());
    if (reqUrl.searchParams.get('path') === second) {
      secondReadCount += 1;
      await readGate;
    }
    await route.continue();
  });

  const editBtn = page.getByRole('button', { name: 'Edit', exact: true });
  await editBtn.tap();
  await editBtn.tap();

  // Wait briefly so a second overlapping request would have fired if unguarded.
  await page.waitForTimeout(100);
  expect(secondReadCount).toBe(1);

  releaseRead();
  await expect(page.locator(PANE)).toHaveCount(0);
  await expect(page.locator('#mobile-path')).toHaveText(second);
  await expect(page.locator('.cm-content')).toContainText('# Second');
});

test('tapping Back during a slow Edit leaves editor file, URL, and preview intact', async ({
  page,
}) => {
  const first = write('docs/first.md', '# First\n\n[next](./second.md)\n');
  const second = write('docs/second.md', '# Second\n');
  await openMobile(page, first);
  await openPreview(page);
  await inFrame(page, 'a').click();
  await expect(inFrame(page, 'h1')).toHaveText('Second');

  let releaseRead!: () => void;
  const readGate = new Promise<void>((resolve) => {
    releaseRead = resolve;
  });
  await page.route('**/api/fs/read*', async (route) => {
    const reqUrl = new URL(route.request().url());
    if (reqUrl.searchParams.get('path') === second) {
      await readGate;
    }
    await route.continue();
  });

  await page.getByRole('button', { name: 'Edit', exact: true }).tap();
  // Let switchFile reach the slow read for second.md, then tap Back in preview.
  await page.waitForTimeout(80);
  await page.getByRole('button', { name: 'Back', exact: true }).tap();
  await expect(inFrame(page, 'h1')).toHaveText('First');
  await expect(page.locator('#mobile-preview-path')).toHaveText(first);

  releaseRead();
  await page.waitForTimeout(150);

  await expect(page.locator(PANE)).toBeVisible();
  await expect(page.locator('#mobile-preview-path')).toHaveText(first);
  await expect(inFrame(page, 'h1')).toHaveText('First');
  await expect(page.locator('#mobile-path')).toHaveText(first);
  expect(new URL(page.url()).searchParams.get('file')).toBe(first);
});

test('closing preview during a slow Edit leaves original editor file and URL intact', async ({
  page,
}) => {
  const first = write('docs/first.md', '# First\n\n[next](./second.md)\n');
  const second = write('docs/second.md', '# Second\n');
  await openMobile(page, first);
  await openPreview(page);
  await inFrame(page, 'a').click();
  await expect(inFrame(page, 'h1')).toHaveText('Second');

  let releaseRead!: () => void;
  const readGate = new Promise<void>((resolve) => {
    releaseRead = resolve;
  });
  await page.route('**/api/fs/read*', async (route) => {
    const reqUrl = new URL(route.request().url());
    if (reqUrl.searchParams.get('path') === second) {
      await readGate;
    }
    await route.continue();
  });

  await page.getByRole('button', { name: 'Edit', exact: true }).tap();
  await page.waitForTimeout(80);
  await page.getByRole('button', { name: 'Back', exact: true }).tap();
  await expect(inFrame(page, 'h1')).toHaveText('First');
  await page.getByRole('button', { name: 'Back', exact: true }).tap();
  await expect(page.locator(PANE)).toHaveCount(0);

  releaseRead();
  await page.waitForTimeout(150);

  await expect(page.locator(PANE)).toHaveCount(0);
  await expect(page.locator('#mobile-path')).toHaveText(first);
  expect(new URL(page.url()).searchParams.get('file')).toBe(first);
});

test('closing preview before buildHeader microtask runs does not touch detached pane', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const orig = window.queueMicrotask.bind(window);
    const w = window as unknown as {
      __deferMicrotasks?: boolean;
      __deferredMicrotasks?: Array<() => void>;
      __flushDeferredMicrotasks?: () => void;
    };
    w.__deferMicrotasks = false;
    w.__deferredMicrotasks = [];
    w.__flushDeferredMicrotasks = () => {
      const items = w.__deferredMicrotasks?.splice(0) ?? [];
      for (const fn of items) fn();
    };
    window.queueMicrotask = (fn: () => void) => {
      if (w.__deferMicrotasks) {
        w.__deferredMicrotasks?.push(fn);
      } else {
        orig(fn);
      }
    };
  });

  const md = write('microtask.md', '# Hello\n');
  await page.emulateMedia({ colorScheme: 'dark' });
  await openMobile(page, md);

  await page.evaluate(() => {
    (window as unknown as { __deferMicrotasks: boolean }).__deferMicrotasks = true;
  });
  await openPreview(page);

  await page.evaluate(() => {
    const pane = document.querySelector('.mobile-preview-pane');
    (window as unknown as { __detachedPane: Element | null }).__detachedPane = pane;
  });

  await page.getByRole('button', { name: 'Back', exact: true }).tap();
  await expect(page.locator(PANE)).toHaveCount(0);

  await page.evaluate(() => {
    const w = window as unknown as {
      __deferMicrotasks: boolean;
      __flushDeferredMicrotasks: () => void;
    };
    w.__deferMicrotasks = false;
    w.__flushDeferredMicrotasks();
  });

  await page.emulateMedia({ colorScheme: 'light' });
  const detachedTheme = await page.evaluate(() => {
    const pane = (window as unknown as { __detachedPane: Element | null }).__detachedPane;
    return pane?.getAttribute('data-theme') ?? null;
  });
  expect(detachedTheme).toBeNull();
});

test('switching from a pre-existing conflicted file shows dismissible outgoing-conflict notice', async ({
  page,
}) => {
  const b = write('target.md', '# Target\n');
  const conflicted = write('conflicted-pre.md', '# Base\n\n[go](target.md)');
  await openMobile(page, conflicted);
  await page.waitForTimeout(20);
  fs.writeFileSync(conflicted, '# Host Changed\n\n[go](target.md)', 'utf8');
  await page.locator('.cm-line').first().click();
  await page.keyboard.press('End');
  await page.keyboard.type(' LOCAL_PRE');
  await expect(page.locator('#mobile-status')).toHaveText('conflict');

  await openPreview(page);
  await inFrame(page, 'a').click();
  await expect(inFrame(page, 'h1')).toHaveText('Target');
  await page.getByRole('button', { name: 'Edit', exact: true }).tap();

  await expect(page.locator('#mobile-path')).toHaveText(b);
  await expect(page.locator('#mobile-conflict')).toBeHidden();
  await expect(page.locator('#mobile-notice')).toBeVisible();
  await expect(page.locator('#mobile-notice-text')).toContainText(conflicted);
  await expect(page.locator('#mobile-notice-text')).toContainText('draft');

  const savedDraft = await page.evaluate((filePath) => {
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i)!;
      if (key.includes(filePath)) return localStorage.getItem(key);
    }
    return null;
  }, conflicted);
  expect(savedDraft).toContain('LOCAL_PRE');

  await page.getByRole('button', { name: 'Dismiss notice' }).tap();
  await expect(page.locator('#mobile-notice')).toBeHidden();
});

test('ESTALE during switchFile flush shows dismissible outgoing-conflict notice and clears on leave', async ({
  page,
}) => {
  const b = write('target-estale.md', '# Target\n');
  const source = write('estale-on-switch.md', '# Base\n\n[go](target-estale.md)');
  await openMobile(page, source);

  // Edit offline first so autosave has not conflicted yet, then modify host right before Edit switch.
  await page.route('**/api/fs/write*', (route) => route.abort('internetdisconnected'));
  await page.locator('.cm-line').first().click();
  await page.keyboard.press('End');
  await page.keyboard.type(' LOCAL_FLUSH');
  await expect(page.locator('#mobile-status')).toHaveText('offline');

  await page.unrouteAll();
  await page.waitForTimeout(20);
  fs.writeFileSync(source, '# Host Wins\n\n[go](target-estale.md)', 'utf8');

  await openPreview(page);
  await inFrame(page, 'a').click();
  await expect(inFrame(page, 'h1')).toHaveText('Target');
  await page.getByRole('button', { name: 'Edit', exact: true }).tap();

  await expect(page.locator('#mobile-path')).toHaveText(b);
  await expect(page.locator('#mobile-conflict')).toBeHidden();
  await expect(page.locator('#mobile-notice')).toBeVisible();
  await expect(page.locator('#mobile-notice-text')).toContainText(source);
  expect(fs.readFileSync(source, 'utf8')).toContain('# Host Wins');

  const savedDraft = await page.evaluate((filePath) => {
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i)!;
      if (key.includes(filePath)) return localStorage.getItem(key);
    }
    return null;
  }, source);
  expect(savedDraft).toContain('LOCAL_FLUSH');

  // Navigating back to Files clears the outgoing-conflict notice.
  await page.getByRole('button', { name: 'Back to files' }).tap();
  await expect(page.locator('#mobile-notice')).toBeHidden();
});
