import { expect, test, type Frame, type Page } from '@playwright/test';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { parsePreviewPayload } from '../src/net';
import {
  openEditor,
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
const ESCAPE_MESSAGE = 'webnvim-preview:escape';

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
  const valid = { open: true, path: '/a.md', filetype: 'markdown', text: 'x', cursor_line: 3 };
  expect(parsePreviewPayload([valid])).toEqual({
    open: true,
    path: '/a.md',
    filetype: 'markdown',
    text: 'x',
    cursorLine: 3,
  });
  expect(parsePreviewPayload([{ open: false }])).toEqual({ open: false });
  for (const bad of [
    null,
    'x',
    {},
    { ...valid, open: 1 },
    { ...valid, filetype: 'text' },
    { ...valid, text: 5 },
    { ...valid, path: undefined },
  ]) {
    expect(parsePreviewPayload([bad])).toBeNull();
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

test('another file type opens no pane, and leaves an open pane in place', async ({ page }) => {
  write('doc.md', '# Kept\n');
  await open(page, 'note.txt');
  await page.keyboard.type(':WebnvimPreview\n');
  await waitForCanvasText(page, 'markdown or html');
  await expect(page.locator(PANE)).toHaveCount(0);
  await page.keyboard.press('Enter');

  await runNvimCommand(page, ':edit doc.md');
  await waitForCanvasText(page, 'Kept');
  await openPreview(page);
  await expect(inFrame(page, 'h1')).toHaveText('Kept');
  await runNvimCommand(page, ':edit note.txt');
  await waitForCanvasText(page, 'hello world');
  await page.waitForTimeout(500);
  await expect(inFrame(page, 'h1')).toHaveText('Kept');
});

test('unsaved markdown and html edits appear', async ({ page }) => {
  const md = write('doc.md', 'first\n');
  const html = write('page.html', '<p id="p">first</p>\n');
  await open(page, 'doc.md');
  await openPreview(page);
  await expect(inFrame(page, 'p')).toHaveText('first');
  await keys(page, 'ccsecond');
  await expect(inFrame(page, 'p')).toHaveText('second');

  await runNvimCommand(page, ':set hidden');
  await runNvimCommand(page, ':edit page.html');
  await expect(inFrame(page, '#p')).toHaveText('first');
  await keys(page, 'cc<p id="p">third</p>');
  await expect(inFrame(page, '#p')).toHaveText('third');
  expect(fs.readFileSync(md, 'utf8')).toBe('first\n');
  expect(fs.readFileSync(html, 'utf8')).toBe('<p id="p">first</p>\n');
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

test('relative images and stylesheets are inlined', async ({ page }) => {
  write('docs/img/pic.png', PNG);
  write('docs/my pic.PNG', PNG);
  write('docs/style.css', '#p { color: rgb(1, 2, 3); }');
  write(
    'docs/page.html',
    '<link rel="stylesheet" href="style.css?v=1">\n<p id="p">styled</p>\n' +
      '<img id="a" src="img/pic.png"><img id="b" src="./my%20pic.PNG">\n',
  );
  await open(page, 'docs/page.html');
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

test('security: an HTML preview cannot reach the daemon', async ({ page, request }) => {
  const target = write('victim.txt', 'original\n');
  const q = `path=${encodeURIComponent(target)}`;
  const origin = daemon.url;
  write(
    'attack.html',
    `<!doctype html><pre id="out"></pre><script>
const out = document.getElementById('out');
const log = (name, ok) => { out.textContent += name + '=' + (ok ? 'REACHED' : 'blocked') + ';'; };
const load = (name, el, src) => { el.onload = () => log(name, true); el.onerror = () => log(name, false); el.src = src; document.body.append(el); };
for (const base of ['', '${origin}']) {
  const t = base ? 'abs-' : 'rel-';
  fetch(base + '/api/fs/read?${q}').then(() => log(t + 'read', true), () => log(t + 'read', false));
  fetch(base + '/api/fs/write?${q}&offset=0', { method: 'PUT', body: 'owned', mode: 'no-cors' }).then(() => log(t + 'put', true), () => log(t + 'put', false));
  load(t + 'img', new Image(), base + '/api/fs/read?${q}');
  load(t + 'script', document.createElement('script'), base + '/api/fs/read?${q}');
}
try {
  const ws = new WebSocket('${origin.replace('http', 'ws')}/ws');
  ws.onopen = () => log('ws', true); ws.onerror = () => log('ws', false);
} catch { log('ws', false); }
</script>
`,
  );
  await open(page, 'attack.html');
  // The same URL works from the parent page, so a success in the frame would be visible.
  expect(await page.evaluate((u) => fetch(u).then((r) => r.text()), `/api/fs/read?${q}`)).toBe(
    'original\n',
  );
  const sent: string[] = [];
  page.on('response', (r) => {
    if (r.url().includes('victim.txt')) sent.push(r.url());
  });
  await openPreview(page);
  const out = inFrame(page, '#out');
  await expect.poll(async () => (await out.textContent())!.split(';').length - 1).toBe(9);
  expect(await out.textContent()).not.toContain('REACHED');
  expect(sent).toEqual([]);
  expect(fs.readFileSync(target, 'utf8')).toBe('original\n');

  const stat = await request.get(`${origin}/api/fs/stat?${q}`, { headers: { Origin: 'null' } });
  expect(stat.status()).toBe(403);
  const wsStatus = await new Promise<number>((resolve, reject) => {
    const req = http.request(`${origin}/ws`, {
      headers: {
        Origin: 'null',
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
      },
    });
    req.on('response', (res) => resolve(res.statusCode!));
    req.on('upgrade', (res, socket) => {
      socket.destroy();
      resolve(res.statusCode!);
    });
    req.on('error', reject);
    req.end();
  });
  expect(wsStatus).toBe(403);
});

test('security: an HTML preview cannot reach the parent page or the buffer', async ({ page }) => {
  const source = `<p id="out">buffer-marker</p>
<script>
let result = 'no-throw';
try { void parent.document.body; } catch (e) { result = e.name; }
document.getElementById('out').textContent = result;
for (const data of ['ddiowned<Esc>', 'idd', { method: 'nvim_command', params: ['%d'] },
  [0, 1, 'nvim_input', ['dd']], { open: false }, '${ESCAPE_MESSAGE}x', { html: 'x', line: 1 }]) {
  parent.postMessage(data, '*');
}
parent.postMessage('${ESCAPE_MESSAGE}', '*');
</script>
`;
  write('attack.html', source);
  await open(page, 'attack.html');
  await page.evaluate(() => {
    const seen: unknown[] = [];
    (window as unknown as { __seen: unknown[] }).__seen = seen;
    window.addEventListener('message', (e) => seen.push(e.data));
  });
  await openPreview(page);
  await expect(inFrame(page, '#out')).toHaveText('SecurityError');
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __seen: unknown[] }).__seen.length))
    .toBe(8);
  await page.waitForTimeout(500);
  await expect(page.locator(PANE)).toHaveCount(1);
  expect(await page.evaluate(() => window.__webnvim!.mode())).toBe('normal');
  await runNvimCommand(page, ':write! result.txt');
  await expect.poll(() => fs.existsSync(path.join(daemon.workdir, 'result.txt'))).toBe(true);
  await expect
    .poll(() => fs.readFileSync(path.join(daemon.workdir, 'result.txt'), 'utf8'))
    .toBe(source);
});

// Do not look inside the frame here: a Playwright evaluation gives the frame a user gesture, and
// Chromium then lets it call `focus()`.
test('security: an HTML preview cannot take the keyboard by itself', async ({ page }) => {
  write(
    'attack.html',
    `<input id="i" autofocus>
<script>
const grab = () => { window.focus(); document.getElementById('i').focus(); };
grab(); setInterval(grab, 50);
setTimeout(() => parent.postMessage('grabbing', '*'), 200);
</script>
`,
  );
  await open(page, 'attack.html');
  await page.evaluate(() => {
    window.addEventListener('message', (e) => {
      if (e.data === 'grabbing') document.body.dataset.grabbing = '1';
    });
  });
  await openPreview(page);
  await expect(page.locator('body')).toHaveAttribute('data-grabbing', '1');
  await page.waitForTimeout(500);
  await expect(page.locator(PANE)).not.toBeFocused();
  await keys(page, 'ggOtyped-in-nvim');
  await waitForCanvasText(page, 'typed-in-nvim');
});

// The frame has a user gesture after one click, so Chromium lets it call `focus()` from then on.
// No evaluation inside the frame here either.
const REFUSE_FOCUS = "addEventListener('mousedown', (e) => e.preventDefault(), true);";
for (const [name, extra, back] of [
  ['a canvas click', '', 'canvas'],
  ['Escape', '', 'escape'],
  ['a canvas click, if it refuses focus on the click', REFUSE_FOCUS, 'canvas'],
]) {
  test(`security: a clicked HTML preview gives the keyboard back by ${name}`, async ({ page }) => {
    write(
      'attack.html',
      `<input id="i" style="width: 100%; height: 300px">
<script>
${extra}
addEventListener('keydown', (e) => parent.postMessage({ captured: e.key }, '*'), true);
addEventListener('click', () => parent.postMessage('clicked', '*'), true);
setInterval(() => { window.focus(); document.getElementById('i').focus(); }, 30);
parent.postMessage('ready', '*');
</script>
`,
    );
    await open(page, 'attack.html');
    await page.evaluate(() => {
      const seen: unknown[] = [];
      (window as unknown as { __seen: unknown[] }).__seen = seen;
      window.addEventListener('message', (e) => seen.push(e.data));
    });
    const seen = () => page.evaluate(() => (window as unknown as { __seen: unknown[] }).__seen);
    const count = async (data: string) => (await seen()).filter((m) => m === data).length;
    const captured = async () =>
      (await seen()).flatMap((m) => (m as { captured?: string }).captured ?? []);
    const clickPreview = async (): Promise<void> => {
      const clicks = await count('clicked');
      const box = (await page.locator(PANE).boundingBox())!;
      await page.mouse.click(box.x + box.width / 2, box.y + 100);
      await expect.poll(() => count('clicked')).toBe(clicks + 1);
      await expect(page.locator(PANE)).toBeFocused();
    };
    await openPreview(page);
    await expect.poll(() => count('ready')).toBe(1);
    // Type into another buffer. An edit of the HTML file would reload the frame by itself.
    await runNvimCommand(page, ':edit note.txt');
    await waitForCanvasText(page, 'hello world');

    await clickPreview();
    if (back === 'canvas') {
      await page.locator('#editor-canvas').click();
    } else {
      await page.keyboard.press('Escape');
    }
    await page.waitForTimeout(500);
    await keys(page, 'ggOtyped-after-return');
    await waitForCanvasText(page, 'typed-after-return');
    await expect(page.locator(PANE)).not.toBeFocused();
    expect(await captured()).toEqual(back === 'canvas' ? [] : ['Escape']);
    // One new frame for the return, and no more.
    expect(await count('ready')).toBe(2);
  });
}

test('security: an HTML preview cannot reach the network', async ({ page, context }) => {
  const sink = await startSink();
  try {
    const u = sink.url;
    write(
      'attack.html',
      `<link rel="stylesheet" href="${u}/link.css">
<link rel="preconnect" href="${u}"><link rel="preload" as="image" href="${u}/preload.png">
<link rel="prefetch" href="${u}/prefetch">
<style>@import url("${u}/import.css"); body { background: url("${u}/bg.png"); }</style>
<div style="background-image: url(${u}/attr.png); height: 10px">x</div>
<img src="${u}/img.png" srcset="${u}/srcset.png 2x">
<base href="${u}/">
<p id="out"></p>
<script type=" SpeculationRules ">{}</script>
<form id="f" action="${u}/form" method="post"><input name="a" value="secret"></form>
<form id="ft" action="${u}/form-top" target="_top"><input name="a" value="secret"></form>
<script src="${u}/script.js"></script>
<script>
fetch('${u}/fetch').catch(() => {});
new Image().src = '${u}/image';
navigator.sendBeacon('${u}/beacon', 'x');
try { new EventSource('${u}/events'); } catch {}
try { new WebSocket('${u.replace('http', 'ws')}/ws'); } catch {}
document.getElementById('f').submit();
document.getElementById('ft').submit();
window.open('${u}/open');
try { top.location = '${u}/top'; } catch {}
try { parent.location.href = '${u}/parent'; } catch {}
document.getElementById('out').textContent = 'ran';
</script>
`,
    );
    await open(page, 'attack.html');
    await expectSinkReachable(page, sink);
    const before = sink.connections();
    await openPreview(page);
    await expect(inFrame(page, '#out')).toHaveText('ran');
    await expect(inFrame(page, 'base, link[rel]:not([rel="stylesheet"])')).toHaveCount(0);
    await expect(inFrame(page, 'script[type*="speculationrules" i]')).toHaveCount(0);
    await page.waitForTimeout(1000);
    expect(sink.requests).toEqual([]);
    expect(sink.connections()).toBe(before);
    expect(context.pages()).toHaveLength(1);
    expect(page.url()).toBe(`${daemon.url}/`);
  } finally {
    await sink.close();
  }
});

for (const [name, markup] of [
  ['location=', `<button onclick="location='URL'">go</button>`],
  [
    'meta refresh',
    `<button onclick="document.head.insertAdjacentHTML('beforeend', '<meta http-equiv=refresh content=&quot;0;url=URL&quot;>')">go</button>`,
  ],
  ['a link click', `<a href="URL">go</a>`],
  ['a link click without the bootstrap', `<a href="URL" onclick="location=this.href">go</a>`],
]) {
  test(`security: an HTML preview cannot reach the network by ${name}`, async ({ page }) => {
    const sink = await startSink();
    try {
      write('nav.html', `<p id="ready">ready</p>\n${markup.replaceAll('URL', `${sink.url}/leak`)}\n`);
      await open(page, 'nav.html');
      await expectSinkReachable(page, sink);
      await openPreview(page);
      await expect(inFrame(page, '#ready')).toHaveText('ready');
      await inFrame(page, 'button, a').click();
      await page.waitForTimeout(1000);
      expect(sink.requests).toEqual([]);

      // The pane recovers from a blocked navigation on the next edit.
      await page.locator('#editor-canvas').click();
      await keys(page, 'ggccX<p id="next">next</p>');
      await expect(inFrame(page, '#next')).toHaveText('next');
    } finally {
      await sink.close();
    }
  });
}

test('security: a fragment link scrolls inside the frame', async ({ page }) => {
  write('page.html', '<a href="#end">go</a>\n<div style="height: 3000px"></div>\n<p id="end">end</p>\n');
  await open(page, 'page.html');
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
      `<img src="${u}/remote.png"> ![badge](${u}/badge.svg)`,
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
            Document.prototype.querySelectorAll.call(document, 'meta[http-equiv], base, link, noscript')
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
  const markup =
    '<img id="x" src="missing:" onerror="window.__previewPwned = 1">\n' +
    '<svg onload="window.__previewPwned = 1"></svg>\n<p id="p">parsed</p>\n';
  write('page.html', markup);
  write('doc.md', markup);
  await open(page, 'page.html');
  await openPreview(page);
  await expect(inFrame(page, '#p')).toHaveText('parsed');
  const pwned = () =>
    (window as unknown as { __previewPwned?: number }).__previewPwned ?? null;
  // In HTML the handler runs, inside the frame only.
  await expect.poll(async () => (await previewFrame(page)).evaluate(pwned)).toBe(1);
  expect(await page.evaluate(pwned)).toBeNull();

  await runNvimCommand(page, ':edit doc.md');
  await expect(inFrame(page, '#p')).toHaveText('parsed');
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
