import { test, expect, type Page } from '@playwright/test';
import {
  computeAnimationStepDt,
  computeInitialAnimationStepDt,
  STALLED_FRAME_SETTLE_DT_SECS,
} from '../src/ui/App';
import { DEVICE_SETTINGS_STORAGE_KEY } from '../src/ui/settingsStore';
import { openEditor, runNvimLua, startDaemon } from './helpers';

async function enableCursorAnimation(page: Page): Promise<void> {
  await page.addInitScript((storageKey: string) => {
    window.localStorage.setItem(storageKey, JSON.stringify({ cursorAnimation: true }));
  }, DEVICE_SETTINGS_STORAGE_KEY);
}

test('per-window smooth scrolling via keyboard and mouse wheel leaves neighboring splits stationary and stops rAF at rest', async ({
  page,
}) => {
  const lines = Array.from(
    { length: 120 },
    (_, i) => `line_${String(i + 1).padStart(3, '0')} smooth_scroll_sample_content_0123456789`,
  );
  const daemon = await startDaemon({ initialContent: `${lines.join('\n')}\n` });
  try {
    await openEditor(page, daemon.url, {
      width: 1024,
      height: 700,
      expectedText: 'line_001',
    });

    // Open vertical split (:vsplit)
    await page.keyboard.type(':vsplit', { delay: 10 });
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => {
      const layers = window.__webnvim?.getLayers() ?? [];
      return layers.filter((l) => l.kind === 1).length >= 2;
    });

    const splitInfo = await page.evaluate(() => {
      const w = window.__webnvim!;
      const splits = w
        .getLayers()
        .filter((l) => l.kind === 1)
        .sort((a, b) => a.col - b.col);
      return {
        left: splits[0],
        right: splits[1],
        cw: w.cellWidth(),
        ch: w.cellHeight(),
        dpr: window.devicePixelRatio || 1,
      };
    });

    // Wait for initial layout/cursor to settle completely
    await page.waitForFunction(() => window.__webnvim?.animationState().hasActiveAnimations === false);

    // 1. Mouse wheel over RIGHT split -> right split animates smoothly with sub-cell offset,
    //    while LEFT split remains at 0 offset with unchanged clip rect.
    const wheelX = (splitInfo.right.clipX + 4 * splitInfo.cw) / splitInfo.dpr;
    const wheelY = (splitInfo.right.clipY + 4 * splitInfo.ch) / splitInfo.dpr;
    const observedRightWheelPromise = page.waitForFunction(
      ({ leftGrid, rightGrid, ch }) => {
        const anim = window.__webnvim?.animationState();
        if (!anim) return false;
        const rightOff = anim.scrollOffsets[rightGrid] ?? 0;
        const leftOff = anim.scrollOffsets[leftGrid] ?? 0;
        const subCell = Math.abs(rightOff) > 0.1 && Math.abs(rightOff % ch) > 0.05;
        if (!subCell) return false;
        return { rightOff, leftOff, active: anim.hasActiveAnimations };
      },
      { leftGrid: splitInfo.left.gridId, rightGrid: splitInfo.right.gridId, ch: splitInfo.ch },
      { polling: 'raf' },
    );
    await page.mouse.move(wheelX, wheelY);
    await page.mouse.wheel(0, 180);
    const observedRightWheel = await observedRightWheelPromise;
    const wheelSnap = await observedRightWheel.jsonValue();
    expect(wheelSnap).toBeTruthy();
    if (wheelSnap && typeof wheelSnap === 'object') {
      expect(Math.abs(wheelSnap.rightOff)).toBeGreaterThan(0.1);
      expect(wheelSnap.leftOff).toBe(0);
    }

    // Confirm clip rects of both splits remain completely fixed during/after scroll
    const afterWheelLayers = await page.evaluate(() =>
      window.__webnvim!.getLayers().filter((l) => l.kind === 1),
    );
    const leftAfter = afterWheelLayers.find((l) => l.gridId === splitInfo.left.gridId)!;
    const rightAfter = afterWheelLayers.find((l) => l.gridId === splitInfo.right.gridId)!;
    expect(leftAfter.clipX).toBeCloseTo(splitInfo.left.clipX, 3);
    expect(leftAfter.clipY).toBeCloseTo(splitInfo.left.clipY, 3);
    expect(rightAfter.clipX).toBeCloseTo(splitInfo.right.clipX, 3);
    expect(rightAfter.clipY).toBeCloseTo(splitInfo.right.clipY, 3);

    // Wait for scroll spring to settle to exact 0.0 and confirm rAF loop stops ticking
    await page.waitForFunction(() => window.__webnvim?.animationState().hasActiveAnimations === false);
    const settledState = await page.evaluate(() => window.__webnvim!.animationState());
    expect(settledState.scrollOffsets[splitInfo.right.gridId] ?? 0).toBe(0);

    const renderCount1 = settledState.renderCount;
    await page.waitForTimeout(120);
    const renderCount2 = await page.evaluate(() => window.__webnvim!.animationState().renderCount);
    expect(renderCount2).toBe(renderCount1);

    // 2. Focus left split and scroll via keyboard (<C-d>): left split animates while right stays 0
    const leftClickX = (splitInfo.left.clipX + 3 * splitInfo.cw) / splitInfo.dpr;
    const leftClickY = (splitInfo.left.clipY + 2 * splitInfo.ch) / splitInfo.dpr;
    await page.mouse.click(leftClickX, leftClickY);
    await page.waitForFunction(
      (gid) =>
        window.__webnvim?.cursorGrid() === gid &&
        window.__webnvim?.animationState().hasActiveAnimations === false,
      splitInfo.left.gridId,
    );

    const observedLeftKbdPromise = page.waitForFunction(
      ({ leftGrid, rightGrid }) => {
        const anim = window.__webnvim?.animationState();
        if (!anim) return false;
        const leftOff = anim.scrollOffsets[leftGrid] ?? 0;
        const rightOff = anim.scrollOffsets[rightGrid] ?? 0;
        if (Math.abs(leftOff) <= 0.1) return false;
        return { leftOff, rightOff };
      },
      { leftGrid: splitInfo.left.gridId, rightGrid: splitInfo.right.gridId },
      { polling: 'raf' },
    );
    await page.keyboard.press('Control+d');
    const observedLeftKbd = await observedLeftKbdPromise;
    const kbdSnap = await observedLeftKbd.jsonValue();
    expect(kbdSnap).toBeTruthy();
    if (kbdSnap && typeof kbdSnap === 'object') {
      expect(Math.abs(kbdSnap.leftOff)).toBeGreaterThan(0.1);
      expect(kbdSnap.rightOff).toBe(0);
    }

    await page.waitForFunction(() => window.__webnvim?.animationState().hasActiveAnimations === false);
    const leftSettled = await page.evaluate(
      (gid) => window.__webnvim!.animationState().scrollOffsets[gid] ?? 0,
      splitInfo.left.gridId,
    );
    expect(leftSettled).toBe(0);
  } finally {
    await daemon.stop();
  }
});

test('cursor animation defaults off and snaps cross-line vertical jumps even when enabled', async ({
  page,
}) => {
  const lines = Array.from(
    { length: 40 },
    (_, i) => `row_${String(i + 1).padStart(2, '0')} abcdefghijklmnopqrstuvwxyz_0123456789`,
  );
  const daemon = await startDaemon({ initialContent: `${lines.join('\n')}\n` });
  try {
    // 1. Default cursorAnimation == false -> same-line horizontal moves snap immediately
    await openEditor(page, daemon.url, {
      width: 960,
      height: 640,
      expectedText: 'row_01',
    });
    const defaults = await page.evaluate(() => window.__webnvim!.animationState());
    expect(defaults.cursorAnimationEnabled).toBe(false);
    expect(defaults.smoothScrollEnabled).toBe(true);

    await page.keyboard.type('gg020l', { delay: 5 });
    await page.waitForFunction(
      () => window.__webnvim?.cursorRow() === 0 && window.__webnvim?.cursorCol() === 20,
    );
    const defaultMoved = await page.evaluate(() => window.__webnvim!.animationState());
    expect(defaultMoved.cursorAnimating).toBe(false);
    expect(defaultMoved.cursorRect).toEqual(defaultMoved.cursorTargetRect);

    // 2. Enable cursorAnimation in the in-session Settings modal -> same-line horizontal moves animate,
    //    while cross-line vertical jumps snap immediately without trailing vertically.
    await page.click('#nav-settings-link');
    await page.waitForSelector('#editor-settings-modal:not([hidden]) #settings-form');
    await page.waitForFunction(
      () => !(document.getElementById('save-settings-btn') as HTMLButtonElement | null)?.disabled,
    );
    await page.check('#setting-cursor-animation');
    await page.click('#save-settings-btn');
    await page.waitForSelector('#settings-status:not([hidden])');

    await page.click('#editor-settings-modal-close');
    await page.waitForSelector('#editor-settings-modal', { state: 'hidden' });
    await expect(page).toHaveURL(`${daemon.url}/s/default`);
    await expect(page.locator('#editor-input')).toBeFocused();

    await page.keyboard.type('gg0', { delay: 5 });
    await page.waitForFunction(
      () =>
        window.__webnvim?.cursorRow() === 0 &&
        window.__webnvim?.cursorCol() === 0 &&
        window.__webnvim?.animationState().hasActiveAnimations === false,
    );

    // Same-line horizontal jump (0 -> 25) animates smoothly
    const horizMidPromise = page.waitForFunction(
      () => {
        const a = window.__webnvim?.animationState();
        if (!a || !a.cursorAnimating) return false;
        return Math.abs(a.cursorRect.x - a.cursorTargetRect.x) >= 2 ? a : false;
      },
      undefined,
      { polling: 'raf' },
    );
    await page.keyboard.type('25l', { delay: 5 });
    const horizMid = await (await horizMidPromise).jsonValue();
    expect(horizMid).toBeTruthy();
    await page.waitForFunction(() => window.__webnvim?.animationState().hasActiveAnimations === false);

    // Cross-line vertical jump (row 0 -> row 10) snaps immediately
    await page.keyboard.type('10j', { delay: 5 });
    await page.waitForFunction(() => window.__webnvim?.cursorRow() === 10);
    const afterVerticalJump = await page.evaluate(() => window.__webnvim!.animationState());
    expect(afterVerticalJump.cursorAnimating).toBe(false);
    expect(afterVerticalJump.cursorRect).toEqual(afterVerticalJump.cursorTargetRect);
  } finally {
    await daemon.stop();
  }
});

test('cursor spring trail animates smoothly across Normal, Insert, Command modes and right-to-left splits without occlusion', async ({
  page,
}) => {
  const lines = Array.from({ length: 40 }, (_, i) =>
    i === 5
      ? ' '.repeat(60)
      : `row_${String(i + 1).padStart(2, '0')} abcdefghijklmnopqrstuvwxyz_0123456789`,
  );
  const daemon = await startDaemon({ initialContent: `${lines.join('\n')}\n` });
  try {
    await enableCursorAnimation(page);
    await openEditor(page, daemon.url, {
      width: 960,
      height: 640,
      expectedText: 'row_01',
    });
    // Configure Command mode (`c`) to use horizontal cursor shape so Block -> Vertical -> Horizontal
    // is exercised across Normal, Insert, and Command modes.
    await page.keyboard.type(':set guicursor=n-v-sm:block,i-ci-ve:ver25,r-cr-o-c:hor20', { delay: 5 });
    await page.keyboard.press('Enter');
    await page.keyboard.type('gg0', { delay: 5 });
    await page.waitForFunction(
      () =>
        window.__webnvim?.mode() === 'normal' &&
        window.__webnvim?.cursorRow() === 0 &&
        window.__webnvim?.cursorCol() === 0 &&
        window.__webnvim?.animationState().hasActiveAnimations === false,
    );

    // 1. Normal mode (Block shape = 0): same-line jump 25 columns right animates horizontally
    const normalMidPromise = page.waitForFunction(
      () => {
        const a = window.__webnvim?.animationState();
        if (!a || !a.cursorAnimating) return false;
        const dx = Math.abs(a.cursorRect.x - a.cursorTargetRect.x);
        if (dx < 2) return false;
        return a;
      },
      undefined,
      { polling: 'raf' },
    );
    await page.keyboard.type('25l', { delay: 5 });
    const normalMid = await normalMidPromise;
    const normalSnap = await normalMid.jsonValue();
    expect(normalSnap).toBeTruthy();
    if (normalSnap && typeof normalSnap === 'object') {
      expect(normalSnap.cursorShape).toBe(0);
      expect(normalSnap.cursorAnimating).toBe(true);
    }

    await page.waitForFunction(() => window.__webnvim?.animationState().hasActiveAnimations === false);
    const normalSettled = await page.evaluate(() => window.__webnvim!.animationState());
    expect(normalSettled.cursorRect.x).toBeCloseTo(normalSettled.cursorTargetRect.x, 3);
    expect(normalSettled.cursorRect.y).toBeCloseTo(normalSettled.cursorTargetRect.y, 3);
    expect(normalSettled.cursorRect.w).toBeCloseTo(normalSettled.cursorTargetRect.w, 3);
    expect(normalSettled.cursorRect.h).toBeCloseTo(normalSettled.cursorTargetRect.h, 3);

    // 2. Enter Insert mode (Vertical shape = 1): cursor width animates down toward bar width
    const insertMidPromise = page.waitForFunction(
      () => {
        const a = window.__webnvim?.animationState();
        if (!a || a.cursorShape !== 1) return false;
        if (a.cursorAnimating && a.cursorRect.w > a.cursorTargetRect.w + 0.5) {
          return a;
        }
        return false;
      },
      undefined,
      { polling: 'raf' },
    );
    await page.keyboard.press('i');
    const insertMid = await insertMidPromise;
    const insertSnap = await insertMid.jsonValue();
    expect(insertSnap).toBeTruthy();
    await page.waitForFunction(() => window.__webnvim?.animationState().hasActiveAnimations === false);
    const insertSettled = await page.evaluate(() => window.__webnvim!.animationState());
    expect(insertSettled.cursorShape).toBe(1);
    expect(insertSettled.cursorRect.w).toBeCloseTo(insertSettled.cursorTargetRect.w, 3);

    // Exit Insert mode back to Normal
    await page.keyboard.press('Escape');
    await page.waitForFunction(
      () =>
        window.__webnvim?.mode() === 'normal' &&
        window.__webnvim?.animationState().hasActiveAnimations === false,
    );

    // 3. Enter Command mode (`:` -> Horizontal shape = 2 at bottom cmdline): snaps vertically to cmdline
    await page.keyboard.type(':', { delay: 10 });
    await page.waitForFunction(
      () =>
        (window.__webnvim?.mode() ?? '').startsWith('cmdline') &&
        window.__webnvim?.animationState().cursorShape === 2,
    );
    const cmdSnapped = await page.evaluate(() => window.__webnvim!.animationState());
    expect(cmdSnapped.cursorShape).toBe(2);
    expect(cmdSnapped.cursorAnimating).toBe(false);
    expect(cmdSnapped.cursorRect.y).toBeCloseTo(cmdSnapped.cursorTargetRect.y, 3);
    expect(cmdSnapped.cursorRect.h).toBeCloseTo(cmdSnapped.cursorTargetRect.h, 3);

    // Exit Command mode back to Normal
    await page.keyboard.press('Escape');
    await page.waitForFunction(
      () =>
        window.__webnvim?.mode() === 'normal' &&
        window.__webnvim?.animationState().hasActiveAnimations === false,
    );

    // 4. Right-to-left split cursor trail: open :vsplit, position cursor in right split,
    //    then jump left (<C-w>h) and verify the trailing cursor pixels over the right split
    //    are rendered on top (not occluded by the later-drawn right split backdrop).
    await page.keyboard.type(':vsplit', { delay: 10 });
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => {
      const layers = window.__webnvim?.getLayers() ?? [];
      return layers.filter((l) => l.kind === 1).length >= 2;
    });

    const splits = await page.evaluate(() => {
      const w = window.__webnvim!;
      const ordered = w
        .getLayers()
        .filter((l) => l.kind === 1)
        .sort((a, b) => a.col - b.col);
      return {
        left: ordered[0],
        right: ordered[1],
        cw: w.cellWidth(),
        ch: w.cellHeight(),
        dpr: window.devicePixelRatio || 1,
      };
    });

    // Click inside left split at row 5, col 42 (on blank space line so background has no glyphs),
    // then move focus to right split (<C-w>l) and position cursor at row 5, col 42 as well.
    await page.mouse.click(
      (splits.left.clipX + 42.5 * splits.cw) / splits.dpr,
      (splits.left.clipY + 5.5 * splits.ch) / splits.dpr,
    );
    await page.waitForFunction(
      (gid) =>
        window.__webnvim?.cursorGrid() === gid &&
        window.__webnvim?.cursorRow() === 5 &&
        window.__webnvim?.cursorCol() === 42 &&
        window.__webnvim?.animationState().hasActiveAnimations === false,
      splits.left.gridId,
    );
    await page.keyboard.press('Control+w');
    await page.keyboard.press('l');
    await page.waitForFunction(
      (gid) => window.__webnvim?.cursorGrid() === gid,
      splits.right.gridId,
    );
    await page.mouse.click(
      (splits.right.clipX + 42.5 * splits.cw) / splits.dpr,
      (splits.right.clipY + 5.5 * splits.ch) / splits.dpr,
    );
    await page.waitForFunction(
      (gid) =>
        window.__webnvim?.cursorGrid() === gid &&
        window.__webnvim?.cursorRow() === 5 &&
        window.__webnvim?.cursorCol() === 42 &&
        window.__webnvim?.animationState().hasActiveAnimations === false,
      splits.right.gridId,
    );

    // Sample background pixel near left edge of right split on row 5 before jumping left
    const bgPixel = await page.evaluate(
      ({ rx, ry }) => {
        const canvas = document.getElementById('editor-canvas') as HTMLCanvasElement;
        const gl = canvas.getContext('webgl2')!;
        const buf = new Uint8Array(4);
        const px = Math.floor(rx);
        const py = Math.max(0, canvas.height - Math.floor(ry) - 1);
        gl.readPixels(px, py, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, buf);
        return [buf[0], buf[1], buf[2]];
      },
      {
        rx: splits.right.clipX + 4,
        ry: splits.right.clipY + 5.5 * splits.ch,
      },
    );

    // Ensure no trailing rAF tick is still pending before installing the deterministic clock hook.
    await page.waitForTimeout(50);

    // Jump from right split -> left split (<C-w>h) and verify trail over right split is visible (not occluded).
    // Step rAF timestamps deterministically in 16ms increments during the jump so SwiftShader frame
    // jitter cannot skip the ~65ms crossing window, and readPixels synchronously after render draws.
    await page.evaluate(
      ({ leftGrid, rightClipX, bg }) => {
        const origRaf = window.requestAnimationFrame.bind(window);
        const state = {
          simNowMs: null as number | null,
          lastPassedMs: null as number | null,
          lastRenderCount: window.__webnvim?.animationState().renderCount ?? 0,
          captured: null as { x: number; trailEnd: number; pixel: [number, number, number] } | null,
          settledAfterJump: false,
        };
        (window as unknown as { __rtlTrailTest: typeof state }).__rtlTrailTest = state;

        window.requestAnimationFrame = (cb: FrameRequestCallback): number => {
          return origRaf((ts: number) => {
            const w = window.__webnvim;
            const before = w?.animationState();
            const inJump =
              w !== undefined &&
              before !== undefined &&
              w.cursorGrid() === leftGrid &&
              before.cursorAnimating;

            let passedTs: number;
            if (inJump) {
              if (state.simNowMs === null) {
                state.simNowMs =
                  state.lastPassedMs !== null ? state.lastPassedMs + 16 : ts;
              }
              passedTs = state.simNowMs;
            } else {
              passedTs =
                state.lastPassedMs !== null ? Math.max(ts, state.lastPassedMs + 1) : ts;
            }
            state.lastPassedMs = passedTs;

            cb(passedTs);

            const after = w?.animationState();
            if (inJump && after) {
              if (after.renderCount > state.lastRenderCount) {
                state.lastRenderCount = after.renderCount;
                state.simNowMs = passedTs + 16;

                if (state.captured === null) {
                  const trailEnd = after.cursorRect.x + after.cursorRect.w;
                  if (after.cursorRect.x < rightClipX && trailEnd > rightClipX + 6) {
                    const canvas = document.getElementById('editor-canvas') as HTMLCanvasElement;
                    const gl = canvas.getContext('webgl2')!;
                    const sampleX = Math.floor(rightClipX + 4);
                    const sampleY = Math.max(
                      0,
                      canvas.height - Math.floor(after.cursorRect.y + after.cursorRect.h * 0.5) - 1,
                    );
                    const buf = new Uint8Array(4);
                    gl.readPixels(sampleX, sampleY, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, buf);
                    if (buf[0] !== bg[0] || buf[1] !== bg[1] || buf[2] !== bg[2]) {
                      state.captured = {
                        x: after.cursorRect.x,
                        trailEnd,
                        pixel: [buf[0], buf[1], buf[2]],
                      };
                    }
                  }
                }
              }
              if (!after.hasActiveAnimations) {
                state.settledAfterJump = true;
                window.requestAnimationFrame = origRaf;
              }
            } else if (after) {
              if (after.renderCount > state.lastRenderCount) {
                state.lastRenderCount = after.renderCount;
              }
              if (
                w !== undefined &&
                w.cursorGrid() === leftGrid &&
                !after.hasActiveAnimations &&
                state.captured !== null
              ) {
                state.settledAfterJump = true;
                window.requestAnimationFrame = origRaf;
              }
            }
          });
        };
      },
      { leftGrid: splits.left.gridId, rightClipX: splits.right.clipX, bg: bgPixel },
    );

    await page.keyboard.press('Control+w');
    await page.keyboard.press('h');

    await page.waitForFunction(
      () => {
        const s = (
          window as unknown as {
            __rtlTrailTest?: { settledAfterJump: boolean };
          }
        ).__rtlTrailTest;
        return s?.settledAfterJump === true;
      },
      undefined,
      { polling: 50 },
    );

    const rtlSnap = await page.evaluate(() => {
      return (
        window as unknown as {
          __rtlTrailTest: {
            captured: { x: number; trailEnd: number; pixel: [number, number, number] } | null;
          };
        }
      ).__rtlTrailTest.captured;
    });
    expect(rtlSnap).toBeTruthy();

    await page.waitForFunction(() => window.__webnvim?.animationState().hasActiveAnimations === false);
  } finally {
    await daemon.stop();
  }
});

test('disabling animations in /settings or enabling prefers-reduced-motion switches immediately to instant snapping', async ({
  page,
}) => {
  const lines = Array.from(
    { length: 80 },
    (_, i) => `line_${String(i + 1).padStart(2, '0')} reduced_motion_check_text`,
  );
  const daemon = await startDaemon({ initialContent: `${lines.join('\n')}\n` });
  try {
    await enableCursorAnimation(page);
    await openEditor(page, daemon.url, {
      width: 960,
      height: 640,
      expectedText: 'line_01',
    });
    await page.waitForFunction(() => window.__webnvim?.animationState().hasActiveAnimations === false);

    // 1. OS prefers-reduced-motion: reduce -> immediate snap with zero active animation frames
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.waitForFunction(() => {
      const a = window.__webnvim?.animationState();
      return a !== undefined && !a.smoothScrollEnabled && !a.cursorAnimationEnabled;
    });

    await page.keyboard.press('Control+d');
    await page.keyboard.type('015l', { delay: 5 });
    await page.waitForFunction(() => window.__webnvim?.cursorCol() === 15);
    const reducedState = await page.evaluate(() => window.__webnvim!.animationState());
    expect(reducedState.hasActiveAnimations).toBe(false);
    expect(reducedState.cursorAnimating).toBe(false);
    expect(reducedState.cursorRect).toEqual(reducedState.cursorTargetRect);
    for (const val of Object.values(reducedState.scrollOffsets)) {
      expect(val).toBe(0);
    }

    // Restore OS reducedMotion preference
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.waitForFunction(() => {
      const a = window.__webnvim?.animationState();
      return a !== undefined && a.smoothScrollEnabled && a.cursorAnimationEnabled;
    });

    // 2. Open in-session Settings modal, disable both smoothScroll and cursorAnimation, Save, and close modal
    await page.click('#nav-settings-link');
    await page.waitForSelector('#editor-settings-modal:not([hidden]) #settings-form');
    await page.waitForFunction(
      () => !(document.getElementById('save-settings-btn') as HTMLButtonElement | null)?.disabled,
    );
    await page.uncheck('#setting-smooth-scroll');
    await page.uncheck('#setting-cursor-animation');
    await page.click('#save-settings-btn');
    await page.waitForSelector('#settings-status:not([hidden])');

    await page.click('#editor-settings-modal-close');
    await page.waitForSelector('#editor-settings-modal', { state: 'hidden' });
    await expect(page).toHaveURL(`${daemon.url}/s/default`);
    await expect(page.locator('#editor-input')).toBeFocused();

    const disabledPrefs = await page.evaluate(() => window.__webnvim!.animationState());
    expect(disabledPrefs.smoothScrollEnabled).toBe(false);
    expect(disabledPrefs.cursorAnimationEnabled).toBe(false);

    await page.keyboard.type('gg020l', { delay: 5 });
    await page.waitForFunction(
      () => window.__webnvim?.cursorRow() === 0 && window.__webnvim?.cursorCol() === 20,
    );
    const snappedState = await page.evaluate(() => window.__webnvim!.animationState());
    expect(snappedState.hasActiveAnimations).toBe(false);
    expect(snappedState.cursorAnimating).toBe(false);
    expect(snappedState.cursorRect).toEqual(snappedState.cursorTargetRect);
    for (const val of Object.values(snappedState.scrollOffsets)) {
      expect(val).toBe(0);
    }
  } finally {
    await daemon.stop();
  }
});

test('stalled rAF frame gap (> 2.0s) settles active scroll and cursor springs cleanly in one step', async ({
  page,
}) => {
  const lines = Array.from(
    { length: 120 },
    (_, i) => `line_${String(i + 1).padStart(3, '0')} stalled_frame_settle_regression_text_0123456789`,
  );
  const daemon = await startDaemon({ initialContent: `${lines.join('\n')}\n` });
  try {
    await enableCursorAnimation(page);
    await openEditor(page, daemon.url, {
      width: 960,
      height: 640,
      expectedText: 'line_001',
    });
    await page.waitForFunction(() => window.__webnvim?.animationState().hasActiveAnimations === false);
    // Ensure no trailing rAF tick is still pending before installing the timestamp-jump hook.
    await page.waitForTimeout(50);

    await page.evaluate(() => {
      const origRaf = window.requestAnimationFrame.bind(window);
      const state = {
        sawActiveFrame: false,
        jumped: false,
        offsetMs: 0,
        afterStall: null as ReturnType<NonNullable<typeof window.__webnvim>['animationState']> | null,
      };
      (window as unknown as { __stalledRafTest: typeof state }).__stalledRafTest = state;

      window.requestAnimationFrame = (cb: FrameRequestCallback): number => {
        return origRaf((ts: number) => {
          const before = window.__webnvim?.animationState();
          if (before?.hasActiveAnimations && !state.sawActiveFrame) {
            state.sawActiveFrame = true;
            cb(ts + state.offsetMs);
            return;
          }
          if (before?.hasActiveAnimations && state.sawActiveFrame && !state.jumped) {
            state.jumped = true;
            state.offsetMs += 2500;
            cb(ts + state.offsetMs);
            state.afterStall = window.__webnvim?.animationState() ?? null;
            return;
          }
          cb(ts + state.offsetMs);
        });
      };
    });

    // Trigger both smooth scroll and cursor motion (<C-d> scrolls half a page and moves cursor).
    await page.keyboard.press('Control+d');

    await page.waitForFunction(() => {
      const s = (window as unknown as {
        __stalledRafTest?: {
          jumped: boolean;
          afterStall: ReturnType<NonNullable<typeof window.__webnvim>['animationState']> | null;
        };
      }).__stalledRafTest;
      return s?.jumped === true && s.afterStall !== null;
    });

    const afterStall = await page.evaluate(() => {
      return (window as unknown as {
        __stalledRafTest: {
          afterStall: ReturnType<NonNullable<typeof window.__webnvim>['animationState']>;
        };
      }).__stalledRafTest.afterStall;
    });

    expect(afterStall.hasActiveAnimations).toBe(false);
    expect(afterStall.cursorAnimating).toBe(false);
    expect(afterStall.cursorRect).toEqual(afterStall.cursorTargetRect);
    for (const val of Object.values(afterStall.scrollOffsets)) {
      expect(val).toBe(0);
    }
  } finally {
    await daemon.stop();
  }
});

test('computeAnimationStepDt clamps normal intervals to [0.0001, 0.10] and settles stalled gaps > 2.0s with 1.0s', () => {
  expect(computeAnimationStepDt(1000, 1000)).toBe(0.0001);
  expect(computeAnimationStepDt(900, 1000)).toBe(0.0001);
  expect(computeAnimationStepDt(1016, 1000)).toBeCloseTo(0.016, 6);
  expect(computeAnimationStepDt(1100, 1000)).toBeCloseTo(0.10, 6);
  expect(computeAnimationStepDt(1500, 1000)).toBeCloseTo(0.10, 6);
  expect(computeAnimationStepDt(3000, 1000)).toBeCloseTo(0.10, 6);
  expect(computeAnimationStepDt(3001, 1000)).toBe(STALLED_FRAME_SETTLE_DT_SECS);
  expect(computeAnimationStepDt(11000, 1000)).toBe(STALLED_FRAME_SETTLE_DT_SECS);
  expect(computeAnimationStepDt(Number.NaN, 1000)).toBe(0.0001);
  expect(computeAnimationStepDt(Number.POSITIVE_INFINITY, 1000)).toBe(0.0001);
});

test('computeInitialAnimationStepDt clamps Frame 1 elapsed interval to [0.0001, 0.05]', () => {
  expect(computeInitialAnimationStepDt(1000, 1000)).toBe(0.0001);
  expect(computeInitialAnimationStepDt(990, 1000)).toBe(0.0001);
  expect(computeInitialAnimationStepDt(1012, 1000)).toBeCloseTo(0.012, 6);
  expect(computeInitialAnimationStepDt(1050, 1000)).toBeCloseTo(0.05, 6);
  expect(computeInitialAnimationStepDt(1250, 1000)).toBeCloseTo(0.05, 6);
  expect(computeInitialAnimationStepDt(Number.NaN, 1000)).toBe(0.0001);
});

test('burst redraw frames within one rAF interval coalesce into a single rAF render tick', async ({
  page,
}) => {
  const daemon = await startDaemon({ initialContent: 'line0\nline1\nline2\n' });
  try {
    await page.addInitScript(() => {
      const origRaf = window.requestAnimationFrame.bind(window);
      const origCancelRaf = window.cancelAnimationFrame.bind(window);
      const state = {
        hold: false,
        held: [] as FrameRequestCallback[],
        inFlightIds: new Set<number>(),
        nextHeldId: 1_000_000,
      };
      (window as unknown as { __rafHoldTest: typeof state }).__rafHoldTest = state;
      window.requestAnimationFrame = (cb: FrameRequestCallback): number => {
        if (state.hold) {
          state.held.push(cb);
          return state.nextHeldId++;
        }
        const id = origRaf((ts) => {
          state.inFlightIds.delete(id);
          cb(ts);
        });
        state.inFlightIds.add(id);
        return id;
      };
      window.cancelAnimationFrame = (id: number): void => {
        state.inFlightIds.delete(id);
        origCancelRaf(id);
      };
    });

    await openEditor(page, daemon.url, {
      width: 960,
      height: 640,
      expectedText: 'line0',
    });
    await page.waitForFunction(() => window.__webnvim?.animationState().hasActiveAnimations === false);

    // Enable hold, drain any in-flight native rAF tick + held callbacks, then capture renderBefore.
    await page.evaluate(() => {
      (window as unknown as { __rafHoldTest: { hold: boolean } }).__rafHoldTest.hold = true;
    });
    await page.waitForFunction(
      () => (window as unknown as { __rafHoldTest: { inFlightIds: Set<number> } }).__rafHoldTest.inFlightIds.size === 0,
      undefined,
      { polling: 20 },
    );
    const renderBefore = await page.evaluate(() => {
      const t = (window as unknown as { __rafHoldTest: { held: FrameRequestCallback[] } }).__rafHoldTest;
      for (const cb of t.held.splice(0)) {
        cb(performance.now());
      }
      return window.__webnvim!.animationState().renderCount;
    });

    // Emit 3 distinct redraw flushes before releasing rAF
    await runNvimLua(
      page,
      [
        "vim.api.nvim_buf_set_lines(0, 0, 1, false, {'coalesce_A'})",
        "vim.cmd('redraw')",
        "vim.api.nvim_buf_set_lines(0, 1, 2, false, {'coalesce_B'})",
        "vim.cmd('redraw')",
        "vim.api.nvim_buf_set_lines(0, 2, 3, false, {'coalesce_C'})",
        "vim.cmd('redraw')",
      ].join('; '),
    );

    // Poll via setTimeout (polling: 20) since rAF is intentionally held
    await page.waitForFunction(
      () => window.__webnvim?.getRowText(2).includes('coalesce_C'),
      undefined,
      { polling: 20 },
    );

    const heldCount = await page.evaluate(
      () => (window as unknown as { __rafHoldTest: { held: FrameRequestCallback[] } }).__rafHoldTest.held.length,
    );
    expect(heldCount).toBe(1);

    // Release rAF and flush the single coalesced frame
    const renderAfter = await page.evaluate(() => {
      const t = (
        window as unknown as {
          __rafHoldTest: { hold: boolean; held: FrameRequestCallback[] };
        }
      ).__rafHoldTest;
      t.hold = false;
      const cbs = t.held.splice(0);
      for (const cb of cbs) {
        cb(performance.now());
      }
      return {
        renderCount: window.__webnvim!.animationState().renderCount,
        r0: window.__webnvim!.getRowText(0),
        r1: window.__webnvim!.getRowText(1),
        r2: window.__webnvim!.getRowText(2),
      };
    });

    expect(renderAfter.renderCount).toBe(renderBefore + 1);
    expect(renderAfter.r0).toContain('coalesce_A');
    expect(renderAfter.r1).toContain('coalesce_B');
    expect(renderAfter.r2).toContain('coalesce_C');
  } finally {
    await daemon.stop();
  }
});
