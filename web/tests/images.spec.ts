import { expect, test, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import {
  enableReadPixels,
  openEditor,
  readCanvasPixel,
  runNvimCommand,
  runNvimLua,
  runNvimRemoteLuaFile,
  startDaemon,
  waitForAnimationsSettled,
  waitForCanvasText,
  type DaemonHandle,
} from './helpers';

/** A solid RGB PNG. */
function png(width: number, height: number, [r, g, b]: [number, number, number]): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.from([0, ...Array.from({ length: width }, () => [r, g, b]).flat()]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const RED: [number, number, number] = [255, 0, 0];

let daemon: DaemonHandle;

test.beforeEach(async () => {
  daemon = await startDaemon();
  fs.writeFileSync(path.join(daemon.workdir, 'red.png'), png(200, 100, RED));
});

test.afterEach(async () => {
  await daemon.stop();
});

async function open(page: Page, file: string): Promise<void> {
  await enableReadPixels(page);
  await openEditor(page, daemon.url, { openFile: file, width: 900, height: 700 });
}

/** The RGB value at a CSS pixel offset from the top left of text line `row` (0-based). */
async function pixel(page: Page, x: number, row: number, dy: number): Promise<string> {
  const { ch, dpr } = await page.evaluate(() => ({
    ch: window.__webnvim!.cellHeight(),
    dpr: window.devicePixelRatio,
  }));
  const [r, g, b] = await readCanvasPixel(page, x * dpr, row * ch + dy * dpr);
  return `${r},${g},${b}`;
}

const images = (page: Page) => page.evaluate(() => window.__webnvim!.images());
const imageCount = (page: Page) => page.evaluate(() => window.__webnvim!.imageCount());

async function waitForImage(page: Page): Promise<void> {
  await expect.poll(() => imageCount(page)).toBeGreaterThan(0);
  await expect.poll(async () => (await images(page)).every((i) => i.hasTexture)).toBe(true);
  await waitForAnimationsSettled(page);
}

test('Markdown links show PNG and SVG images that scroll, clear and survive context loss', async ({
  page,
}) => {
  // The script and the external rectangle of the SVG must have no effect.
  fs.writeFileSync(
    path.join(daemon.workdir, 'my blue.svg'),
    `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="60" onload="window.pwned=1">
       <script>window.pwned = 1</script>
       <rect width="100" height="60" fill="#0000ff"/>
       <image href="${daemon.url}/api/fs/read?path=external" width="10" height="10"/>
     </svg>`,
  );
  const external: string[] = [];
  page.on('request', (req) => {
    if (req.url().includes('path=external')) external.push(req.url());
  });
  fs.copyFileSync(path.join(daemon.workdir, 'red.png'), path.join(daemon.workdir, 'red_(1).png'));
  const filler = Array.from({ length: 80 }, (_, i) => `line ${i}`).join('\n');
  fs.writeFileSync(
    path.join(daemon.workdir, 'doc.md'),
    `![red](red_(1).png)\n![blue](<my blue.svg> "title")\n![remote](https://example.com/a.png) \`![code](red.png)\`\n${filler}\n`,
  );
  await open(page, 'doc.md');
  await waitForImage(page);

  expect((await images(page)).map((i) => i.broken)).toEqual([false, false]);
  // Line 0 is the first link. The red image is below it, at its natural size.
  await expect.poll(() => pixel(page, 100, 1, 50)).toBe('255,0,0');
  expect(await pixel(page, 196, 1, 96)).toBe('255,0,0');
  expect(await pixel(page, 204, 1, 50)).not.toBe('255,0,0');
  expect(await pixel(page, 100, 1, 104)).not.toBe('255,0,0');
  const redRows = (await images(page))[0].rows;
  await expect.poll(() => pixel(page, 50, redRows + 2, 30)).toBe('0,0,255');
  expect(await page.evaluate(() => (window as { pwned?: number }).pwned)).toBeUndefined();
  expect(external).toEqual([]);

  // One screen line down: the image moves up with the text and is clipped at the top edge.
  await page.keyboard.press('Control+e');
  await waitForAnimationsSettled(page);
  await expect.poll(() => pixel(page, 100, 0, 50)).toBe('255,0,0');
  await page.keyboard.press('Control+e');
  await page.keyboard.press('Control+e');
  await waitForAnimationsSettled(page);
  const ch = await page.evaluate(() => window.__webnvim!.cellHeight());
  await expect.poll(() => pixel(page, 100, 0, 100 - 2 * ch - 4)).toBe('255,0,0');
  await expect.poll(() => pixel(page, 100, 0, 100 - 2 * ch + 4)).not.toBe('255,0,0');
  await runNvimCommand(page, ':1');
  await waitForAnimationsSettled(page);

  // A lost context drops the textures, and they are loaded again.
  await page.evaluate(async () => {
    const canvas = document.getElementById('editor-canvas') as HTMLCanvasElement;
    const ext = canvas.getContext('webgl2')!.getExtension('WEBGL_lose_context')!;
    ext.loseContext();
    await new Promise((resolve) => setTimeout(resolve, 100));
    ext.restoreContext();
  });
  await expect.poll(() => pixel(page, 100, 1, 50)).toBe('255,0,0');

  // Deleting the link removes its image, and undo brings it back.
  await runNvimCommand(page, ':1delete');
  await expect.poll(() => pixel(page, 150, 1, 80)).not.toBe('255,0,0');
  await page.keyboard.press('u');
  await expect.poll(() => pixel(page, 100, 1, 50)).toBe('255,0,0');

  await runNvimCommand(page, ':bwipeout!');
  await expect.poll(() => imageCount(page)).toBe(0);
});

test('place and clear show a broken file as a placeholder and remove it', async ({ page }) => {
  fs.writeFileSync(path.join(daemon.workdir, 'broken.png'), 'not a png');
  await open(page, 'note.txt');

  await runNvimLua(page, "_G.broken = require('webnvim.image').place('broken.png')");
  await waitForImage(page);
  expect(await images(page)).toMatchObject([{ broken: true }]);
  await expect.poll(() => pixel(page, 200, 1, 10)).toBe('59,42,48');

  await runNvimLua(page, "require('webnvim.image').clear(_G.broken)");
  await expect.poll(() => imageCount(page)).toBe(0);

  await runNvimLua(page, "require('webnvim.image').place('missing.png')");
  await expect.poll(async () => (await images(page)).map((i) => i.broken)).toEqual([true]);

  await runNvimLua(page, "require('webnvim.image').clear()");
  await expect.poll(() => imageCount(page)).toBe(0);
  // `:colorscheme` clears the highlight group that carries the ID.
  await runNvimLua(page, "require('webnvim.image').place('red.png')");
  await waitForImage(page);
  await runNvimCommand(page, ':colorscheme default');
  await expect.poll(() => pixel(page, 100, 1, 50)).toBe('255,0,0');
});

test('images clip in splits and under floats, and fill double-width cells', async ({ page }) => {
  await open(page, 'note.txt');
  await runNvimCommand(page, ':set ambiwidth=double');
  await runNvimLua(page, "require('webnvim.image').place('red.png')");
  await waitForImage(page);
  // No gaps between the cells.
  const cw = await page.evaluate(() => window.__webnvim!.cellWidth() / window.devicePixelRatio);
  for (let x = 2; x < 198; x += Math.floor(cw)) {
    expect(await pixel(page, x, 1, 50), `x=${x}`).toBe('255,0,0');
  }

  await runNvimCommand(page, ':vertical 10split');
  await waitForAnimationsSettled(page);
  await expect.poll(() => pixel(page, 5 * cw, 1, 50)).toBe('255,0,0');
  // Column 10 is the separator: the left window clips its image there.
  await expect.poll(() => pixel(page, 10.5 * cw, 1, 50)).not.toBe('255,0,0');
  await runNvimCommand(page, ':only');

  await runNvimLua(
    page,
    "vim.api.nvim_open_win(vim.api.nvim_create_buf(false, true), false, { relative = 'editor', row = 1, col = 2, width = 4, height = 2, style = 'minimal' })",
  );
  await waitForAnimationsSettled(page);
  await expect.poll(() => pixel(page, 4 * cw, 1, 8)).not.toBe('255,0,0');
  expect(await pixel(page, 12 * cw, 1, 8)).toBe('255,0,0');
});

test('a plugin shows an image with the Kitty graphics protocol', async ({ page }) => {
  await open(page, 'note.txt');
  // What an image plugin does: ask for the terminal name, send the file path, make a virtual
  // placement and write placeholder cells with the image ID as their foreground color.
  fs.writeFileSync(
    path.join(daemon.workdir, 'kitty.lua'),
    `
    vim.api.nvim_create_autocmd('TermResponse', {
      once = true,
      callback = function(ev) vim.g.term_reply = ev.data.sequence end,
    })
    vim.api.nvim_ui_send('\\27[>q')
    local id = 704543
    vim.api.nvim_ui_send('\\27_Gi=' .. id .. ',q=2,t=f,f=100;' .. vim.base64.encode(vim.fn.getcwd() .. '/red.png') .. '\\27\\\\')
    vim.api.nvim_ui_send('\\27_Ga=p,U=1,q=2,C=1,c=10,r=2,p=11,i=' .. id .. '\\27\\\\')
    vim.api.nvim_set_hl(0, 'KittyTest', { fg = id })
    local marks = { vim.fn.nr2char(0x305), vim.fn.nr2char(0x30D) }
    local lines = {}
    for row = 1, 2 do
      local cells = {}
      for col = 1, 2 do
        cells[col] = vim.fn.nr2char(0x10EEEE) .. marks[row] .. marks[col]
      end
      lines[row] = { { table.concat(cells), 'KittyTest' } }
    end
    vim.api.nvim_buf_set_extmark(0, vim.api.nvim_create_namespace('kitty_test'), 0, 0, { virt_lines = lines })
  `,
  );
  await runNvimRemoteLuaFile(page, path.join(daemon.workdir, 'kitty.lua'));

  await expect.poll(() => imageCount(page)).toBe(4);
  await waitForImage(page);
  await expect.poll(() => pixel(page, 4, 1, 4)).toBe(RED.join(','));
  await runNvimLua(
    page,
    `if (vim.g.term_reply or ''):find('kitty') then vim.api.nvim_buf_set_lines(0, 0, 1, false, {'detected'}) end`,
  );
  await waitForCanvasText(page, 'detected', { row: 0 });
});
