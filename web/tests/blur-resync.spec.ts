import { test, expect } from '@playwright/test';
import { decode } from '@msgpack/msgpack';
import fs from 'node:fs';
import path from 'node:path';
import { MultigridResyncController } from '../src/ui/App';
import {
  openEditor,
  runNvimCommand,
  runNvimLua,
  sampleCanvasCellRects,
  startDaemon,
  waitForAnimationsSettled,
} from './helpers';

test('overlapping floating windows composite cleanly with backdropBlur enabled', async ({
  page,
}) => {
  const daemon = await startDaemon();
  try {
    const luaPath = path.join(daemon.workdir, 'setup_floats.lua');
    fs.writeFileSync(
      luaPath,
      [
        'vim.opt.termguicolors = true',
        'vim.api.nvim_set_hl(0, "Normal", { bg = "#080818", fg = "#ffffff" })',
        'vim.api.nvim_set_hl(0, "LowerFloatBg", { bg = "#00e000", fg = "#ffffff" })',
        'vim.api.nvim_set_hl(0, "UpperFloatBg", { bg = "#080818", fg = "#ffffff" })',
        'local b1 = vim.api.nvim_create_buf(false, true)',
        'local l1 = {}',
        'for i = 1, 10 do',
        '  l1[i] = (i == 2) and "LOWER_CRISP             " or "                        "',
        'end',
        'vim.api.nvim_buf_set_lines(b1, 0, -1, true, l1)',
        'local w1 = vim.api.nvim_open_win(b1, false, {',
        '  relative = "editor", width = 24, height = 10, row = 4, col = 8,',
        '  anchor = "NW", border = "none", zindex = 50,',
        '})',
        'vim.wo[w1].winhighlight = "NormalFloat:LowerFloatBg"',
        'local b2 = vim.api.nvim_create_buf(false, true)',
        'local l2 = {}',
        'for i = 1, 10 do',
        '  if i == 2 then',
        '    l2[i] = "UPPER_OVERLAP           "',
        '  elseif i == 9 then',
        '    l2[i] = "             UPPER_CRISP"',
        '  else',
        '    l2[i] = "                        "',
        '  end',
        'end',
        'vim.api.nvim_buf_set_lines(b2, 0, -1, true, l2)',
        'local w2 = vim.api.nvim_open_win(b2, false, {',
        '  relative = "editor", width = 24, height = 10, row = 8, col = 18,',
        '  anchor = "NW", border = "none", zindex = 60,',
        '})',
        'vim.wo[w2].winhighlight = "NormalFloat:UpperFloatBg"',
        'vim.wo[w2].winblend = 15',
        '_G.test_w2 = w2',
      ].join('\n'),
      'utf8',
    );

    await page.setViewportSize({ width: 1024, height: 700 });
    await openEditor(page, daemon.url);

    await page.evaluate(() => {
      window.__webnvim!.setBackdropBlur(true);
    });
    await page.waitForFunction(() => window.__webnvim?.isBackdropBlurEnabled() === true);

    await runNvimCommand(page, `:luafile ${luaPath}`);

    await page.waitForFunction(() => {
      const api = window.__webnvim;
      if (!api) return false;
      const floats = api.getLayers().filter((l) => l.isFloating);
      const lower = floats.find((f) => f.zindex === 50);
      const upper = floats.find((f) => f.zindex === 60);
      if (!lower || !upper) return false;
      return (
        api.getGridRowText(lower.gridId, 1).includes('LOWER_CRISP') &&
        api.getGridRowText(upper.gridId, 8).includes('UPPER_CRISP')
      );
    });
    await waitForAnimationsSettled(page);

    const layerText = await page.evaluate(() => {
      const api = window.__webnvim!;
      const layers = api.getLayers().filter((l) => l.isFloating);
      const lower = layers.find((l) => l.zindex === 50)!;
      const upper = layers.find((l) => l.zindex === 60)!;

      return {
        lowerText: api.getGridRowText(lower.gridId, 1),
        upperText: api.getGridRowText(upper.gridId, 8),
      };
    });

    const blurSample = await sampleCanvasCellRects(page, {
      lowerOnlyBg: { colStart: 10, rowStart: 6, cols: 5, rows: 1 },
      lowerCrispText: { colStart: 8, rowStart: 5, cols: 11, rows: 1 },
      upperOnlyBg: { colStart: 34, rowStart: 14, cols: 5, rows: 1 },
      upperCrispText: { colStart: 31, rowStart: 16, cols: 11, rows: 1 },
      overlapBg: { colStart: 22, rowStart: 11, cols: 6, rows: 2 },
      overlapCrispText: { colStart: 18, rowStart: 9, cols: 13, rows: 1 },
    });

    expect(blurSample.glError).toBe(0);
    expect(layerText.lowerText).toContain('LOWER_CRISP');
    expect(layerText.upperText).toContain('UPPER_CRISP');

    // Lower float outside upper float stays bright green and crisp
    expect(blurSample.rects.lowerOnlyBg.avgG).toBeGreaterThan(150);
    expect(blurSample.rects.lowerOnlyBg.avgB).toBeLessThan(25);
    expect(blurSample.rects.lowerCrispText.whitePixels).toBeGreaterThan(10);
    expect(blurSample.rects.lowerCrispText.greenBgPixels).toBeGreaterThan(20);

    // Upper float outside lower float reflects dark base scene (#080818)
    expect(blurSample.rects.upperOnlyBg.avgG).toBeLessThan(15);
    expect(blurSample.rects.upperOnlyBg.avgB).toBeGreaterThan(15);
    expect(blurSample.rects.upperCrispText.whitePixels).toBeGreaterThan(10);

    // Inside overlap region, upper float composites over blurred lower float (not base-only scene)
    // while keeping upper float's text crisp
    expect(blurSample.rects.overlapBg.avgG).toBeGreaterThanOrEqual(
      blurSample.rects.upperOnlyBg.avgG + 20,
    );
    expect(blurSample.rects.overlapBg.avgG).toBeLessThan(blurSample.rects.lowerOnlyBg.avgG - 100);
    expect(blurSample.rects.overlapCrispText.whitePixels).toBeGreaterThan(10);

    // Non-blurred fallback still renders cleanly with zero GL errors
    await page.evaluate(() => {
      window.__webnvim!.setBackdropBlur(false);
    });
    await page.waitForFunction(() => window.__webnvim?.isBackdropBlurEnabled() === false);
    await waitForAnimationsSettled(page);

    const noBlurSample = await sampleCanvasCellRects(page, {
      lowerOnlyBg: { colStart: 10, rowStart: 6, cols: 5, rows: 1 },
      overlapBg: { colStart: 22, rowStart: 11, cols: 6, rows: 2 },
    });

    expect(noBlurSample.glError).toBe(0);
    expect(noBlurSample.rects.lowerOnlyBg.avgG).toBeGreaterThan(180);

    // Setting winblend = 0 makes upper float opaque
    await runNvimLua(page, 'vim.wo[_G.test_w2].winblend = 0; vim.cmd("redraw")');
    await waitForAnimationsSettled(page);
    const opaqueSample = await sampleCanvasCellRects(page, {
      lowerOnlyBg: { colStart: 10, rowStart: 6, cols: 5, rows: 1 },
      overlapBg: { colStart: 22, rowStart: 11, cols: 6, rows: 2 },
    });

    expect(opaqueSample.glError).toBe(0);
    expect(opaqueSample.rects.lowerOnlyBg.avgG).toBeGreaterThan(180);
    expect(opaqueSample.rects.overlapBg.avgG).toBeLessThan(15);
  } finally {
    await daemon.stop();
  }
});

test('resizing viewport with backdropBlur enabled reallocates FBO targets without GL errors and preserves float rendering', async ({
  page,
}) => {
  const daemon = await startDaemon();
  try {
    const luaPath = path.join(daemon.workdir, 'resize_blur.lua');
    fs.writeFileSync(
      luaPath,
      [
        'vim.opt.termguicolors = true',
        'vim.opt.cursorline = false',
        'vim.api.nvim_set_hl(0, "Normal", { bg = "#080818", fg = "#ffffff" })',
        'vim.api.nvim_set_hl(0, "GreenBackdrop", { bg = "#00e000", fg = "#ffffff" })',
        'vim.api.nvim_set_hl(0, "ResizeFloatBg", { bg = "#080818", fg = "#ffffff" })',
        'local root_buf = vim.api.nvim_get_current_buf()',
        'local lines = {}',
        'for i = 1, 30 do lines[i] = string.rep(" ", 60) end',
        'vim.api.nvim_buf_set_lines(root_buf, 0, -1, true, lines)',
        'local ns = vim.api.nvim_create_namespace("green_backdrop")',
        'for r = 2, 16 do',
        '  vim.api.nvim_buf_add_highlight(root_buf, ns, "GreenBackdrop", r, 4, 40)',
        'end',
        'local fbuf = vim.api.nvim_create_buf(false, true)',
        'local flines = {}',
        'for i = 1, 8 do',
        '  flines[i] = (i == 2) and "  RESIZE_BLUR_CRISP     " or "                        "',
        'end',
        'vim.api.nvim_buf_set_lines(fbuf, 0, -1, true, flines)',
        'local fwin = vim.api.nvim_open_win(fbuf, false, {',
        '  relative = "editor", width = 24, height = 8, row = 3, col = 6,',
        '  anchor = "NW", border = "none", zindex = 50,',
        '})',
        'vim.wo[fwin].winhighlight = "NormalFloat:ResizeFloatBg"',
        'vim.wo[fwin].winblend = 15',
      ].join('\n'),
      'utf8',
    );

    await openEditor(page, daemon.url, { width: 1024, height: 700 });
    await page.evaluate(() => window.__webnvim!.setBackdropBlur(true));
    await page.waitForFunction(() => window.__webnvim?.isBackdropBlurEnabled() === true);

    await runNvimCommand(page, `:luafile ${luaPath}`);
    await page.waitForFunction(() => {
      const api = window.__webnvim;
      if (!api) return false;
      const f = api.getLayers().find((l) => l.isFloating && l.zindex === 50);
      return f !== undefined && api.getGridRowText(f.gridId, 1).includes('RESIZE_BLUR_CRISP');
    });

    const assertFloatBlurComposite = async () => {
      await waitForAnimationsSettled(page);
      const sample = await sampleCanvasCellRects(page, {
        floatBlurBg: { colStart: 10, rowStart: 6, cols: 12, rows: 3 },
        floatCrispText: { colStart: 8, rowStart: 4, cols: 17, rows: 1 },
      });
      expect(sample.glError).toBe(0);
      expect(sample.rects.floatBlurBg.avgG).toBeGreaterThan(20);
      expect(sample.rects.floatBlurBg.avgG).toBeLessThan(80);
      expect(sample.rects.floatCrispText.whitePixels).toBeGreaterThan(10);
    };

    const resizeAndWait = async (width: number, height: number) => {
      await page.setViewportSize({ width, height });
      await page.waitForFunction(
        ({ w, h }) => {
          const canvas = document.getElementById('editor-canvas') as HTMLCanvasElement | null;
          const api = window.__webnvim;
          if (!canvas || !api) return false;
          const dpr = window.devicePixelRatio || 1;
          return (
            Math.abs(canvas.width - Math.floor(w * dpr)) <= 2 &&
            Math.abs(canvas.height - Math.floor(h * dpr)) <= 2 &&
            api.cols() === Math.floor(canvas.width / api.cellWidth()) &&
            api.rows() === Math.floor(canvas.height / api.cellHeight()) &&
            api.getLayers().some((l) => l.isFloating && l.zindex === 50)
          );
        },
        { w: width, h: height },
      );
    };

    await assertFloatBlurComposite();

    // Shrink viewport while backdropBlur is active -> reallocates FBOs cleanly
    await resizeAndWait(720, 480);
    await assertFloatBlurComposite();

    // Expand viewport while backdropBlur is active -> reallocates FBOs cleanly
    await resizeAndWait(1180, 780);
    await assertFloatBlurComposite();

    // Toggle backdropBlur off, resize, then re-enable -> blur targets reallocate cleanly
    await page.evaluate(() => window.__webnvim!.setBackdropBlur(false));
    await page.waitForFunction(() => window.__webnvim?.isBackdropBlurEnabled() === false);
    await resizeAndWait(900, 600);
    await page.evaluate(() => window.__webnvim!.setBackdropBlur(true));
    await page.waitForFunction(() => window.__webnvim?.isBackdropBlurEnabled() === true);
    await assertFloatBlurComposite();
  } finally {
    await daemon.stop();
  }
});

test('MultigridResyncController guards resyncInFlight across reconnect generations', async () => {
  const createDeferred = () => {
    let resolve!: () => void;
    let reject!: (err: unknown) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  const controller = new MultigridResyncController();

  // Generation 1 connects and starts resync
  const gen1 = controller.onOpen();
  const d1 = createDeferred();
  let gen1ContinuedAfterAwait = false;
  const started1 = controller.startIfNeeded(true, true, async (gen) => {
    await d1.promise;
    if (controller.isCurrentGeneration(gen)) {
      gen1ContinuedAfterAwait = true;
    }
  });
  expect(started1).toBe(true);
  expect(controller.isResyncInFlight()).toBe(true);

  // Socket closes and reconnects on generation 2 before gen1 settles
  controller.onClose();
  expect(controller.isResyncInFlight()).toBe(false);
  const gen2 = controller.onOpen();
  expect(gen2).toBeGreaterThan(gen1);

  // Generation 2 starts its own resync
  const d2 = createDeferred();
  const started2 = controller.startIfNeeded(true, true, async () => {
    await d2.promise;
  });
  expect(started2).toBe(true);
  expect(controller.isResyncInFlight()).toBe(true);

  // Earlier generation (gen1) rejects AFTER gen2's resync started:
  // gen2's resyncInFlight must remain true.
  d1.reject(new Error('stale gen1 failure'));
  await new Promise((r) => setTimeout(r, 0));
  expect(gen1ContinuedAfterAwait).toBe(false);
  expect(controller.isResyncInFlight()).toBe(true);
  expect(controller.clearInFlightForReattach(gen1)).toBe(false);
  expect(controller.isResyncInFlight()).toBe(true);

  // Current generation (gen2) rejects while still on gen2:
  // resyncInFlight must recover to false.
  d2.reject(new Error('current gen2 failure'));
  await new Promise((r) => setTimeout(r, 0));
  expect(controller.isResyncInFlight()).toBe(false);
});

test('MultigridResyncController only triggers on initial post-onOpen attach and skips mid-session transients', async () => {
  const controller = new MultigridResyncController({ settleDelayMs: 30 });
  let runCalls = 0;
  const run = async (): Promise<void> => {
    runCalls += 1;
  };

  // Generation 1 opens and settles cleanly on initial redraw flush
  controller.onOpen();
  expect(controller.isSettled()).toBe(false);
  expect(controller.onRedrawFlush(false, true, run)).toBe(false);
  expect(controller.isSettled()).toBe(true);
  expect(controller.hasPendingSettle()).toBe(false);

  // Mid-session :vsplit / float creation where needsMultigridResync is transiently true across two frames
  expect(controller.onRedrawFlush(true, true, run)).toBe(false);
  expect(controller.hasPendingSettle()).toBe(false);
  await new Promise((r) => setTimeout(r, 15));
  expect(controller.onRedrawFlush(true, true, run)).toBe(false);
  await new Promise((r) => setTimeout(r, 45));
  expect(controller.onRedrawFlush(false, true, run)).toBe(false);
  expect(controller.startIfNeeded(true, true, run)).toBe(false);
  expect(runCalls).toBe(0);

  // Generation 2 reconnects and experiences transient split-flush ordering during initial attach
  controller.onClose();
  controller.onOpen();
  expect(controller.isSettled()).toBe(false);

  let stillNeedsResync = true;
  expect(
    controller.onRedrawFlush(true, true, run, () => stillNeedsResync),
  ).toBe(false);
  expect(controller.hasPendingSettle()).toBe(true);
  await new Promise((r) => setTimeout(r, 10));

  // Placement + grid_line arrives before the 30ms settle window expires
  stillNeedsResync = false;
  expect(
    controller.onRedrawFlush(false, true, run, () => stillNeedsResync),
  ).toBe(false);
  expect(controller.isSettled()).toBe(true);
  expect(controller.hasPendingSettle()).toBe(false);
  await new Promise((r) => setTimeout(r, 45));
  expect(runCalls).toBe(0);

  // Generation 3 reconnects with a genuinely stuck initial attach -> fires once after settle delay
  controller.onClose();
  controller.onOpen();
  expect(controller.onRedrawFlush(true, true, run, () => true)).toBe(false);
  expect(controller.hasPendingSettle()).toBe(true);
  await new Promise((r) => setTimeout(r, 55));
  expect(runCalls).toBe(1);
  expect(controller.hasPendingSettle()).toBe(false);
  // Subsequent flushes in the same generation do not re-trigger
  expect(controller.onRedrawFlush(true, true, run, () => true)).toBe(false);
  await new Promise((r) => setTimeout(r, 45));
  expect(runCalls).toBe(1);

  // Generation 4 reconnects, arms settle timer, and disposes before timer expires
  controller.onClose();
  controller.onOpen();
  controller.onRedrawFlush(true, true, run, () => true);
  expect(controller.hasPendingSettle()).toBe(true);
  controller.dispose();
  expect(controller.hasPendingSettle()).toBe(false);
  await new Promise((r) => setTimeout(r, 45));
  expect(runCalls).toBe(1);
});

test('mid-session :vsplit and float creation do not trigger nvim_ui_detach resync', async ({
  page,
}) => {
  const lines = Array.from({ length: 20 }, (_, i) => `split_row_${i}`).join('\n');
  const daemon = await startDaemon({ initialContent: `${lines}\n` });

  try {
    await page.addInitScript(() => {
      const sentFrames: number[][] = [];
      (window as unknown as { __sentRpcFrames: number[][] }).__sentRpcFrames = sentFrames;
      const origSend = WebSocket.prototype.send;
      WebSocket.prototype.send = function (
        data: string | ArrayBufferLike | Blob | ArrayBufferView,
      ) {
        if (data instanceof ArrayBuffer) {
          sentFrames.push(Array.from(new Uint8Array(data)));
        } else if (ArrayBuffer.isView(data)) {
          sentFrames.push(
            Array.from(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)),
          );
        }
        return origSend.call(this, data);
      };
    });

    await openEditor(page, daemon.url, {
      width: 1024,
      height: 700,
      expectedText: 'split_row_0',
    });

    const baselineSentCount = await page.evaluate(
      () => (window as unknown as { __sentRpcFrames: number[][] }).__sentRpcFrames.length,
    );

    // Trigger mid-session :vsplit and a floating window
    await page.keyboard.type(':vsplit', { delay: 5 });
    await page.keyboard.press('Enter');

    await page.waitForFunction(() => {
      const splits = (window.__webnvim?.getLayers() ?? []).filter((l) => l.kind === 1);
      return splits.length >= 2;
    });

    await runNvimLua(
      page,
      'local b=vim.api.nvim_create_buf(false,true); vim.api.nvim_buf_set_lines(b,0,-1,false,{"FLOAT_OK"}); vim.api.nvim_open_win(b,false,{relative="editor",width=12,height=3,row=2,col=4})',
    );

    await page.waitForFunction(() => {
      const layers = window.__webnvim?.getLayers() ?? [];
      const splits = layers.filter((l) => l.kind === 1);
      const floats = layers.filter((l) => l.isFloating);
      return splits.length >= 2 && floats.length >= 1;
    });

    const result = await page.evaluate((startIdx) => {
      const api = window.__webnvim!;
      const splits = api
        .getLayers()
        .filter((l) => l.kind === 1)
        .sort((a, b) => a.col - b.col);
      const floatLayer = api.getLayers().find((l) => l.isFloating)!;
      const frames = (window as unknown as { __sentRpcFrames: number[][] }).__sentRpcFrames.slice(
        startIdx,
      );
      return {
        leftRow0: api.getGridRowText(splits[0].gridId, 0),
        rightRow0: api.getGridRowText(splits[1].gridId, 0),
        floatRow0: api.getGridRowText(floatLayer.gridId, 0),
        frames,
      };
    }, baselineSentCount);

    expect(result.leftRow0).toContain('split_row_0');
    expect(result.rightRow0).toContain('split_row_0');
    expect(result.floatRow0).toContain('FLOAT_OK');

    const sentMethods = result.frames
      .map((bytes) => decode(new Uint8Array(bytes)))
      .filter((msg): msg is [number, number, string, unknown[]] => Array.isArray(msg) && msg[0] === 0)
      .map((msg) => msg[2]);

    expect(sentMethods).not.toContain('nvim_ui_detach');
    expect(sentMethods).not.toContain('nvim_ui_attach');
  } finally {
    await daemon.stop();
  }
});
