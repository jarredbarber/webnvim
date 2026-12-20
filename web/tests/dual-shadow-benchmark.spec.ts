import { expect, test, type Page } from '@playwright/test';
import {
  openEditor,
  startDaemon,
  startWsDelayProxy,
  waitForAnimationsSettled,
  waitForCanvasText,
  waitForPredictionsReconciled,
} from './helpers';

interface LatencySummary {
  count: number;
  p50Ms: number;
  p95Ms: number;
  minMs: number;
  maxMs: number;
}

function summarize(values: number[]): LatencySummary {
  if (values.length === 0) {
    return { count: 0, p50Ms: 0, p95Ms: 0, minMs: 0, maxMs: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const pick = (q: number): number => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
    return Number(sorted[idx].toFixed(2));
  };
  return {
    count: sorted.length,
    p50Ms: pick(0.5),
    p95Ms: pick(0.95),
    minMs: Number(sorted[0].toFixed(2)),
    maxMs: Number(sorted[sorted.length - 1].toFixed(2)),
  };
}

async function waitForShadowSeeded(page: Page): Promise<void> {
  await page.waitForFunction(
    () => {
      const sh = window.__webnvim?.shadow?.();
      return sh?.isReady() === true && sh.isSeeded() === true;
    },
    undefined,
    { timeout: 30_000 },
  );
}

async function waitForShadowIdle(page: Page): Promise<void> {
  await page.evaluate(() => window.__webnvim!.shadow()!.waitForIdle(15_000));
}

async function runDualShadowScenarioForRtt(
  page: Page,
  rttLabel: string,
  oneWayDelayMs: number,
): Promise<{
  rttLabel: string;
  targetRttMs: number;
  crossOriginIsolated: boolean;
  bootMetrics: unknown;
  insert: { local: LatencySummary; localRedraw: LatencySummary; remoteAck: LatencySummary; remoteRedraw: LatencySummary };
  motion: { local: LatencySummary; localRedraw: LatencySummary; remoteAck: LatencySummary; remoteRedraw: LatencySummary };
  complex: { local: LatencySummary; localRedraw: LatencySummary; remoteAck: LatencySummary; remoteRedraw: LatencySummary };
  keymapFallback: {
    classification: number;
    fallbackCount: number;
    converged: boolean;
    localText: string;
    remoteText: string;
  };
  divergenceRecovery: {
    divergenceBefore: number;
    divergenceAfter: number;
    converged: boolean;
    localText: string;
    remoteText: string;
    shadowRow0: string;
    remoteRow0: string;
  };
  totals: {
    fastPathConfirmCount: number;
    divergenceCount: number;
    fallbackCount: number;
    reseedCount: number;
  };
}> {
  const daemon = await startDaemon({
    initialContent: 'alpha beta gamma\nsecond line here\nthird line delta\nfourth line keep\n',
  });
  const proxy = await startWsDelayProxy(daemon.url, oneWayDelayMs, { coopCoepHeaders: true });
  const pageErrors: string[] = [];
  const onPageError = (err: Error): void => {
    pageErrors.push(err.message);
  };
  page.on('pageerror', onPageError);

  try {
    await openEditor(page, proxy.url, {
      query: 'shadow=1',
      width: 1024,
      height: 700,
      expectedText: 'alpha beta gamma',
      expectedRow: 0,
      focusCanvas: false,
    });
    const isolated = await page.evaluate(() => window.crossOriginIsolated);
    expect(isolated).toBe(true);

    await waitForShadowSeeded(page);
    await page.locator('#editor-input').focus();
    await waitForAnimationsSettled(page, { mode: 'normal' });
    await waitForShadowIdle(page);

    const bootMetrics = await page.evaluate(() => window.__webnvim!.shadow()!.bootMetrics());
    expect(bootMetrics).not.toBeNull();
    expect(bootMetrics!.totalBootMs).toBeGreaterThan(0);

    // 1. Insert-mode typing benchmark + correctness
    await page.evaluate(() => window.__webnvim!.shadow()!.clearSamples());
    await page.keyboard.press('A');
    await page.waitForFunction(
      () => window.__webnvim?.shadow()?.shadowMode() === 'insert',
      undefined,
      { timeout: 5000 },
    );
    const insertChars = ' typed123';
    for (const ch of insertChars) {
      await page.keyboard.type(ch, { delay: 0 });
      await page.waitForTimeout(60);
    }
    await page.waitForFunction(
      () => window.__webnvim?.shadow?.()?.shadowRowText(0).trimEnd() === 'alpha beta gamma typed123',
      undefined,
      { timeout: 2000 },
    );
    if (oneWayDelayMs >= 40) {
      // Before remote catches up or immediately after typing, local shadow already shows the text
      const shadowTextNow = await page.evaluate(() =>
        window.__webnvim!.shadow()!.shadowRowText(0).trimEnd(),
      );
      expect(shadowTextNow).toBe('alpha beta gamma typed123');
    }
    await page.keyboard.press('Escape');
    await waitForShadowIdle(page);
    await waitForCanvasText(page, 'alpha beta gamma typed123', { row: 0 });

    const insertSamples = await page.evaluate(() => window.__webnvim!.shadow()!.samples());
    const insertStats = await page.evaluate(() => window.__webnvim!.shadow()!.stats());
    const insertConverged = await page.evaluate(() => {
      const s = window.__webnvim!.shadow()!;
      return (
        s.localText() === s.remoteText() &&
        s.shadowRowText(0).trimEnd() === window.__webnvim!.getRowText(0).trimEnd()
      );
    });
    expect(insertConverged).toBe(true);
    expect(insertSamples.length).toBeGreaterThanOrEqual(insertChars.length);

    // 2. Normal-mode motions: h / j / k / l / w / b
    await page.evaluate(() => window.__webnvim!.shadow()!.clearSamples());
    const motionKeys = ['0', 'w', 'w', 'l', 'j', 'b', 'k', 'h'];
    for (const key of motionKeys) {
      await page.keyboard.press(key);
      await page.waitForTimeout(60);
    }
    await waitForShadowIdle(page);
    await waitForAnimationsSettled(page, { mode: 'normal' });

    const motionMatch = await page.evaluate(() => {
      const s = window.__webnvim!.shadow()!;
      return (
        s.localCursorRow() === s.remoteCursorRow() &&
        s.localCursorCol() === s.remoteCursorCol() &&
        s.shadowCursorRow() === window.__webnvim!.cursorRow() &&
        s.shadowCursorCol() === window.__webnvim!.cursorCol()
      );
    });
    expect(motionMatch).toBe(true);
    const motionStats = await page.evaluate(() => window.__webnvim!.shadow()!.stats());

    // 3. Complex edits: `dd` on line 2 + `ciw` on line 1
    await page.evaluate(() => window.__webnvim!.shadow()!.clearSamples());
    // Move to line 2 (`2G`), delete line (`dd`), then go to line 1 col 0 (`1G0`) and `w` + `ciw` -> `beta2` + `<Esc>`
    for (const key of ['2', 'G', 'd', 'd', '1', 'G', '0', 'w', 'c', 'i', 'w']) {
      await page.keyboard.press(key);
      await page.waitForTimeout(60);
    }
    await page.keyboard.type('beta2', { delay: 60 });
    await page.keyboard.press('Escape');
    await waitForShadowIdle(page);
    await waitForCanvasText(page, 'alpha beta2 gamma typed123', { row: 0, timeout: 10_000 });

    const complexMatch = await page.evaluate(() => {
      const s = window.__webnvim!.shadow()!;
      return (
        s.localText() === s.remoteText() &&
        s.shadowRowText(0).trimEnd() === window.__webnvim!.getRowText(0).trimEnd() &&
        s.shadowRowText(1).trimEnd() === window.__webnvim!.getRowText(1).trimEnd()
      );
    });
    expect(complexMatch).toBe(true);
    const complexStats = await page.evaluate(() => window.__webnvim!.shadow()!.stats());
    const preFallbackFastPathCount = await page.evaluate(() =>
      window.__webnvim!.shadow()!.fastPathConfirmCount(),
    );
    expect(preFallbackFastPathCount).toBeGreaterThanOrEqual(25);

    // 4. Custom keymap fallback: register `Q` -> `I[Q]<Esc>`, refresh snapshot, press `Q`
    await page.evaluate(async () => {
      await window.__webnvim!.shadow()!.execRemoteLua(
        "vim.keymap.set('n', 'Q', 'I[Q]<Esc>', { silent = true }); return require('webnvim.shadow_sync').emit_snapshot(0, true)",
      );
      await window.__webnvim!.shadow()!.waitForIdle(10_000);
    });
    const qClassification = await page.evaluate(() =>
      window.__webnvim!.shadow()!.classifyInput('n', 'Q'),
    );
    expect(qClassification).toBe(1);

    const fallbackBefore = await page.evaluate(() =>
      window.__webnvim!.shadow()!.fallbackCount(),
    );
    await page.keyboard.press('Q');
    await waitForShadowIdle(page);
    await waitForCanvasText(page, '[Q]alpha beta2 gamma typed123', { row: 0 });

    const keymapResult = await page.evaluate(() => {
      const s = window.__webnvim!.shadow()!;
      return {
        fallbackCount: s.fallbackCount(),
        localText: s.localText(),
        remoteText: s.remoteText(),
        converged:
          s.localText() === s.remoteText() &&
          s.shadowRowText(0).trimEnd() === window.__webnvim!.getRowText(0).trimEnd(),
      };
    });
    expect(keymapResult.fallbackCount).toBeGreaterThan(fallbackBefore);
    expect(keymapResult.converged).toBe(true);

    // 5. Remote buffer mutation divergence recovery
    const divBefore = await page.evaluate(() => window.__webnvim!.shadow()!.divergenceCount());
    await page.evaluate(async () => {
      await window.__webnvim!.shadow()!.execRemoteLua(
        "vim.api.nvim_buf_set_lines(0, 0, 1, false, {'[server-mutated]'}); return require('webnvim.shadow_sync').emit_ack(require('webnvim.shadow_sync').state().ack_seq)",
      );
      await window.__webnvim!.shadow()!.waitForIdle(10_000);
    });
    await waitForCanvasText(page, '[server-mutated]', { row: 0 });

    const divResult = await page.evaluate(() => {
      const s = window.__webnvim!.shadow()!;
      return {
        divergenceAfter: s.divergenceCount(),
        localText: s.localText(),
        remoteText: s.remoteText(),
        shadowRow0: s.shadowRowText(0).trimEnd(),
        remoteRow0: window.__webnvim!.getRowText(0).trimEnd(),
        fastPathConfirmCount: s.fastPathConfirmCount(),
        fallbackCount: s.fallbackCount(),
        reseedCount: s.reseedCount(),
      };
    });
    expect(divResult.divergenceAfter).toBeGreaterThan(divBefore);
    expect(divResult.localText).toBe(divResult.remoteText);
    expect(divResult.shadowRow0).toBe('[server-mutated]');
    expect(divResult.remoteRow0).toBe('[server-mutated]');
    expect(pageErrors).toEqual([]);

    return {
      rttLabel,
      targetRttMs: oneWayDelayMs * 2,
      crossOriginIsolated: isolated,
      bootMetrics,
      insert: {
        local: insertStats.localShadow,
        localRedraw: insertStats.localRedraw,
        remoteAck: insertStats.remoteAck,
        remoteRedraw: insertStats.remoteRedraw,
      },
      motion: {
        local: motionStats.localShadow,
        localRedraw: motionStats.localRedraw,
        remoteAck: motionStats.remoteAck,
        remoteRedraw: motionStats.remoteRedraw,
      },
      complex: {
        local: complexStats.localShadow,
        localRedraw: complexStats.localRedraw,
        remoteAck: complexStats.remoteAck,
        remoteRedraw: complexStats.remoteRedraw,
      },
      keymapFallback: {
        classification: qClassification,
        fallbackCount: keymapResult.fallbackCount,
        converged: keymapResult.converged,
        localText: keymapResult.localText,
        remoteText: keymapResult.remoteText,
      },
      divergenceRecovery: {
        divergenceBefore: divBefore,
        divergenceAfter: divResult.divergenceAfter,
        converged: divResult.localText === divResult.remoteText,
        localText: divResult.localText,
        remoteText: divResult.remoteText,
        shadowRow0: divResult.shadowRow0,
        remoteRow0: divResult.remoteRow0,
      },
      totals: {
        fastPathConfirmCount: divResult.fastPathConfirmCount,
        divergenceCount: divResult.divergenceAfter,
        fallbackCount: divResult.fallbackCount,
        reseedCount: divResult.reseedCount,
      },
    };
  } finally {
    page.off('pageerror', onPageError);
    await proxy.stop();
    await daemon.stop();
  }
}

async function measurePredictionEngineForRtt(
  page: Page,
  rttLabel: string,
  oneWayDelayMs: number,
): Promise<{
  rttLabel: string;
  targetRttMs: number;
  insertLocalMs: LatencySummary;
  insertRemoteRedrawStats: unknown;
}> {
  const daemon = await startDaemon({
    initialContent: 'alpha beta gamma\n',
  });
  const proxy = await startWsDelayProxy(daemon.url, oneWayDelayMs);
  try {
    await openEditor(page, proxy.url, {
      width: 1024,
      height: 700,
      expectedText: 'alpha beta gamma',
      expectedRow: 0,
      focusCanvas: false,
    });
    await page.locator('#editor-input').focus();
    await waitForAnimationsSettled(page, { mode: 'normal' });
    await waitForPredictionsReconciled(page);

    await page.keyboard.press('A');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'insert', undefined, {
      timeout: 5000,
    });
    await waitForPredictionsReconciled(page);

    const localEchoLatencies: number[] = [];
    const chars = '_typed123';
    for (let i = 0; i < chars.length; i += 1) {
      const ch = chars[i];
      const expected = `alpha beta gamma${chars.slice(0, i + 1)}`;
      const t0 = performance.now();
      await page.keyboard.type(ch, { delay: 0 });
      await page.waitForFunction(
        (exp) => window.__webnvim?.getRowText(0).trimEnd() === exp,
        expected,
        { timeout: 1000 },
      );
      localEchoLatencies.push(performance.now() - t0);
    }
    await page.keyboard.press('Escape');
    await waitForPredictionsReconciled(page);
    await waitForAnimationsSettled(page, { mode: 'normal' });
    const remoteStats = await page.evaluate(() => window.__webnvim!.latencyStats());
    return {
      rttLabel,
      targetRttMs: oneWayDelayMs * 2,
      insertLocalMs: summarize(localEchoLatencies),
      insertRemoteRedrawStats: remoteStats,
    };
  } finally {
    await proxy.stop();
    await daemon.stop();
  }
}

test('dual-neovim shadow benchmarks across 0ms, 80ms (Portland), and 225ms (Melbourne) RTT', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const results = [];
  for (const profile of [
    { label: '0ms baseline', oneWayDelayMs: 0 },
    { label: '80ms Portland', oneWayDelayMs: 40 },
    { label: '225ms Melbourne', oneWayDelayMs: 112.5 },
  ]) {
    const res = await runDualShadowScenarioForRtt(page, profile.label, profile.oneWayDelayMs);
    results.push(res);
  }
  console.log('[dual-shadow-benchmark]', JSON.stringify(results, null, 2));

  // Under 80ms and 225ms RTT, local shadow feedback p50 must be dramatically faster than remote ack p50
  const portland = results[1];
  const melbourne = results[2];
  expect(portland.insert.localRedraw.p50Ms).toBeLessThan(portland.insert.remoteAck.p50Ms);
  expect(portland.insert.remoteAck.p50Ms).toBeGreaterThanOrEqual(70);
  expect(melbourne.insert.localRedraw.p50Ms).toBeLessThan(melbourne.insert.remoteAck.p50Ms);
  expect(melbourne.insert.remoteAck.p50Ms).toBeGreaterThanOrEqual(200);
});

test('PredictionEngine local-echo baseline across 0ms, 80ms, and 225ms RTT', async ({ page }) => {
  test.setTimeout(90_000);
  const results = [];
  for (const profile of [
    { label: '0ms baseline', oneWayDelayMs: 0 },
    { label: '80ms Portland', oneWayDelayMs: 40 },
    { label: '225ms Melbourne', oneWayDelayMs: 112.5 },
  ]) {
    results.push(await measurePredictionEngineForRtt(page, profile.label, profile.oneWayDelayMs));
  }
  console.log('[prediction-engine-benchmark]', JSON.stringify(results, null, 2));
  expect(results[1].insertLocalMs.p50Ms).toBeLessThan(35);
  expect(results[2].insertLocalMs.p50Ms).toBeLessThan(35);
});
