import { expect, test, type Page } from '@playwright/test';
import {
  openEditor,
  startDaemon,
  startWsDelayProxy,
  waitForAnimationsSettled,
  waitForCanvasText,
} from './helpers';

async function toggleSurfaceModeViaSheet(page: Page, expectedTarget: 'touch' | 'canvas'): Promise<void> {
  await page.locator('#editor-sheet-pill').click();
  const sheetBtn = page.locator('#sheet-editor-mode-btn');
  await expect(sheetBtn).toBeVisible();
  await sheetBtn.click();
  await page.waitForFunction(
    (mode) => window.__webnvim?.editorSurfaceMode() === mode,
    expectedTarget,
  );
  if (expectedTarget === 'touch') {
    await page.waitForFunction(() => window.__webnvim?.touchEditorState().synced === true);
  }
}

test('mobile coarse-pointer Canvas <-> Touch workflow: DOM attributes, selection, CM6 undo/redo, and canvas persistence', async ({
  browser,
}) => {
  const daemon = await startDaemon({ initialContent: 'alpha\nbeta\n' });
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });

  try {
    const page = await context.newPage();
    await openEditor(page, daemon.url, {
      expectedText: 'alpha',
      expectedRow: 0,
      focusCanvas: false,
    });

    await expect(page.locator('.editor-shell')).toHaveAttribute('data-device-mode', 'phone');
    await expect(page.locator('.editor-nav')).toBeHidden();
    await expect(page.locator('#editor-sheet-pill')).toBeVisible();
    expect(await page.evaluate(() => window.__webnvim?.editorSurfaceMode())).toBe('canvas');

    // Switch Canvas -> Touch mode via phone sheet control (#sheet-editor-mode-btn)
    await toggleSurfaceModeViaSheet(page, 'touch');

    const cmContent = page.locator('#touch-editor-host .cm-content');
    await expect(cmContent).toBeVisible();
    await expect(cmContent).toHaveAttribute('autocorrect', 'on');
    await expect(cmContent).toHaveAttribute('autocapitalize', 'off');
    await expect(cmContent).toHaveAttribute('spellcheck', 'true');
    await expect(cmContent).toHaveAttribute('aria-label', 'Touch editor');

    // Verify input isolation from Vim canvas mode
    await expect(page.locator('#editor-canvas')).toHaveJSProperty('inert', true);
    await expect(page.locator('#editor-canvas')).toHaveAttribute('aria-hidden', 'true');
    await expect(page.locator('#editor-input')).toHaveJSProperty('inert', true);
    await expect(page.locator('.accessory-bar')).toBeHidden();

    // Tap line 1 in .cm-content and verify native DOM caret/selection resides inside .cm-content
    const firstLine = page.locator('#touch-editor-host .cm-line').first();
    await firstLine.tap();
    const initialSelection = await page.evaluate(() => {
      const host = document.getElementById('touch-editor-host');
      const cm = host?.querySelector('.cm-content');
      const sel = window.getSelection();
      const activeInCm = Boolean(cm && document.activeElement && cm.contains(document.activeElement));
      const anchorInCm = Boolean(cm && sel?.anchorNode && cm.contains(sel.anchorNode));
      return {
        activeInCm,
        anchorInCm,
        rangeCount: sel?.rangeCount ?? 0,
      };
    });
    expect(initialSelection.activeInCm).toBe(true);
    expect(initialSelection.anchorInCm).toBe(true);
    expect(initialSelection.rangeCount).toBeGreaterThan(0);

    // Move to end of line 1 ('alpha'), type & select
    await page.keyboard.press('End');
    await page.keyboard.type('ONE', { delay: 0 });
    await page.waitForFunction(
      () =>
        window.__webnvim?.touchEditorState().text.startsWith('alphaONE') &&
        window.__webnvim?.touchEditorState().pendingEditCount === 0,
    );

    // Select 'ONE' natively via Shift+ArrowLeft and verify native DOM selection range
    await page.keyboard.press('Shift+ArrowLeft');
    await page.keyboard.press('Shift+ArrowLeft');
    await page.keyboard.press('Shift+ArrowLeft');
    const selectedText = await page.evaluate(() => window.getSelection()?.toString() ?? '');
    expect(selectedText).toBe('ONE');

    // Wait > 550ms so the replacement sits in its own CM6 history() undo transaction
    await page.waitForTimeout(550);
    await page.keyboard.type('TWO', { delay: 0 });
    await page.waitForFunction(
      () =>
        window.__webnvim?.touchEditorState().text === 'alphaTWO\nbeta' &&
        window.__webnvim?.touchEditorState().pendingEditCount === 0,
    );
    await expect(cmContent).toContainText('alphaTWO');

    // CM6 local undo/redo via historyKeymap
    const modKey = await page.evaluate(() =>
      navigator.platform.toLowerCase().includes('mac') ? 'Meta' : 'Control',
    );
    await page.keyboard.press(`${modKey}+z`);
    await page.waitForFunction(
      () =>
        window.__webnvim?.touchEditorState().text === 'alphaONE\nbeta' &&
        window.__webnvim?.touchEditorState().pendingEditCount === 0,
    );

    await page.keyboard.press(`${modKey}+Shift+z`);
    await page.waitForFunction(
      () =>
        window.__webnvim?.touchEditorState().text === 'alphaTWO\nbeta' &&
        window.__webnvim?.touchEditorState().pendingEditCount === 0,
    );

    // Toggle back Touch -> Canvas mode and verify edits persist on the Neovim canvas
    await toggleSurfaceModeViaSheet(page, 'canvas');
    await expect(page.locator('#touch-editor-host')).toBeHidden();
    await expect(page.locator('#editor-canvas')).toHaveJSProperty('inert', false);
    await waitForCanvasText(page, 'alphaTWO', { row: 0 });
    await waitForCanvasText(page, 'beta', { row: 1 });
  } finally {
    await context.close();
    await daemon.stop();
  }
});

test('0ms local typing feedback in Touch mode under 250ms RTT with authoritative Neovim persistence', async ({
  browser,
}) => {
  const daemon = await startDaemon({ initialContent: 'seed\n' });
  const proxy = await startWsDelayProxy(daemon.url, 125);
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });

  try {
    const page = await context.newPage();
    await openEditor(page, proxy.url, {
      expectedText: 'seed',
      expectedRow: 0,
      focusCanvas: false,
    });

    await toggleSurfaceModeViaSheet(page, 'touch');
    const cmContent = page.locator('#touch-editor-host .cm-content');
    await cmContent.tap();
    await page.keyboard.press('End');
    await page.waitForFunction(
      () =>
        window.__webnvim?.touchEditorState().synced === true &&
        window.__webnvim?.touchEditorState().pendingEditCount === 0 &&
        window.__webnvim?.touchEditorState().inFlight === false,
    );

    // Measure local .cm-content echo time under ~250ms RTT (must be < 50ms before RTT completes)
    const tStart = performance.now();
    await page.keyboard.type('X', { delay: 0 });
    await page.waitForFunction(
      () => {
        const cm = document.querySelector('#touch-editor-host .cm-content');
        const st = window.__webnvim?.touchEditorState();
        return (
          Boolean(cm?.textContent?.includes('seedX')) &&
          st !== undefined &&
          (st.pendingEditCount > 0 || st.inFlight)
        );
      },
      undefined,
      { timeout: 100 },
    );
    const localEchoMs = performance.now() - tStart;

    const immediateState = await page.evaluate(() => window.__webnvim!.touchEditorState());
    expect(immediateState.pendingEditCount > 0 || immediateState.inFlight).toBe(true);
    expect(localEchoMs).toBeLessThan(50);

    // Wait for authoritative Neovim persistence through the 250ms RTT proxy
    await page.waitForFunction(
      () =>
        window.__webnvim?.touchEditorState().pendingEditCount === 0 &&
        window.__webnvim?.touchEditorState().inFlight === false,
    );
    const persistMs = performance.now() - tStart;
    expect(persistMs).toBeGreaterThanOrEqual(200);

    // Type a multi-character word while edits queue/pipeline under 250ms RTT
    const tWordStart = performance.now();
    await page.keyboard.type('word', { delay: 0 });
    await page.waitForFunction(
      () => Boolean(document.querySelector('#touch-editor-host .cm-content')?.textContent?.includes('seedXword')),
      undefined,
      { timeout: 100 },
    );
    const wordEchoMs = performance.now() - tWordStart;
    expect(wordEchoMs).toBeLessThan(50);

    await page.waitForFunction(
      () =>
        window.__webnvim?.touchEditorState().pendingEditCount === 0 &&
        window.__webnvim?.touchEditorState().inFlight === false,
    );
    const wordPersistMs = performance.now() - tWordStart;

    // Toggle back to Canvas mode and verify Neovim holds the persisted buffer
    await toggleSurfaceModeViaSheet(page, 'canvas');
    await waitForCanvasText(page, 'seedXword', { row: 0 });

    console.log(
      `[mobile-codemirror latency] singleCharLocalEchoMs=${localEchoMs.toFixed(2)} singleCharPersistMs=${persistMs.toFixed(2)} wordLocalEchoMs=${wordEchoMs.toFixed(2)} wordPersistMs=${wordPersistMs.toFixed(2)}`,
    );
  } finally {
    await context.close();
    await proxy.stop();
    await daemon.stop();
  }
});

test('concurrent live bidirectional buffer sync between Canvas (Page 1) and Touch CM6 (Page 2) with zero echo loop', async ({
  browser,
}) => {
  const daemon = await startDaemon({ initialContent: 'line1\nline2\n' });
  const canvasCtx = await browser.newContext({
    viewport: { width: 1024, height: 768 },
  });
  const touchCtx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });

  try {
    const page1 = await canvasCtx.newPage();
    await openEditor(page1, daemon.url, {
      expectedText: 'line1',
      expectedRow: 0,
      focusCanvas: false,
    });
    await page1.locator('#editor-input').focus();
    await waitForAnimationsSettled(page1, { mode: 'normal' });

    const page2 = await touchCtx.newPage();
    await openEditor(page2, daemon.url, {
      expectedText: 'line1',
      expectedRow: 0,
      focusCanvas: false,
    });

    await toggleSurfaceModeViaSheet(page2, 'touch');
    const cmContent = page2.locator('#touch-editor-host .cm-content');
    await expect(cmContent).toContainText('line1');

    // Direction 1: Touch mode (Page 2) -> Neovim -> Canvas mode (Page 1)
    await page2.locator('#touch-editor-host .cm-line').first().tap();
    await page2.keyboard.press('End');
    const tTouchToCanvasStart = performance.now();
    await page2.keyboard.type(' [touch]', { delay: 0 });
    await page2.waitForFunction(
      () =>
        window.__webnvim?.touchEditorState().pendingEditCount === 0 &&
        window.__webnvim?.touchEditorState().inFlight === false,
    );
    await waitForCanvasText(page1, 'line1 [touch]', { row: 0 });
    const touchToCanvasMs = performance.now() - tTouchToCanvasStart;

    // Direction 2: Canvas/Neovim (Page 1) -> Neovim -> Touch mode (Page 2), zero echo loop
    const beforeRemoteEdit = await page2.evaluate(() => window.__webnvim!.touchEditorState());

    await page1.locator('#editor-input').focus();
    await page1.keyboard.press('j');
    await page1.keyboard.press('A');
    await page1.waitForFunction(() => window.__webnvim?.mode() === 'insert');
    const tCanvasToTouchStart = performance.now();
    await page1.keyboard.type(' [canvas]', { delay: 0 });
    await page1.keyboard.press('Escape');
    await waitForAnimationsSettled(page1, { mode: 'normal' });
    await waitForCanvasText(page1, 'line2 [canvas]', { row: 1 });

    await page2.waitForFunction(
      () =>
        window.__webnvim?.touchEditorState().text === 'line1 [touch]\nline2 [canvas]' &&
        Boolean(
          document
            .querySelector('#touch-editor-host .cm-content')
            ?.textContent?.includes('line2 [canvas]'),
        ),
    );
    const canvasToTouchMs = performance.now() - tCanvasToTouchStart;

    // Verify zero echo loop: changedtick stabilizes and editSeq never increments from remote updates
    await page2.waitForTimeout(300);
    const settle1 = await page2.evaluate(() => window.__webnvim!.touchEditorState());
    await page2.waitForTimeout(250);
    const settle2 = await page2.evaluate(() => window.__webnvim!.touchEditorState());

    expect(settle1.editSeq).toBe(beforeRemoteEdit.editSeq);
    expect(settle2.editSeq).toBe(beforeRemoteEdit.editSeq);
    expect(settle2.changedtick).toBe(settle1.changedtick);
    expect(settle2.pendingEditCount).toBe(0);
    expect(settle2.inFlight).toBe(false);
    expect(settle2.text).toBe('line1 [touch]\nline2 [canvas]');

    console.log(
      `[mobile-codemirror sync] touchToCanvasMs=${touchToCanvasMs.toFixed(2)} canvasToTouchMs=${canvasToTouchMs.toFixed(2)} changedtick=${settle2.changedtick} editSeq=${settle2.editSeq}`,
    );
  } finally {
    await touchCtx.close();
    await canvasCtx.close();
    await daemon.stop();
  }
});
