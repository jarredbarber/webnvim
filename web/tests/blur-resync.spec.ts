import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { MultigridResyncController } from '../src/ui/App';
import { openEditor, startDaemon } from './helpers';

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
      ].join('\n'),
      'utf8',
    );

    await page.setViewportSize({ width: 1024, height: 700 });
    await openEditor(page, daemon.url);

    await page.evaluate(() => {
      window.__webnvim!.setBackdropBlur(true);
    });
    await page.waitForFunction(() => window.__webnvim?.isBackdropBlurEnabled() === true);

    await page.keyboard.type(`:luafile ${luaPath}`, { delay: 2 });
    await page.keyboard.press('Enter');

    await page.waitForFunction(() => {
      const floats = (window.__webnvim?.getLayers() ?? []).filter((l) => l.isFloating);
      return (
        floats.length >= 2 &&
        floats.some((f) => f.zindex === 50) &&
        floats.some((f) => f.zindex === 60)
      );
    });

    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );

    const blurStats = await page.evaluate(() => {
      const api = window.__webnvim!;
      const canvas = document.getElementById('editor-canvas') as HTMLCanvasElement;
      const gl = canvas.getContext('webgl2')!;
      const cw = api.cellWidth();
      const ch = api.cellHeight();

      const sampleCellRect = (colStart: number, rowStart: number, cols: number, rows: number) => {
        const x = Math.max(0, Math.floor(colStart * cw) + 2);
        const yTop = Math.max(0, Math.floor(rowStart * ch) + 2);
        const w = Math.max(1, Math.min(canvas.width - x, Math.floor(cols * cw) - 4));
        const h = Math.max(1, Math.min(canvas.height - yTop, Math.floor(rows * ch) - 4));
        const yBottom = Math.max(0, canvas.height - (yTop + h));
        const buf = new Uint8Array(w * h * 4);
        gl.readPixels(x, yBottom, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf);

        let sumR = 0;
        let sumG = 0;
        let sumB = 0;
        let whitePixels = 0;
        let greenBgPixels = 0;
        const count = w * h;

        for (let i = 0; i < buf.length; i += 4) {
          const r = buf[i];
          const g = buf[i + 1];
          const b = buf[i + 2];
          sumR += r;
          sumG += g;
          sumB += b;
          if (r > 160 && g > 160 && b > 160) whitePixels += 1;
          if (g > 150 && r < 40 && b < 40) greenBgPixels += 1;
        }

        return {
          avgR: sumR / count,
          avgG: sumG / count,
          avgB: sumB / count,
          whitePixels,
          greenBgPixels,
        };
      };

      const layers = api.getLayers().filter((l) => l.isFloating);
      const lower = layers.find((l) => l.zindex === 50)!;
      const upper = layers.find((l) => l.zindex === 60)!;

      return {
        glError: gl.getError(),
        lowerText: api.getGridRowText(lower.gridId, 1),
        upperText: api.getGridRowText(upper.gridId, 8),
        lowerOnlyBg: sampleCellRect(10, 6, 5, 1),
        lowerCrispText: sampleCellRect(8, 5, 11, 1),
        upperOnlyBg: sampleCellRect(34, 14, 5, 1),
        upperCrispText: sampleCellRect(31, 16, 11, 1),
        overlapBg: sampleCellRect(22, 11, 6, 2),
        overlapCrispText: sampleCellRect(18, 9, 13, 1),
      };
    });

    expect(blurStats.glError).toBe(0);
    expect(blurStats.lowerText).toContain('LOWER_CRISP');
    expect(blurStats.upperText).toContain('UPPER_CRISP');

    // Lower float outside upper float stays bright green and crisp
    expect(blurStats.lowerOnlyBg.avgG).toBeGreaterThan(150);
    expect(blurStats.lowerOnlyBg.avgB).toBeLessThan(25);
    expect(blurStats.lowerCrispText.whitePixels).toBeGreaterThan(10);
    expect(blurStats.lowerCrispText.greenBgPixels).toBeGreaterThan(20);

    // Upper float outside lower float reflects dark base scene (#080818)
    expect(blurStats.upperOnlyBg.avgG).toBeLessThan(15);
    expect(blurStats.upperOnlyBg.avgB).toBeGreaterThan(15);
    expect(blurStats.upperCrispText.whitePixels).toBeGreaterThan(10);

    // Inside overlap region, upper float composites over blurred lower float (not base-only scene)
    // while keeping upper float's text crisp
    expect(blurStats.overlapBg.avgG).toBeGreaterThanOrEqual(blurStats.upperOnlyBg.avgG + 20);
    expect(blurStats.overlapBg.avgG).toBeLessThan(blurStats.lowerOnlyBg.avgG - 100);
    expect(blurStats.overlapCrispText.whitePixels).toBeGreaterThan(10);

    // Non-blurred fallback still renders cleanly with zero GL errors
    await page.evaluate(() => {
      window.__webnvim!.setBackdropBlur(false);
    });
    await page.waitForFunction(() => window.__webnvim?.isBackdropBlurEnabled() === false);
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );

    const opaqueStats = await page.evaluate(() => {
      const api = window.__webnvim!;
      const canvas = document.getElementById('editor-canvas') as HTMLCanvasElement;
      const gl = canvas.getContext('webgl2')!;
      const cw = api.cellWidth();
      const ch = api.cellHeight();

      const sampleAvg = (colStart: number, rowStart: number, cols: number, rows: number) => {
        const x = Math.max(0, Math.floor(colStart * cw) + 2);
        const yTop = Math.max(0, Math.floor(rowStart * ch) + 2);
        const w = Math.max(1, Math.min(canvas.width - x, Math.floor(cols * cw) - 4));
        const h = Math.max(1, Math.min(canvas.height - yTop, Math.floor(rows * ch) - 4));
        const yBottom = Math.max(0, canvas.height - (yTop + h));
        const buf = new Uint8Array(w * h * 4);
        gl.readPixels(x, yBottom, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf);
        let sumG = 0;
        const count = w * h;
        for (let i = 0; i < buf.length; i += 4) {
          sumG += buf[i + 1];
        }
        return { avgG: sumG / count };
      };

      return {
        glError: gl.getError(),
        lowerOnlyBg: sampleAvg(10, 6, 5, 1),
        overlapBg: sampleAvg(22, 11, 6, 2),
      };
    });

    expect(opaqueStats.glError).toBe(0);
    expect(opaqueStats.lowerOnlyBg.avgG).toBeGreaterThan(180);
    expect(opaqueStats.overlapBg.avgG).toBeLessThan(15);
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
