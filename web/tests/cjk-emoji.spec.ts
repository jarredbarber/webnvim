import { test, expect, type Page } from '@playwright/test';
import {
  enableReadPixels,
  openEditor,
  runNvimCommand,
  sampleCanvasCellRects,
  startDaemon,
  waitForAnimationFrames,
  waitForAnimationsSettled,
} from './helpers';

interface CellPixelInspection {
  glError: number;
  nonBgPixels: number;
  uniqueNonBgColors: number;
  hasChromaticColor: boolean;
  totalPixels: number;
}

async function inspectCanvasCellRect(
  page: Page,
  colStart: number,
  rowStart: number,
  cols: number,
  rows = 1,
): Promise<CellPixelInspection> {
  await waitForAnimationFrames(page, 2);
  return page.evaluate(
    ({ c0, r0, nc, nr }) => {
      const canvas = document.getElementById('editor-canvas') as HTMLCanvasElement | null;
      if (!canvas) throw new Error('missing #editor-canvas');
      const gl = canvas.getContext('webgl2');
      if (!gl) throw new Error('missing webgl2 context');
      const api = window.__webnvim;
      if (!api) throw new Error('missing window.__webnvim');

      const cw = api.cellWidth();
      const ch = api.cellHeight();
      const x = Math.max(0, Math.floor(c0 * cw));
      const yTop = Math.max(0, Math.floor(r0 * ch));
      const w = Math.max(1, Math.min(canvas.width - x, Math.ceil(nc * cw)));
      const h = Math.max(1, Math.min(canvas.height - yTop, Math.ceil(nr * ch)));
      const yBottom = Math.max(0, canvas.height - (yTop + h));

      const buf = new Uint8Array(w * h * 4);
      gl.readPixels(x, yBottom, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf);

      // Sample top-left corner pixel as local background baseline (fallback to corner of canvas)
      const bgR = buf[0];
      const bgG = buf[1];
      const bgB = buf[2];

      let nonBgPixels = 0;
      let hasChromaticColor = false;
      const nonBgColors = new Set<string>();

      for (let i = 0; i < buf.length; i += 4) {
        const r = buf[i];
        const g = buf[i + 1];
        const b = buf[i + 2];
        const diff = Math.abs(r - bgR) + Math.abs(g - bgG) + Math.abs(b - bgB);
        if (diff > 24) {
          nonBgPixels += 1;
          nonBgColors.add(`${r >> 3},${g >> 3},${b >> 3}`);
          if (Math.max(Math.abs(r - g), Math.abs(g - b), Math.abs(r - b)) > 20) {
            hasChromaticColor = true;
          }
        }
      }

      return {
        glError: gl.getError(),
        nonBgPixels,
        uniqueNonBgColors: nonBgColors.size,
        hasChromaticColor,
        totalPixels: w * h,
      };
    },
    { c0: colStart, r0: rowStart, nc: cols, nr: rows },
  );
}

test('E2E: renders Chinese, Japanese, and Korean text visibly in double-width cells', async ({
  page,
}) => {
  // 2*2 + 1 + 3*2 + 1 + 3*2 + 1 = 19 display columns before "|END"
  const cjkLine = '中文A日本語B한국어C|END';
  const refLine = '                   |REF';
  const daemon = await startDaemon({
    initialContent: `${cjkLine}\n${refLine}\n`,
  });

  try {
    await enableReadPixels(page);
    await openEditor(page, daemon.url, {
      width: 1024,
      height: 700,
      expectedText: '|END',
      expectedRow: 0,
    });
    // Move cursor to row 2 so cursor highlight does not alter rows 0 or 1
    await runNvimCommand(page, ':call cursor(3, 1)');
    await waitForAnimationsSettled(page);

    const row0Text = await page.evaluate(() => window.__webnvim?.getRowText(0) ?? '');
    expect(row0Text).toContain(cjkLine);

    const cn = await inspectCanvasCellRect(page, 0, 0, 4);
    const jp = await inspectCanvasCellRect(page, 5, 0, 6);
    const kr = await inspectCanvasCellRect(page, 12, 0, 6);
    const endMarker = await inspectCanvasCellRect(page, 19, 0, 4);
    const refMarker = await inspectCanvasCellRect(page, 19, 1, 4);

    expect(cn.glError).toBe(0);
    expect(jp.glError).toBe(0);
    expect(kr.glError).toBe(0);
    expect(cn.nonBgPixels).toBeGreaterThan(20);
    expect(jp.nonBgPixels).toBeGreaterThan(30);
    expect(kr.nonBgPixels).toBeGreaterThan(30);
    expect(endMarker.nonBgPixels).toBeGreaterThan(15);
    expect(refMarker.nonBgPixels).toBeGreaterThan(15);
  } finally {
    await daemon.stop();
  }
});

test('E2E: renders color emoji including skin-tone and ZWJ sequences in color', async ({
  page,
}) => {
  // Row 2 is a firefighter, not a family: Noto Color Emoji draws families in black and white
  const daemon = await startDaemon({
    initialContent: '🚀 A\n👋🏽 B\n👩\u200d🚒 C\n🏳\ufe0f\u200d🌈 D\n',
  });

  try {
    await enableReadPixels(page);
    await openEditor(page, daemon.url, {
      width: 1024,
      height: 700,
      expectedText: '🚀',
      expectedRow: 0,
    });
    await runNvimCommand(page, ':call cursor(5, 1)');
    await waitForAnimationsSettled(page);

    for (let row = 0; row < 4; row += 1) {
      const emojiStats = await inspectCanvasCellRect(page, 0, row, 2);
      expect(emojiStats.glError).toBe(0);
      expect(emojiStats.nonBgPixels).toBeGreaterThan(15);
      expect(emojiStats.uniqueNonBgColors).toBeGreaterThanOrEqual(4);
      expect(emojiStats.hasChromaticColor).toBe(true);
    }
  } finally {
    await daemon.stop();
  }
});

test('E2E: renders combining characters visibly on base chars and tofu placeholder for unmapped codepoints', async ({
  page,
}) => {
  // Row 0: combining sequences; Row 1: plain base chars; Row 2: unassigned PUA codepoints; Row 3: empty
  const daemon = await startDaemon({
    initialContent: 'e\u0301  x\u20dd  a\u0308\u0323\ne  x  a\n\u{10FFFD}  \u{10FFFC}\n\n',
  });

  try {
    await enableReadPixels(page);
    await openEditor(page, daemon.url, {
      width: 1024,
      height: 700,
      expectedText: 'e\u0301',
      expectedRow: 0,
    });
    await runNvimCommand(page, ':call cursor(4, 1)');
    await waitForAnimationsSettled(page);

    // Combining clusters render visibly and add mark coverage compared to plain base chars
    const eAcute = await inspectCanvasCellRect(page, 0, 0, 1);
    const ePlain = await inspectCanvasCellRect(page, 0, 1, 1);
    const xCircle = await inspectCanvasCellRect(page, 3, 0, 1);
    const aMarks = await inspectCanvasCellRect(page, 6, 0, 1);
    const aPlain = await inspectCanvasCellRect(page, 6, 1, 1);

    expect(eAcute.nonBgPixels).toBeGreaterThan(10);
    expect(eAcute.nonBgPixels).toBeGreaterThan(ePlain.nonBgPixels);
    expect(xCircle.nonBgPixels).toBeGreaterThan(15);
    expect(aMarks.nonBgPixels).toBeGreaterThan(aPlain.nonBgPixels);

    // Unassigned PUA codepoints render visible tofu/placeholder (never blank)
    const tofu1 = await inspectCanvasCellRect(page, 0, 2, 1);
    const tofu2 = await inspectCanvasCellRect(page, 3, 2, 1);
    expect(tofu1.glError).toBe(0);
    expect(tofu2.glError).toBe(0);
    expect(tofu1.nonBgPixels).toBeGreaterThan(8);
    expect(tofu2.nonBgPixels).toBeGreaterThan(8);
  } finally {
    await daemon.stop();
  }
});

test('E2E: preserves JetBrainsMono ligatures and Nerd Font icons alongside CJK and emoji', async ({
  page,
}) => {
  const daemon = await startDaemon({
    initialContent: '-> !== ==> \u{f121} 中文 🚀\n',
  });

  try {
    await enableReadPixels(page);
    await openEditor(page, daemon.url, {
      width: 1024,
      height: 700,
      expectedText: '-> !== ==>',
      expectedRow: 0,
    });
    await runNvimCommand(page, ':call cursor(2, 1)');
    await waitForAnimationsSettled(page);

    const lig1 = await inspectCanvasCellRect(page, 0, 0, 2);
    const lig2 = await inspectCanvasCellRect(page, 3, 0, 3);
    const nerd = await inspectCanvasCellRect(page, 11, 0, 1);
    const cjk = await inspectCanvasCellRect(page, 13, 0, 4);
    const emoji = await inspectCanvasCellRect(page, 18, 0, 2);

    for (const s of [lig1, lig2, nerd, cjk, emoji]) {
      expect(s.glError).toBe(0);
      expect(s.nonBgPixels).toBeGreaterThan(10);
    }
    expect(emoji.hasChromaticColor).toBe(true);
  } finally {
    await daemon.stop();
  }
});

test.describe('multi-page glyph atlas capacity', () => {
  test.use({ deviceScaleFactor: 2 });

  test('E2E: multi-page glyph atlas handles >1 page of distinct glyphs and survives context restore', async ({
    page,
  }) => {
    // Build 500 distinct CJK characters across 25 lines (20 per line)
    const lines: string[] = [];
    for (let r = 0; r < 25; r += 1) {
      let row = '';
      for (let c = 0; c < 20; c += 1) {
        row += String.fromCodePoint(0x4e00 + r * 20 + c);
      }
      lines.push(row);
    }
    const daemon = await startDaemon({
      initialContent: `${lines.join('\n')}\n`,
    });

    try {
      await enableReadPixels(page);
      await openEditor(page, daemon.url, {
        width: 1200,
        height: 800,
        expectedText: lines[0].slice(0, 6),
        expectedRow: 0,
      });

      // Enable wrap and set font size to 72px at DPR=2 (144px glyphs) so 500 glyphs exceed 1 page
      await runNvimCommand(page, ':set wrap');
      await runNvimCommand(page, ':lua vim.rpcnotify(0, "webnvim_settings", { font_size = 72 })');
      await waitForAnimationsSettled(page);

      // Scroll through the buffer so all 500 distinct CJK glyphs render into the atlas
      for (let lineNum = 1; lineNum <= 25; lineNum += 2) {
        await runNvimCommand(page, `:call cursor(${lineNum}, 1)`);
        await waitForAnimationsSettled(page);
      }

      const pageCount = await page.evaluate(() => window.__webnvim?.atlasPageCount?.() ?? 0);
      expect(pageCount).toBeGreaterThanOrEqual(2);

      // Return to top and inspect glyphs on row 0
      await runNvimCommand(page, ':call cursor(1, 1)');
      await waitForAnimationsSettled(page);

      const rectsBefore = await sampleCanvasCellRects(page, {
        topFirst: { colStart: 0, rowStart: 0, cols: 4, rows: 1 },
        topNext: { colStart: 4, rowStart: 0, cols: 4, rows: 1 },
      });
      expect(rectsBefore.glError).toBe(0);
      const topCell = await inspectCanvasCellRect(page, 2, 0, 2);
      expect(topCell.nonBgPixels).toBeGreaterThan(20);

      // Trigger WebGL context loss + restore and verify multi-page atlas re-uploads cleanly
      await page.evaluate(() => {
        const canvas = document.getElementById('editor-canvas') as HTMLCanvasElement | null;
        const gl = canvas?.getContext('webgl2');
        const ext = gl?.getExtension('WEBGL_lose_context');
        if (!ext) throw new Error('WEBGL_lose_context unavailable');
        ext.loseContext();
        setTimeout(() => ext.restoreContext(), 50);
      });
      await page.waitForFunction(() => {
        const canvas = document.getElementById('editor-canvas') as HTMLCanvasElement | null;
        const gl = canvas?.getContext('webgl2');
        return Boolean(gl && !gl.isContextLost());
      });
      await waitForAnimationsSettled(page);

      const topCellAfter = await inspectCanvasCellRect(page, 2, 0, 2);
      expect(topCellAfter.glError).toBe(0);
      expect(topCellAfter.nonBgPixels).toBeGreaterThan(20);
    } finally {
      await daemon.stop();
    }
  });
});
