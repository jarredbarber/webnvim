import { test, expect } from '@playwright/test';
import {
  enableReadPixels,
  openEditor,
  readCanvasPixel,
  runNvimCommand,
  startDaemon,
  waitForAnimationsSettled,
} from './helpers';

// `TermCursor` is reverse video with no colors, and terminal mode gives it to `attr_id`.
test('the block cursor is visible in terminal mode', async ({ page }) => {
  const daemon = await startDaemon();
  try {
    await enableReadPixels(page);
    await openEditor(page, daemon.url, { openFile: false });
    await runNvimCommand(page, ':terminal sleep 30');
    await page.keyboard.press('i');
    await page.waitForFunction(() => window.__webnvim!.animationState().cursorShape === 0);
    await waitForAnimationsSettled(page, { mode: null });

    const sample = async () => {
      const { x, y, w } = await page.evaluate(
        () => window.__webnvim!.animationState().cursorTargetRect,
      );
      const inside = await readCanvasPixel(page, x + 1, y + 1);
      const outside = await readCanvasPixel(page, x + w * 4, y + 1);
      return Math.abs(inside[0] - outside[0]) + Math.abs(inside[1] - outside[1]);
    };
    await expect.poll(sample).toBeGreaterThan(100);
  } finally {
    await daemon.stop();
  }
});
