import { expect, test, type Frame, type Page } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { parsePreviewPayload } from '../src/net';
import {
  openEditor,
  readFileDuringSave,
  runNvimCommand,
  startDaemon,
  waitForAnimationsSettled,
  waitForCanvasText,
  type DaemonHandle,
} from './helpers';

const PANE = 'iframe.editor-preview';
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

let daemon: DaemonHandle;

test.beforeEach(async () => {
  daemon = await startDaemon();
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

const cols = (page: Page): Promise<number> => page.evaluate(() => window.__webnvim!.cols());

async function open(page: Page, rel: string): Promise<void> {
  await openEditor(page, daemon.url, { openFile: rel });
}

async function openPreview(page: Page): Promise<void> {
  await runNvimCommand(page, ':WebnvimPreview');
  await expect(page.locator(PANE)).toBeVisible();
}

async function previewFrame(page: Page): Promise<Frame> {
  const handle = await page.locator(PANE).elementHandle();
  const frame = await handle!.contentFrame();
  return frame!;
}

const inFrame = (page: Page, selector: string) => page.frameLocator(PANE).locator(selector);

/** Type normal-mode keys, ending any insert mode. */
async function keys(page: Page, text: string): Promise<void> {
  await page.keyboard.type(text, { delay: 2 });
  await page.keyboard.press('Escape');
  await waitForAnimationsSettled(page);
}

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

/** Prove that the sink can see this browser: a request from the parent page arrives. */
async function expectSinkReachable(page: Page, sink: Sink): Promise<void> {
  await page.evaluate((url) => fetch(`${url}/control`, { mode: 'no-cors' }), sink.url);
  expect(sink.requests).toContain('GET /control');
  sink.requests.length = 0;
}

test('the preview payload parser rejects malformed notifications', () => {
  const valid = { open: true, path: '/a.md', text: 'x', cursor_line: 3 };
  expect(parsePreviewPayload([valid])).toEqual({
    open: true,
    path: '/a.md',
    text: 'x',
    cursorLine: 3,
    colors: { dark: true },
  });
  expect(parsePreviewPayload([{ open: true, cursor_line: 7 }])).toEqual({
    open: true,
    cursorLine: 7,
  });
  expect(parsePreviewPayload([{ open: false }])).toEqual({ open: false });
  for (const bad of [
    null,
    'x',
    {},
    { open: true },
    { open: true, cursor_line: '7' },
    { ...valid, open: 1 },
    { ...valid, text: 5 },
    { ...valid, path: undefined },
    { open: true, path: undefined, cursor_line: 3 },
  ]) {
    expect(parsePreviewPayload([bad])).toBeNull();
  }
});

test('the preview payload parser keeps only integer colors and a boolean dark', () => {
  const colorsOf = (colors: unknown) => {
    const parsed = parsePreviewPayload([{ open: true, path: '', text: '', colors }]);
    return parsed?.open && 'colors' in parsed ? parsed.colors : null;
  };
  expect(colorsOf({ dark: false, bg: 0, fg: 0xffffff, link: 5 })).toEqual({
    dark: false,
    bg: 0,
    fg: 0xffffff,
    link: 5,
  });
  const bad = { dark: 'no', bg: -1, fg: 0x1000000, heading: 1.5, link: '#fff', border: null };
  expect(colorsOf({ ...bad, muted: NaN, code_bg: '1;}body{', other: 1 })).toEqual({ dark: true });
  expect(colorsOf(undefined)).toEqual({ dark: true });
  expect(colorsOf('red')).toEqual({ dark: true });
});

test('lua webnvim.preview sends cursor-only updates when changedtick, path, and colors are unchanged', () => {
  const luaRtp = path.resolve(import.meta.dirname, '..', '..', 'lua', 'webnvim');
  const script = `
    vim.opt.rtp:prepend(${JSON.stringify(luaRtp)})
    local rpc = require('webnvim.rpc')
    local sent = {}
    rpc.notify = function(method, payload)
      if method == rpc.methods.preview then
        local copy = vim.deepcopy(payload)
        table.insert(sent, copy)
      end
      return true
    end

    local preview = require('webnvim.preview')
    preview.setup()

    local buf = vim.api.nvim_get_current_buf()
    vim.bo[buf].filetype = 'markdown'
    vim.api.nvim_buf_set_lines(buf, 0, -1, false, { 'line 1', 'line 2', 'line 3' })
    vim.api.nvim_win_set_cursor(0, { 1, 0 })

    preview.toggle()
    assert(#sent == 1, 'expected initial full send, got ' .. #sent)
    assert(sent[1].open == true and sent[1].text == 'line 1\\nline 2\\nline 3', 'expected initial full payload')
    assert(sent[1].cursor_line == 1, 'expected initial cursor_line == 1')

    local function wait(ms, fn)
      vim.defer_fn(function()
        local ok, err = pcall(fn)
        if not ok then
          io.stderr:write('LUA_ERR: ' .. tostring(err) .. '\\n')
          vim.cmd('cq 1')
        end
      end, ms)
    end

    -- Move cursor to line 3 without changing buffer text.
    vim.api.nvim_win_set_cursor(0, { 3, 0 })
    wait(220, function()
      assert(#sent == 2, 'expected cursor-only update, got ' .. #sent)
      assert(sent[2].open == true and sent[2].cursor_line == 3, 'expected cursor_line == 3')
      assert(sent[2].text == nil and sent[2].path == nil, 'cursor-only update must omit text and path')

      -- Repeat CursorMoved on same line: should emit nothing.
      vim.api.nvim_exec_autocmds('CursorMoved', {})
      wait(220, function()
        assert(#sent == 2, 'expected no resend for unchanged cursor line, got ' .. #sent)

        -- ColorScheme change must still send full payload with text and updated colors.
        vim.api.nvim_exec_autocmds('ColorScheme', {})
        assert(#sent == 3, 'expected ColorScheme send, got ' .. #sent)
        assert(sent[3].text == 'line 1\\nline 2\\nline 3' and sent[3].cursor_line == 3, 'ColorScheme must preserve full payload')

        -- Modify buffer text: changedtick increases, so full payload must be sent.
        vim.api.nvim_buf_set_lines(buf, 1, 2, false, { 'line 2 edited' })
        wait(220, function()
          assert(#sent == 4, 'expected full send after edit, got ' .. #sent)
          assert(sent[4].text == 'line 1\\nline 2 edited\\nline 3', 'expected updated text after edit')

          -- Close and reopen: cached state must reset so reopen sends full payload.
          preview.close()
          assert(#sent == 5 and sent[5].open == false, 'expected close payload')
          preview.toggle()
          assert(#sent == 6 and sent[6].open == true and sent[6].text == 'line 1\\nline 2 edited\\nline 3', 'expected full payload after reopen')

          io.stdout:write('LUA_PREVIEW_CURSOR_ONLY_OK\\n')
          vim.cmd('qa!')
        end)
      end)
    end)
  `;

  const res = spawnSync(
    'nvim',
    ['--clean', '--headless', '-u', 'NONE', '-c', `lua assert(load([===[${script}]===]))()`],
    { encoding: 'utf8', timeout: 5000 },
  );
  const combined = `${res.stdout}\n${res.stderr}`;
  expect(res.status, combined).toBe(0);
  expect(combined).toContain('LUA_PREVIEW_CURSOR_ONLY_OK');
});

/** The `Normal` highlight of Neovim, as CSS colors. */
async function normalColors(page: Page): Promise<{ color: string; background: string }> {
  const name = `hl-${Math.random().toString(36).slice(2)}.txt`;
  await runNvimCommand(
    page,
    `:lua local h = vim.api.nvim_get_hl(0, {name='Normal'}); vim.fn.writefile({h.fg .. ' ' .. h.bg .. ' end'}, '${name}')`,
  );
  const file = path.join(daemon.workdir, name);
  await expect.poll(() => readFileDuringSave(file)).toContain('end');
  const [color, background] = fs
    .readFileSync(file, 'utf8')
    .split(' ', 2)
    .map((n) => `rgb(${Number(n) >> 16}, ${(Number(n) >> 8) & 255}, ${Number(n) & 255})`);
  return { color, background };
}

async function expectBodyColors(
  page: Page,
  colors: { color: string; background: string },
): Promise<void> {
  await expect(inFrame(page, 'body')).toHaveCSS('color', colors.color);
  await expect(inFrame(page, 'body')).toHaveCSS('background-color', colors.background);
}

test('the preview takes its colors from the colorscheme', async ({ page }) => {
  write('doc.md', '# Title\n');
  write('other.txt', 'not markdown\n');
  await open(page, 'doc.md');
  await openPreview(page);
  const initial = await normalColors(page);
  await expectBodyColors(page, initial);

  await runNvimCommand(page, ':colorscheme morning');
  const morning = await normalColors(page);
  expect(morning).not.toEqual(initial);
  await expectBodyColors(page, morning);

  await runNvimCommand(page, ':edit other.txt');
  await waitForCanvasText(page, 'not markdown');
  await runNvimCommand(page, ':colorscheme blue');
  const blue = await normalColors(page);
  expect(blue).not.toEqual(morning);
  await expectBodyColors(page, blue);
  await expect(inFrame(page, 'h1')).toHaveText('Title');
});

test('frontmatter renders as metadata', async ({ page }) => {
  write('doc.md', '---\ntitle: <b>x</b>\ntags: [a]\n---\n\nbody\n\n---\n');
  await open(page, 'doc.md');
  await openPreview(page);
  await expect(inFrame(page, '.frontmatter')).toHaveText('title: <b>x</b>\ntags: [a]\n');
  await expect(inFrame(page, '.frontmatter')).toHaveAttribute('data-line', '0');
  await expect(inFrame(page, 'b, h1, h2')).toHaveCount(0);
  await expect(inFrame(page, 'hr')).toHaveCount(1);

  // Without a closing line, the first line is a rule again.
  await runNvimCommand(page, ':%s/^---$/text/');
  await runNvimCommand(page, ':1s/.*/---/');
  await expect(inFrame(page, '.frontmatter')).toHaveCount(0);
  await expect(inFrame(page, 'hr')).toHaveCount(1);
});

test('math renders with KaTeX fonts from data URLs, also after a live edit', async ({ page }) => {
  const fontRequests: string[] = [];
  page.on('request', (request) => {
    const url = request.url();
    if (
      !url.startsWith('data:') &&
      !url.includes('SymbolsNerdFontMono') &&
      /KaTeX|\.(woff2?|ttf)\b/i.test(url)
    ) {
      fontRequests.push(url);
    }
  });
  write('doc.md', 'plain\n');
  await open(page, 'doc.md');
  await openPreview(page);
  await expect(inFrame(page, 'p')).toHaveText('plain');
  const srcdoc = await page.locator(PANE).getAttribute('srcdoc');

  await keys(page, 'ccinline $a^2$ here');
  await keys(page, 'o\n$$\n\\sum_{i=1}^n i\n$$');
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
  expect(await page.locator(PANE).getAttribute('srcdoc')).toBe(srcdoc);
  expect(fontRequests).toEqual([]);
});

test('security: hostile TeX makes no link, image or request', async ({ page }) => {
  const sink = await startSink();
  try {
    const u = sink.url;
    write(
      'doc.md',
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
    await open(page, 'doc.md');
    await expectSinkReachable(page, sink);
    const before = sink.connections();
    await openPreview(page);
    await expect(inFrame(page, 'p').last()).toHaveText('end');
    await expect(inFrame(page, '.katex').first()).toBeAttached();
    await page.waitForTimeout(500);
    await expect(inFrame(page, 'a, img, [data-x], .c')).toHaveCount(0);
    const frame = await previewFrame(page);
    expect(await frame.evaluate(() => (window as unknown as { __p?: number }).__p ?? null)).toBeNull();
    expect(sink.requests).toEqual([]);
    expect(sink.connections()).toBe(before);
  } finally {
    await sink.close();
  }
});

test('the command opens and closes the pane and resizes the grid', async ({ page }) => {
  write('doc.md', '# Title\n');
  await open(page, 'doc.md');
  const full = await cols(page);

  await openPreview(page);
  await expect(inFrame(page, 'h1')).toHaveText('Title');
  await expect.poll(() => cols(page)).toBeLessThan(full * 0.6);
  await expect(page.locator(PANE)).toHaveAttribute('sandbox', 'allow-scripts');

  await runNvimCommand(page, ':WebnvimPreview');
  await expect(page.locator(PANE)).toHaveCount(0);
  await expect.poll(() => cols(page)).toBe(full);
});

test('another file type, also HTML, opens no pane and leaves an open pane in place', async ({
  page,
}) => {
  write('doc.md', '# Kept\n');
  write('page.html', '<h1>Other</h1>\n');
  await open(page, 'page.html');
  await page.keyboard.type(':WebnvimPreview\n');
  await waitForCanvasText(page, 'needs a markdown buffer');
  await expect(page.locator(PANE)).toHaveCount(0);
  await page.keyboard.press('Enter');

  await runNvimCommand(page, ':edit doc.md');
  await waitForCanvasText(page, 'Kept');
  await openPreview(page);
  await expect(inFrame(page, 'h1')).toHaveText('Kept');
  await runNvimCommand(page, ':edit page.html');
  await waitForCanvasText(page, 'Other');
  await page.waitForTimeout(500);
  await expect(inFrame(page, 'h1')).toHaveText('Kept');
});

test('unsaved edits appear', async ({ page }) => {
  const md = write('doc.md', 'first\n');
  await open(page, 'doc.md');
  await openPreview(page);
  await expect(inFrame(page, 'p')).toHaveText('first');
  await keys(page, 'ccsecond');
  await expect(inFrame(page, 'p')).toHaveText('second');
  expect(fs.readFileSync(md, 'utf8')).toBe('first\n');
});

test('a markdown update keeps the scroll position and a cursor move follows', async ({ page }) => {
  write('doc.md', Array.from({ length: 200 }, (_, i) => `para ${i + 1}\n`).join('\n'));
  await open(page, 'doc.md');
  await openPreview(page);
  await expect(inFrame(page, 'p').first()).toHaveText('para 1');

  // para 150 is on buffer line 299.
  await runNvimCommand(page, ':299');
  await expect(inFrame(page, 'p').nth(149)).toBeInViewport();

  const frame = await previewFrame(page);
  await frame.evaluate(() => window.scrollTo(0, 300));
  await keys(page, 'A edited');
  await expect(inFrame(page, 'p').nth(149)).toHaveText('para 150 edited');
  await page.waitForTimeout(500);
  expect(await frame.evaluate(() => window.scrollY)).toBe(300);

  await runNvimCommand(page, ':1');
  await expect(inFrame(page, 'p').first()).toBeInViewport();
});

test('a second update during an image decode keeps the scroll position', async ({ page }) => {
  write('doc.md', 'first\n');
  await open(page, 'doc.md');
  await openPreview(page);
  await expect(inFrame(page, 'p')).toHaveText('first');
  const frame = await previewFrame(page);
  // Hold each decode, so that the second update arrives during the first.
  await frame.evaluate(() => {
    const held: Array<() => void> = [];
    Object.assign(window, { held });
    HTMLImageElement.prototype.decode = () => new Promise<void>((resolve) => held.push(resolve));
  });
  const post = (height: number): Promise<void> =>
    page.evaluate(
      ([selector, px]) => {
        const target = document.querySelector<HTMLIFrameElement>(selector)!.contentWindow!;
        target.postMessage({ html: `<img><div id="h${px}" style="height:${px}px"></div>` }, '*');
      },
      [PANE, height] as const,
    );
  const release = (): Promise<void> =>
    frame.evaluate(() => (window as unknown as { held: Array<() => void> }).held.splice(0).forEach((f) => f()));
  await post(4000);
  await expect(inFrame(page, '#h4000')).toBeAttached();
  await release();
  await frame.evaluate(() => window.scrollTo(0, 1000));
  // The first of these is too short for the position, as a document is before its images load.
  await post(10);
  await post(5000);
  await expect(inFrame(page, '#h5000')).toBeAttached();
  await release();
  await expect.poll(() => frame.evaluate(() => window.scrollY)).toBe(1000);
  await page.waitForTimeout(200);
  expect(await frame.evaluate(() => window.scrollY)).toBe(1000);
});

test('relative images and stylesheets are inlined', async ({ page }) => {
  write('docs/img/pic.png', PNG);
  write('docs/my pic.PNG', PNG);
  write('docs/style.css', '#p { color: rgb(1, 2, 3); }');
  write(
    'docs/doc.md',
    '<link rel="stylesheet" href="style.css?v=1">\n<p id="p">styled</p>\n' +
      '<img id="a" src="img/pic.png"><img id="b" src="./my%20pic.PNG">\n',
  );
  await open(page, 'docs/doc.md');
  await openPreview(page);
  await expect(inFrame(page, '#p')).toHaveCSS('color', 'rgb(1, 2, 3)');
  for (const id of ['#a', '#b']) {
    await expect(inFrame(page, id)).toHaveAttribute('src', /^data:image\/png;base64,/);
    await expect(inFrame(page, id)).toHaveJSProperty('naturalWidth', 1);
  }
});

test('Escape in the frame and a canvas click return the keys to Neovim', async ({ page }) => {
  write('doc.md', 'body text\n');
  await open(page, 'doc.md');
  await openPreview(page);
  await expect(inFrame(page, 'p')).toHaveText('body text');

  await inFrame(page, 'p').click();
  await expect(page.locator(PANE)).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator(PANE)).not.toBeFocused();
  await keys(page, 'ccafter escape');
  await expect(inFrame(page, 'p')).toHaveText('after escape');

  await inFrame(page, 'p').click();
  await expect(page.locator(PANE)).toBeFocused();
  await page.locator('#editor-canvas').click();
  await keys(page, 'ccafter click');
  await expect(inFrame(page, 'p')).toHaveText('after click');
});

test('the pane goes away at session end and a restart starts without it', async ({ page }) => {
  write('doc.md', '# Title\n');
  await open(page, 'doc.md');
  await openPreview(page);
  await page.keyboard.type(':qa!\n');
  await expect(page.locator('.editor-exit-overlay')).toBeVisible();
  await expect(page.locator(PANE)).toHaveCount(0);
  await page.locator('.editor-restart-btn').click();
  await page.waitForFunction(() => window.__webnvim?.isConnected() === true);
  await waitForAnimationsSettled(page);
  await expect(page.locator(PANE)).toHaveCount(0);
});

test('a slow asset read cannot resurrect a closed pane or overwrite a newer render', async ({
  page,
}) => {
  write('pic.png', PNG);
  write('doc.md', 'old\n\n![x](pic.png)\n');
  const held: Array<() => void> = [];
  await page.route(
    (url) => url.pathname === '/api/fs/read' && url.searchParams.get('path')!.endsWith('.png'),
    async (route) => {
      await new Promise<void>((resolve) => held.push(resolve));
      await route.continue();
    },
  );
  const release = (): void => {
    for (const resolve of held.splice(0)) resolve();
  };
  await open(page, 'doc.md');

  await page.keyboard.type(':WebnvimPreview\n');
  await expect.poll(() => held.length).toBe(1);
  await runNvimCommand(page, ':WebnvimPreview');
  release();
  await page.waitForTimeout(500);
  await expect(page.locator(PANE)).toHaveCount(0);

  await page.keyboard.type(':WebnvimPreview\n');
  await expect.poll(() => held.length).toBe(1);
  // Replace the whole buffer by a version with no image, which renders at once.
  await runNvimCommand(page, ':%delete');
  await keys(page, 'inew');
  await expect(inFrame(page, 'p')).toHaveText('new');
  release();
  await page.waitForTimeout(500);
  await expect(inFrame(page, 'body')).toHaveText('new');
});

// The pane has no code to take the keyboard back from the frame: nothing from the source may take it.
// Do not look inside the frame here: a Playwright evaluation gives the frame a user gesture.
test('security: markdown cannot take the keyboard by itself', async ({ page }) => {
  write(
    'doc.md',
    `<input autofocus>

<script>setInterval(() => { window.focus(); document.querySelector('input').focus(); }, 50)</script>

<img src="x" autofocus onerror="window.focus()">
`,
  );
  await open(page, 'doc.md');
  await openPreview(page);
  await page.waitForTimeout(500);
  await expect(page.locator(PANE)).not.toBeFocused();
  await keys(page, 'ggOtyped-in-nvim');
  await waitForCanvasText(page, 'typed-in-nvim');
  // Also after a live update, which puts the same elements in the frame again.
  await expect.poll(() => page.locator(PANE).getAttribute('srcdoc')).toContain('autofocus');
  await page.waitForTimeout(500);
  await expect(page.locator(PANE)).not.toBeFocused();
  await keys(page, 'ggOtyped-after-update');
  await waitForCanvasText(page, 'typed-after-update');
});

test('security: a fragment link scrolls inside the frame', async ({ page }) => {
  write('doc.md', '<a href="#end">go</a>\n<div style="height: 3000px"></div>\n<p id="end">end</p>\n');
  await open(page, 'doc.md');
  await openPreview(page);
  await inFrame(page, 'a').click();
  await expect(inFrame(page, '#end')).toBeInViewport();
});

test('security: markdown scripts never run, also after a live update', async ({ page }) => {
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
      // A link that has no `href` attribute, only an animated one.
      `<svg height="30"><a id="setlink"><set attributeName="href" to="${u}/set"/><text y="20">setlink</text></a></svg>`,
      `<img name="documentElement"><img name="querySelector"><img name="querySelectorAll"><img name="body"><img name="getElementById">`,
      `<form name="clobber"><input name="removeAttribute"><input name="hasAttribute"><input name="remove"></form>`,
    ].join('\n\n');
    write('doc.md', `# fixture\n\n${hostile}\n`);
    await open(page, 'doc.md');
    await expectSinkReachable(page, sink);
    const before = sink.connections();
    await openPreview(page);

    const check = async (heading: string): Promise<void> => {
      await expect(inFrame(page, 'h1')).toHaveText(heading);
      await expect(inFrame(page, '#js')).toHaveText('rawjs');
      await expect(inFrame(page, 'iframe')).toHaveCount(1);
      await inFrame(page, '#js').click();
      await inFrame(page, '#submit').click();
      await inFrame(page, `a[href="${u}/click"]`).click();
      await inFrame(page, '#setlink').click();
      await page.waitForTimeout(800);
      const frame = await previewFrame(page);
      // The fixture replaces `document` properties by elements: the markers are on `window`, and
      // the query uses the prototype.
      expect(await frame.evaluate(() => (window as unknown as { __p?: number }).__p ?? null)).toBeNull();
      expect(
        await frame.evaluate(
          () =>
            Document.prototype.querySelectorAll.call(document, 'meta[http-equiv], base, link:not([rel="stylesheet"]), noscript')
              .length,
        ),
      ).toBe(2); // the two metas of the preview prefix
      await expect(inFrame(page, 'h1')).toHaveText(heading);
      expect(sink.requests).toEqual([]);
      expect(sink.connections()).toBe(before);
    };

    await check('fixture');
    await page.locator('#editor-canvas').click();
    const srcdoc = await page.locator(PANE).getAttribute('srcdoc');
    await keys(page, 'ggccX# updated');
    await keys(page, 'ggx');
    await keys(page, 'ggx');
    await keys(page, 'ggI# ');
    await expect(inFrame(page, 'h1')).toBeVisible();
    await runNvimCommand(page, ':1s/.*/# updated');
    await check('updated');
    expect(await page.locator(PANE).getAttribute('srcdoc')).toBe(srcdoc); // updated by postMessage
  } finally {
    await sink.close();
  }
});

test('security: source handlers never run in the parent window', async ({ page }) => {
  write(
    'doc.md',
    '<img id="x" src="missing:" onerror="window.__previewPwned = 1">\n' +
      '<svg onload="window.__previewPwned = 1"></svg>\n<p id="p">parsed</p>\n',
  );
  await open(page, 'doc.md');
  await openPreview(page);
  await expect(inFrame(page, '#p')).toHaveText('parsed');
  const pwned = () =>
    (window as unknown as { __previewPwned?: number }).__previewPwned ?? null;
  await page.waitForTimeout(500);
  expect(await (await previewFrame(page)).evaluate(pwned)).toBeNull();
  expect(await page.evaluate(pwned)).toBeNull();
});

test('security: only allowed local assets are inlined', async ({ page }) => {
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
  const img = (ref: string, i: number, kind: string) =>
    `<img id="${kind}${i}" src="${ref}">`;
  write(
    'docs/doc.md',
    [
      ...allowed.map((ref, i) => img(ref, i, 'ok')),
      ...denied.map((ref, i) => img(ref, i, 'no')),
      '<link rel="stylesheet" href="secret.txt">',
      '<link rel="stylesheet" href="sub/css">',
      '<p id="end">end</p>',
    ].join('\n\n'),
  );
  await open(page, 'docs/doc.md');
  await openPreview(page);
  await expect(inFrame(page, '#end')).toHaveText('end');
  for (let i = 0; i < allowed.length; i += 1) {
    await expect(inFrame(page, `#ok${i}`), allowed[i]).toHaveAttribute('src', /^data:/);
  }
  for (let i = 0; i < denied.length; i += 1) {
    await expect(inFrame(page, `#no${i}`), denied[i]).not.toHaveAttribute('src', /^data:/);
  }
  await expect(inFrame(page, 'link[href="sub/css"]')).toHaveCount(1);
  const html = await (await previewFrame(page)).content();
  expect(html).not.toContain(Buffer.from('top secret').toString('base64'));
});

test('security: one render inlines at most 25 MiB', async ({ page }) => {
  for (const name of ['a', 'b', 'c']) write(`${name}.png`, Buffer.alloc(9 * 1024 * 1024));
  write('doc.md', '<img id="a" src="a.png">\n<img id="b" src="b.png">\n<img id="c" src="c.png">\n');
  await open(page, 'doc.md');
  await openPreview(page);
  await expect(inFrame(page, '#c')).toHaveAttribute('src', 'c.png', { timeout: 20_000 });
  await expect(inFrame(page, '#a')).toHaveAttribute('src', /^data:/);
  await expect(inFrame(page, '#b')).toHaveAttribute('src', /^data:/);
});

const HEADER = '.editor-preview-path';

/** Evaluate a Lua expression in Neovim and return it as a string. */
async function luaValue(page: Page, expression: string): Promise<string> {
  const name = `lua-${Math.random().toString(36).slice(2)}.txt`;
  await runNvimCommand(
    page,
    `:lua vim.fn.writefile({tostring(${expression}), 'end'}, '${daemon.workdir}/${name}')`,
  );
  const file = path.join(daemon.workdir, name);
  await expect.poll(() => readFileDuringSave(file)).toContain('end');
  return fs.readFileSync(file, 'utf8').split('\n')[0];
}

test('the header shows the path and the close button closes the preview', async ({ page }) => {
  const md = write('doc.md', '# Title\n');
  await open(page, 'doc.md');
  const full = await cols(page);
  await openPreview(page);
  await expect(page.locator(HEADER)).toHaveText(md);
  await expect(page.locator(HEADER)).toHaveAttribute('title', md);

  await page.locator('.editor-preview-close').click();
  await expect(page.locator(PANE)).toHaveCount(0);
  await expect(page.locator(HEADER)).toHaveCount(0);
  await expect.poll(() => cols(page)).toBe(full);
  await keys(page, 'ccafter close');
  await waitForCanvasText(page, 'after close');
  await openPreview(page);
  await expect(inFrame(page, 'p')).toHaveText('after close');

  await runNvimCommand(page, ':enew!');
  await runNvimCommand(page, ':set filetype=markdown');
  await keys(page, 'iunnamed');
  await expect(page.locator(HEADER)).toHaveText('[No Name]');
});

test('a file argument pins a file without a buffer', async ({ page }) => {
  const doc = write('other/doc.md', '# Other\n');
  await open(page, 'note.txt');
  await runNvimCommand(page, ':WebnvimPreview other/doc.md');
  await expect(inFrame(page, 'h1')).toHaveText('Other');
  await expect(page.locator(HEADER)).toHaveText(doc);
  expect(await luaValue(page, "vim.fn.expand('%:t')")).toBe('note.txt');
  expect(await luaValue(page, `vim.fn.bufexists('${doc}')`)).toBe('0');

  // Not a Markdown name: an error, and the pane stays.
  await page.keyboard.type(':WebnvimPreview note.txt\n');
  await waitForCanvasText(page, 'needs a markdown file');
  await page.keyboard.press('Escape');
  await expect(inFrame(page, 'h1')).toHaveText('Other');
});

test('a pinned buffer shows unsaved edits until another markdown buffer is entered', async ({
  page,
}) => {
  write('a.md', 'file a\n');
  write('b.md', 'file b\n');
  write('c.md', 'file c\n');
  await open(page, 'b.md');
  await keys(page, 'ccunsaved b');
  await runNvimCommand(page, ':set hidden');
  await runNvimCommand(page, ':edit a.md');
  await runNvimCommand(page, ':WebnvimPreview b.md');
  await expect(inFrame(page, 'p')).toHaveText('unsaved b');
  // An edit of the buffer while it is not the current one.
  await runNvimCommand(page, ":lua vim.api.nvim_buf_set_lines(vim.fn.bufnr('b.md'), 0, -1, false, {'api edit'})");
  await expect(inFrame(page, 'p')).toHaveText('api edit');
  // The markdown buffer of the pin does not end it.
  await keys(page, 'ccedit of a');
  await page.waitForTimeout(500);
  await expect(inFrame(page, 'p')).toHaveText('api edit');
  await runNvimCommand(page, ':edit c.md');
  await expect(inFrame(page, 'p')).toHaveText('file c');
});

test('links to local markdown files are followed', async ({ page }) => {
  const top = write('my top.md', '# Top\n');
  const other = write('other/abs.md', '# Absolute\n');
  write(
    'docs/start.md',
    `# Start\n\n[rel](../my%20top.md?x#y)\n`,
  );
  write('docs/abs.md', `[abs](${other})\n`);
  await open(page, 'docs/start.md');
  await openPreview(page);

  await inFrame(page, 'a').click();
  await expect(inFrame(page, 'h1')).toHaveText('Top');
  await expect(page.locator(HEADER)).toHaveText(top);
  await expect(page.locator(PANE)).not.toBeFocused();
  await keys(page, 'ggOkeys in nvim');
  await waitForCanvasText(page, 'keys in nvim');

  await runNvimCommand(page, ':WebnvimPreview docs/abs.md');
  await inFrame(page, 'a').click();
  await expect(inFrame(page, 'h1')).toHaveText('Absolute');
  await expect(page.locator(HEADER)).toHaveText(other);
});

test('security: other links leave the pane on the same document', async ({ page }) => {
  write('t.md', '# Target\n');
  write('note.md.txt', 'no\n');
  const hrefs = [
    'http://example.invalid/t.md',
    'javascript:t.md',
    `file://${path.join(daemon.workdir, 't.md')}`,
    `//${path.join(daemon.workdir, 't.md')}`,
    'note.txt',
    'note.md.txt',
    't%00.md',
    'x%5C..%5Ct.md',
    '%zz',
    'missing.md',
  ];
  write('doc.md', `# Start\n\n${hrefs.map((h, i) => `<a id="l${i}" href="${h}">${h}</a>`).join('\n\n')}\n`);
  await open(page, 'doc.md');
  await openPreview(page);
  for (let i = 0; i < hrefs.length; i += 1) {
    await inFrame(page, `#l${i}`).click();
    await expect(page.locator(PANE)).not.toBeFocused();
  }
  await waitForCanvasText(page, 'cannot read');
  await page.waitForTimeout(500);
  await expect(inFrame(page, 'h1')).toHaveText('Start');
  await expect(page.locator(HEADER)).toHaveText(path.join(daemon.workdir, 'doc.md'));
});

test('security: the asset root is the directory of the shown file', async ({ page }) => {
  write('a/only-a.png', PNG);
  write('a/b/own.png', PNG);
  write('top.png', PNG);
  write('a/doc.md', '[go](b/linked.md)\n');
  write(
    'a/b/linked.md',
    '# Linked\n\n<img id="own" src="own.png"><img id="a" src="only-a.png"><img id="up" src="../only-a.png">\n',
  );
  await open(page, 'a/doc.md');
  await openPreview(page);
  await inFrame(page, 'a').click();
  await expect(inFrame(page, 'h1')).toHaveText('Linked');
  await expect(inFrame(page, '#own')).toHaveAttribute('src', /^data:/);
  await expect(inFrame(page, '#a')).toHaveAttribute('src', 'only-a.png');
  await expect(inFrame(page, '#up')).toHaveAttribute('src', '../only-a.png');
});
