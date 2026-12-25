import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DAEMON_BIN,
  STATIC_DIR,
  runNvimCommand,
  startDaemon,
  waitForAnimationsSettled,
  waitForSystemConnected,
} from './helpers';

const TYPING_KEY_COUNT = 200;
const SCROLL_STEP_COUNT = 50;

interface LatencySample {
  inputToRenderMs: number;
  inputToRedrawMs: number;
  wasmMs: number;
  rebuildMs: number;
  renderMs: number;
}

interface Percentiles {
  n: number;
  p50: number;
  p95: number;
  max: number;
}

function summarize(values: number[]): Percentiles {
  if (values.length === 0) {
    return { n: 0, p50: 0, p95: 0, max: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const pick = (q: number): number => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * q) - 1));
    return Number(sorted[idx].toFixed(2));
  };
  return {
    n: sorted.length,
    p50: pick(0.5),
    p95: pick(0.95),
    max: Number(sorted[sorted.length - 1].toFixed(2)),
  };
}

function summarizeSamples(samples: LatencySample[]): Record<keyof LatencySample, Percentiles> {
  return {
    inputToRenderMs: summarize(samples.map((s) => s.inputToRenderMs)),
    inputToRedrawMs: summarize(samples.map((s) => s.inputToRedrawMs)),
    wasmMs: summarize(samples.map((s) => s.wasmMs)),
    rebuildMs: summarize(samples.map((s) => s.rebuildMs)),
    renderMs: summarize(samples.map((s) => s.renderMs)),
  };
}

function formatRow(label: string, stats: Percentiles): string {
  return `  ${label.padEnd(18)} n=${String(stats.n).padStart(3)}  p50=${stats.p50.toFixed(2).padStart(6)}ms  p95=${stats.p95.toFixed(2).padStart(6)}ms  max=${stats.max.toFixed(2).padStart(6)}ms`;
}

test('latency benchmark: cold start, 200 typing keys, 50 scroll steps', async ({ page }) => {
  test.setTimeout(120_000);

  const daemonBin = process.env.WEBNVIM_DAEMON_BIN || DAEMON_BIN;
  const staticDir = process.env.WEBNVIM_STATIC_DIR || STATIC_DIR;
  const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'webnvim-bench-home-'));
  const xdgConfigHome = path.join(isolatedHome, '.config');
  fs.mkdirSync(xdgConfigHome, { recursive: true });

  const lines = Array.from(
    { length: 500 },
    (_, i) => `Line ${String(i + 1).padStart(4, '0')}: the quick brown fox jumps over the lazy dog`,
  ).join('\n') + '\n';

  const daemon = await startDaemon({
    daemonBin,
    staticDir,
    initialContent: lines,
    env: {
      HOME: isolatedHome,
      XDG_CONFIG_HOME: xdgConfigHome,
    },
  });

  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      errors.push(`console.error: ${msg.text()}`);
    }
  });

  try {
    await page.setViewportSize({ width: 1024, height: 700 });

    // 1. Cold-start time-to-first-render
    const navStartWall = Date.now();
    await page.goto(daemon.url, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(
      () =>
        window.__webnvim?.isConnected() === true &&
        window.__webnvim.animationState().renderCount > 0,
      undefined,
      { polling: 'raf', timeout: 30_000 },
    );
    const coldStartMs = Date.now() - navStartWall;
    const coldStartNavTimingMs = await page.evaluate(() => {
      const nav = performance.getEntriesByType('navigation')[0] as
        | PerformanceNavigationTiming
        | undefined;
      return nav ? Number(performance.now().toFixed(2)) : 0;
    });

    await waitForSystemConnected(page);
    await waitForAnimationsSettled(page);
    await runNvimCommand(page, ':edit note.txt');
    await waitForAnimationsSettled(page);
    await page.locator('#editor-canvas').click();

    // 2. Typing latency (200 keystrokes in insert mode)
    await page.keyboard.press('o');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'insert');
    await page.keyboard.type('warmup', { delay: 10 });
    await waitForAnimationsSettled(page, { mode: 'insert' });

    const typingSamples: LatencySample[] = [];
    const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789 ';
    for (let i = 0; i < TYPING_KEY_COUNT; i += 1) {
      const ch = alphabet[i % alphabet.length];
      const prevRenderCount = await page.evaluate(
        () => window.__webnvim!.latencyStats().renderSampleCount,
      );
      await page.keyboard.press(ch === ' ' ? 'Space' : ch);
      await page.waitForFunction(
        (prev) => (window.__webnvim?.latencyStats().renderSampleCount ?? 0) > prev,
        prevRenderCount,
        { polling: 'raf', timeout: 5_000 },
      );
      const stats = await page.evaluate(() => window.__webnvim!.latencyStats());
      typingSamples.push({
        inputToRenderMs: stats.lastInputToRenderMs,
        inputToRedrawMs: stats.lastInputToRedrawMs,
        wasmMs: stats.lastWasmMs,
        rebuildMs: stats.lastRebuildMs,
        renderMs: stats.lastRenderMs,
      });
    }

    await page.keyboard.press('Escape');
    await waitForAnimationsSettled(page);

    // 3. Scrolling latency (50 wheel steps down through a 500-line file)
    const canvasBox = await page.locator('#editor-canvas').boundingBox();
    expect(canvasBox).not.toBeNull();
    await page.mouse.move(
      canvasBox!.x + canvasBox!.width / 2,
      canvasBox!.y + canvasBox!.height / 2,
    );

    const scrollSamples: LatencySample[] = [];
    for (let i = 0; i < SCROLL_STEP_COUNT; i += 1) {
      const prevRenderCount = await page.evaluate(
        () => window.__webnvim!.latencyStats().renderSampleCount,
      );
      await page.mouse.wheel(0, 48);
      await page.waitForFunction(
        (prev) => (window.__webnvim?.latencyStats().renderSampleCount ?? 0) > prev,
        prevRenderCount,
        { polling: 'raf', timeout: 5_000 },
      );
      const stats = await page.evaluate(() => window.__webnvim!.latencyStats());
      scrollSamples.push({
        inputToRenderMs: stats.lastInputToRenderMs,
        inputToRedrawMs: stats.lastInputToRedrawMs,
        wasmMs: stats.lastWasmMs,
        rebuildMs: stats.lastRebuildMs,
        renderMs: stats.lastRenderMs,
      });
    }

    await waitForAnimationsSettled(page);

    const typingSummary = summarizeSamples(typingSamples);
    const scrollSummary = summarizeSamples(scrollSamples);

    const report = {
      daemonBin,
      staticDir,
      coldStartMs,
      coldStartNavTimingMs,
      typing: typingSummary,
      scrolling: scrollSummary,
    };

    console.log('\n=== webnvim latency benchmark ===');
    console.log(`daemon: ${daemonBin}`);
    console.log(`static: ${staticDir}`);
    console.log(`cold start (goto -> first render): ${coldStartMs}ms (perf.now=${coldStartNavTimingMs}ms)`);
    console.log(`\ntyping (${TYPING_KEY_COUNT} keys):`);
    console.log(formatRow('inputToRender', typingSummary.inputToRenderMs));
    console.log(formatRow('inputToRedraw', typingSummary.inputToRedrawMs));
    console.log(formatRow('wasmDecode', typingSummary.wasmMs));
    console.log(formatRow('rebuildIfDirty', typingSummary.rebuildMs));
    console.log(formatRow('webglRender', typingSummary.renderMs));
    console.log(`\nscrolling (${SCROLL_STEP_COUNT} wheel steps):`);
    console.log(formatRow('inputToRender', scrollSummary.inputToRenderMs));
    console.log(formatRow('inputToRedraw', scrollSummary.inputToRedrawMs));
    console.log(formatRow('wasmDecode', scrollSummary.wasmMs));
    console.log(formatRow('rebuildIfDirty', scrollSummary.rebuildMs));
    console.log(formatRow('webglRender', scrollSummary.renderMs));
    console.log(`[bench-json] ${JSON.stringify(report)}\n`);

    expect(errors).toEqual([]);
    expect(typingSummary.inputToRenderMs.n).toBe(TYPING_KEY_COUNT);
    expect(scrollSummary.inputToRenderMs.n).toBe(SCROLL_STEP_COUNT);
    expect(coldStartMs).toBeGreaterThan(0);
  } finally {
    await daemon.stop();
    fs.rmSync(isolatedHome, { recursive: true, force: true });
  }
});
