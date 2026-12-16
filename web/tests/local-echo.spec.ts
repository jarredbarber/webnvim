import { expect, test, type Page } from '@playwright/test';
import http from 'node:http';
import net from 'node:net';
import { PredictionExpiryScheduler } from '../src/ui/App';
import {
  openEditor,
  startDaemon,
  waitForAnimationsSettled,
  waitForCanvasText,
} from './helpers';

interface DelayProxyHandle {
  url: string;
  stop: () => Promise<void>;
}

function createDelayedWriter(
  dest: net.Socket,
  delayMs: number,
  activeTimers: Set<ReturnType<typeof setTimeout>>,
): { push: (chunk: Buffer) => void; flushClose: () => void } {
  const queue: Array<{ due: number; chunk: Buffer }> = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let endAfterFlush = false;

  const drain = (): void => {
    timer = null;
    const now = performance.now();
    while (queue.length > 0 && queue[0].due <= now + 0.5) {
      const item = queue.shift()!;
      if (!dest.destroyed) {
        dest.write(item.chunk);
      }
    }
    if (queue.length > 0) {
      const waitMs = Math.max(1, Math.ceil(queue[0].due - performance.now()));
      const t = setTimeout(() => {
        activeTimers.delete(t);
        drain();
      }, waitMs);
      timer = t;
      activeTimers.add(t);
    } else if (endAfterFlush && !dest.destroyed) {
      dest.end();
    }
  };

  return {
    push(chunk: Buffer) {
      if (chunk.length === 0) return;
      queue.push({ due: performance.now() + delayMs, chunk: Buffer.from(chunk) });
      if (timer === null) {
        const t = setTimeout(() => {
          activeTimers.delete(t);
          drain();
        }, delayMs);
        timer = t;
        activeTimers.add(t);
      }
    },
    flushClose() {
      endAfterFlush = true;
      if (queue.length === 0 && !dest.destroyed) {
        dest.end();
      }
    },
  };
}

/**
 * Starts a local HTTP + WebSocket proxy in front of `targetBaseUrl`.
 * HTTP requests are forwarded immediately; `/ws` WebSocket traffic is delayed
 * by `oneWayDelayMs` in each direction (total RTT ≈ `2 * oneWayDelayMs`).
 */
async function startWsDelayProxy(
  targetBaseUrl: string,
  oneWayDelayMs: number,
): Promise<DelayProxyHandle> {
  const target = new URL(targetBaseUrl);
  const targetHost = target.hostname;
  const targetPort = Number(target.port);

  const activeSockets = new Set<net.Socket>();
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();

  const server = http.createServer((req, res) => {
    const proxyReq = http.request(
      {
        hostname: targetHost,
        port: targetPort,
        path: req.url,
        method: req.method,
        headers: req.headers,
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
        proxyRes.pipe(res);
      },
    );
    proxyReq.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(502);
      }
      res.end();
    });
    req.on('error', () => {
      proxyReq.destroy();
    });
    req.pipe(proxyReq);
  });

  server.on('upgrade', (req, clientSocket: net.Socket, head) => {
    const upstream = net.connect(targetPort, targetHost);
    activeSockets.add(clientSocket);
    activeSockets.add(upstream);

    const cleanup = (): void => {
      activeSockets.delete(clientSocket);
      activeSockets.delete(upstream);
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!upstream.destroyed) upstream.destroy();
    };

    clientSocket.on('error', cleanup);
    upstream.on('error', cleanup);
    clientSocket.on('close', () => {
      activeSockets.delete(clientSocket);
      if (!upstream.destroyed) upstream.end();
    });
    upstream.on('close', () => {
      activeSockets.delete(upstream);
      if (!clientSocket.destroyed) clientSocket.end();
    });

    const headerLines: string[] = [
      `${req.method ?? 'GET'} ${req.url ?? '/'} HTTP/${req.httpVersion}`,
    ];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      headerLines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
    }
    upstream.write(`${headerLines.join('\r\n')}\r\n\r\n`);
    if (head.length > 0) {
      upstream.write(head);
    }

    const toUpstream = createDelayedWriter(upstream, oneWayDelayMs, activeTimers);
    const toClient = createDelayedWriter(clientSocket, oneWayDelayMs, activeTimers);

    clientSocket.on('data', (chunk: Buffer) => {
      toUpstream.push(chunk);
    });
    clientSocket.on('end', () => {
      toUpstream.flushClose();
    });

    let handshakeDone = false;
    let handshakeBuf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    upstream.on('data', (chunk: Buffer) => {
      if (handshakeDone) {
        toClient.push(chunk);
        return;
      }
      handshakeBuf = Buffer.concat([handshakeBuf, chunk]);
      const headerEnd = handshakeBuf.indexOf('\r\n\r\n');
      if (headerEnd === -1) {
        return;
      }
      handshakeDone = true;
      const splitAt = headerEnd + 4;
      if (!clientSocket.destroyed) {
        clientSocket.write(handshakeBuf.subarray(0, splitAt));
      }
      if (splitAt < handshakeBuf.length) {
        toClient.push(handshakeBuf.subarray(splitAt));
      }
      handshakeBuf = Buffer.alloc(0);
    });
    upstream.on('end', () => {
      toClient.flushClose();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind delay proxy');
  }

  return {
    url: `http://127.0.0.1:${addr.port}`,
    stop: async () => {
      for (const t of activeTimers) {
        clearTimeout(t);
      }
      activeTimers.clear();
      for (const sock of activeSockets) {
        sock.destroy();
      }
      activeSockets.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

async function waitForPredictionsReconciled(page: Page): Promise<void> {
  await page.waitForFunction(
    () => window.__webnvim?.isConnected() === true && window.__webnvim.pendingPredictionCount() === 0,
  );
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
}

test('local echo renders Insert typing, BS/Left/Right, Normal hjkl vs dj, and settings toggles under 250ms RTT', async ({
  page,
}) => {
  const daemon = await startDaemon({
    initialContent: 'alpha\nbeta\ngamma\ndelta\n',
  });
  const proxy = await startWsDelayProxy(daemon.url, 125);

  try {
    await openEditor(page, proxy.url, {
      width: 1024,
      height: 700,
      expectedText: 'alpha',
      expectedRow: 0,
      focusCanvas: false,
    });
    await page.locator('#editor-input').focus();
    await waitForAnimationsSettled(page, { mode: 'normal' });
    await waitForPredictionsReconciled(page);

    // Scenario 3a: Normal-mode h/j/k/l updates cursor immediately under 250ms RTT
    await page.keyboard.press('l');
    await page.keyboard.press('l');
    await page.keyboard.press('j');
    await page.waitForFunction(
      () =>
        window.__webnvim?.cursorRow() === 1 &&
        window.__webnvim?.cursorCol() === 2 &&
        window.__webnvim.pendingPredictionCount() > 0,
      undefined,
      { timeout: 100 },
    );
    await waitForPredictionsReconciled(page);
    expect(
      await page.evaluate(() => ({
        row: window.__webnvim!.cursorRow(),
        col: window.__webnvim!.cursorCol(),
      })),
    ).toEqual({ row: 1, col: 2 });

    await page.keyboard.press('k');
    await page.keyboard.press('h');
    await page.waitForFunction(
      () =>
        window.__webnvim?.cursorRow() === 0 &&
        window.__webnvim?.cursorCol() === 1 &&
        window.__webnvim.pendingPredictionCount() > 0,
      undefined,
      { timeout: 100 },
    );
    await waitForPredictionsReconciled(page);
    expect(
      await page.evaluate(() => ({
        row: window.__webnvim!.cursorRow(),
        col: window.__webnvim!.cursorCol(),
      })),
    ).toEqual({ row: 0, col: 1 });

    // Scenario 3b: `dj` suppresses prediction and deletes 2 lines accurately
    await page.keyboard.press('d');
    expect(await page.evaluate(() => window.__webnvim!.pendingPredictionCount())).toBe(0);
    await page.keyboard.press('j');
    expect(await page.evaluate(() => window.__webnvim!.pendingPredictionCount())).toBe(0);
    await waitForCanvasText(page, 'gamma', { row: 0 });
    expect(await page.evaluate(() => window.__webnvim!.getRowText(0).trimEnd())).toBe('gamma');
    expect(await page.evaluate(() => window.__webnvim!.getRowText(1).trimEnd())).toBe('delta');
    await waitForPredictionsReconciled(page);

    // Open a clean line below 'delta' for Insert mode scenarios
    await page.keyboard.press('j');
    await waitForPredictionsReconciled(page);
    await page.keyboard.press('o');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'insert');
    await waitForPredictionsReconciled(page);

    const insertRow = await page.evaluate(() => window.__webnvim!.cursorRow());

    // Scenario 1: Insert typing "hello" renders on canvas within < 80ms while pendingPredictionCount() > 0
    // and reconciles cleanly to pendingPredictionCount() === 0 after the delayed server redraw (~250-450ms).
    const tStart = performance.now();
    await page.keyboard.type('hello', { delay: 0 });
    await page.waitForFunction(
      (row) => {
        const w = window.__webnvim;
        return (
          w !== undefined &&
          w.getRowText(row).includes('hello') &&
          w.pendingPredictionCount() > 0
        );
      },
      insertRow,
      { timeout: 100 },
    );
    const echoElapsedMs = performance.now() - tStart;
    expect(echoElapsedMs).toBeLessThan(80);
    expect(await page.evaluate(() => window.__webnvim!.pendingPredictionCount())).toBeGreaterThan(0);

    await waitForPredictionsReconciled(page);
    expect(await page.evaluate((r) => window.__webnvim!.getRowText(r).trimEnd(), insertRow)).toBe(
      'hello',
    );
    expect(await page.evaluate(() => window.__webnvim!.cursorCol())).toBe(5);
    expect(await page.evaluate(() => window.__webnvim!.latencyStats().lastInputToRedrawMs)).toBeGreaterThanOrEqual(
      200,
    );

    // Scenario 2: Insert <BS> and <Left>/<Right> update immediately under 250ms RTT and reconcile accurately
    await page.keyboard.press('Backspace');
    await page.waitForFunction(
      (row) => {
        const w = window.__webnvim;
        return (
          w !== undefined &&
          w.getRowText(row).trimEnd() === 'hell' &&
          w.cursorCol() === 4 &&
          w.pendingPredictionCount() > 0
        );
      },
      insertRow,
      { timeout: 100 },
    );
    await waitForPredictionsReconciled(page);
    expect(await page.evaluate((r) => window.__webnvim!.getRowText(r).trimEnd(), insertRow)).toBe(
      'hell',
    );
    expect(await page.evaluate(() => window.__webnvim!.cursorCol())).toBe(4);

    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowLeft');
    await page.waitForFunction(
      () => window.__webnvim?.cursorCol() === 2 && window.__webnvim.pendingPredictionCount() > 0,
      undefined,
      { timeout: 100 },
    );

    await page.keyboard.press('ArrowRight');
    await page.waitForFunction(
      () => window.__webnvim?.cursorCol() === 3 && window.__webnvim.pendingPredictionCount() > 0,
      undefined,
      { timeout: 100 },
    );

    await page.keyboard.type('x', { delay: 0 });
    await page.waitForFunction(
      (row) => {
        const w = window.__webnvim;
        return (
          w !== undefined &&
          w.getRowText(row).trimEnd() === 'helxl' &&
          w.cursorCol() === 4 &&
          w.pendingPredictionCount() > 0
        );
      },
      insertRow,
      { timeout: 100 },
    );
    await waitForPredictionsReconciled(page);
    expect(await page.evaluate((r) => window.__webnvim!.getRowText(r).trimEnd(), insertRow)).toBe(
      'helxl',
    );
    expect(await page.evaluate(() => window.__webnvim!.cursorCol())).toBe(4);

    // Return to Normal mode before opening Settings modal
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');
    await waitForPredictionsReconciled(page);

    // Scenario 4a: Disabling #setting-local-echo disables immediate echo
    await page.locator('#nav-settings-link').click();
    await expect(page.locator('#editor-settings-modal')).toBeVisible();
    await expect(page.locator('#setting-local-echo')).toBeChecked();
    await expect(page.locator('#setting-local-echo-underline')).not.toBeChecked();

    await page.locator('#setting-local-echo').uncheck();
    await page.locator('#save-settings-btn').click();
    await expect(page.locator('#settings-status')).toContainText('Settings saved.');
    await page.locator('#editor-settings-modal-close').click();
    await expect(page.locator('#editor-settings-modal')).toBeHidden();

    expect(await page.evaluate(() => window.__webnvim!.localEchoEnabled())).toBe(false);
    expect(await page.evaluate(() => window.__webnvim!.localEchoUnderline())).toBe(false);

    await page.keyboard.press('A');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'insert');
    await page.keyboard.type('Z', { delay: 0 });
    expect(await page.evaluate(() => window.__webnvim!.pendingPredictionCount())).toBe(0);
    expect(await page.evaluate((r) => window.__webnvim!.getRowText(r).trimEnd(), insertRow)).toBe(
      'helxl',
    );
    await waitForCanvasText(page, 'helxlZ', { row: insertRow });
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');

    // Scenario 4b: Re-enabling #setting-local-echo and enabling #setting-local-echo-underline
    // increases primitiveCount() for unconfirmed characters and clears them upon server confirmation.
    await page.locator('#nav-settings-link').click();
    await expect(page.locator('#editor-settings-modal')).toBeVisible();
    await page.locator('#setting-local-echo').check();
    await page.locator('#setting-local-echo-underline').check();
    await page.locator('#save-settings-btn').click();
    await expect(page.locator('#settings-status')).toContainText('Settings saved.');
    await page.locator('#editor-settings-modal-close').click();
    await expect(page.locator('#editor-settings-modal')).toBeHidden();

    expect(await page.evaluate(() => window.__webnvim!.localEchoEnabled())).toBe(true);
    expect(await page.evaluate(() => window.__webnvim!.localEchoUnderline())).toBe(true);

    await page.keyboard.press('A');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'insert');
    await waitForPredictionsReconciled(page);

    const basePrimitives = await page.evaluate(() => window.__webnvim!.primitiveCount());

    await page.keyboard.type('abc', { delay: 0 });
    await page.waitForFunction(
      (row) => {
        const w = window.__webnvim;
        return (
          w !== undefined &&
          w.getRowText(row).includes('helxlZabc') &&
          w.pendingPredictionCount() > 0
        );
      },
      insertRow,
      { timeout: 100 },
    );

    const unconfirmedStats = await page.evaluate(() => ({
      primitives: window.__webnvim!.primitiveCount(),
      pending: window.__webnvim!.pendingPredictionCount(),
    }));
    expect(unconfirmedStats.pending).toBeGreaterThan(0);
    expect(unconfirmedStats.primitives).toBeGreaterThan(basePrimitives);

    await waitForPredictionsReconciled(page);
    const confirmedStats = await page.evaluate((r) => ({
      primitives: window.__webnvim!.primitiveCount(),
      pending: window.__webnvim!.pendingPredictionCount(),
      rowText: window.__webnvim!.getRowText(r).trimEnd(),
    }), insertRow);
    expect(confirmedStats.pending).toBe(0);
    expect(confirmedStats.rowText).toBe('helxlZabc');
    expect(unconfirmedStats.primitives).toBeGreaterThan(confirmedStats.primitives);
  } finally {
    await proxy.stop();
    await daemon.stop();
  }
});

test('local echo prediction expiry timer clears stale unconfirmed predictions after 1550ms', async ({
  page,
}) => {
  const daemon = await startDaemon({
    initialContent: 'seed\n',
  });
  // ~1900ms RTT exceeds the 1500ms prediction expiry threshold
  const proxy = await startWsDelayProxy(daemon.url, 950);

  try {
    await openEditor(page, proxy.url, {
      width: 1024,
      height: 700,
      expectedText: 'seed',
      expectedRow: 0,
      focusCanvas: false,
    });
    await page.locator('#editor-input').focus();
    await waitForAnimationsSettled(page, { mode: 'normal' });
    await waitForPredictionsReconciled(page);

    await page.keyboard.press('A');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'insert');
    await waitForPredictionsReconciled(page);

    await page.keyboard.type('q', { delay: 0 });
    await page.waitForFunction(
      () =>
        window.__webnvim?.getRowText(0).trimEnd() === 'seedq' &&
        window.__webnvim.pendingPredictionCount() > 0,
      undefined,
      { timeout: 150 },
    );

    // Wait for the 1550ms expiry timer to clear the unconfirmed prediction before RTT (~1900ms) completes
    await page.waitForFunction(
      () =>
        window.__webnvim?.pendingPredictionCount() === 0 &&
        window.__webnvim.getRowText(0).trimEnd() === 'seed',
      undefined,
      { timeout: 1850 },
    );

    // Delayed server redraw eventually arrives and commits 'seedq'
    await waitForCanvasText(page, 'seedq', { row: 0 });
  } finally {
    await proxy.stop();
    await daemon.stop();
  }
});

test('unit: PredictionExpiryScheduler targets oldest pending op and does not reset on continuous typing', () => {
  let now = 1000;
  const ops: number[] = [];
  const scheduled: Array<{ id: number; delayMs: number; deadlineMs: number; fn: () => void; cancelled: boolean }> = [];
  let nextId = 1;
  let expiredRenders = 0;

  const scheduler = new PredictionExpiryScheduler({
    isDisposed: () => false,
    pendingCount: () => ops.length,
    nextExpiryMs: (t) => (ops.length === 0 ? 0 : Math.max(0, ops[0] + 1500 - t)),
    expire: (t) => {
      if (ops.length > 0 && t - ops[0] > 1500) {
        ops.length = 0;
        return true;
      }
      return false;
    },
    onExpired: () => {
      expiredRenders += 1;
    },
    now: () => now,
    scheduleTimer: (fn, delayMs) => {
      const entry = { id: nextId++, delayMs, deadlineMs: now + delayMs, fn, cancelled: false };
      scheduled.push(entry);
      return entry as unknown as ReturnType<typeof setTimeout>;
    },
    cancelTimer: (handle) => {
      const entry = handle as unknown as { cancelled: boolean };
      entry.cancelled = true;
    },
  });

  // First key at t=1000 schedules for ~1520ms (deadline 2520)
  ops.push(1000);
  scheduler.schedule(1000);
  expect(scheduled).toHaveLength(1);
  expect(scheduled[0].delayMs).toBe(1520);
  expect(scheduler.activeDeadlineMs()).toBe(2520);

  // Subsequent keys at t=1500 and t=2000 must NOT cancel or push back the 2520 deadline
  now = 1500;
  ops.push(1500);
  scheduler.schedule(1500);
  now = 2000;
  ops.push(2000);
  scheduler.schedule(2000);
  expect(scheduled).toHaveLength(1);
  expect(scheduled[0].cancelled).toBe(false);
  expect(scheduler.activeDeadlineMs()).toBe(2520);

  // Firing at t=2520 expires all ops based on oldest op (t=1000)
  now = 2520;
  scheduled[0].fn();
  expect(ops).toHaveLength(0);
  expect(expiredRenders).toBe(1);
  expect(scheduler.activeDeadlineMs()).toBeNull();

  // Partial confirm case: oldest op expires/confirms early while newer op (t=3400) remains
  now = 3000;
  ops.push(3000, 3400);
  scheduler.schedule(3000);
  expect(scheduled).toHaveLength(2);
  expect(scheduled[1].deadlineMs).toBe(4520);

  // Simulate op at 3000 confirmed by server at t=3600, leaving op at 3400
  ops.shift();
  // Timer fires at t=4520: op at 3400 is not expired yet (4520 - 3400 = 1120 <= 1500),
  // so scheduler schedules ONLY the remaining ~400ms (380 + 20) instead of another full 1550ms!
  now = 4520;
  scheduled[1].fn();
  expect(ops).toEqual([3400]);
  expect(scheduled).toHaveLength(3);
  expect(scheduled[2].delayMs).toBe(400);
  expect(scheduled[2].deadlineMs).toBe(4920);
});

test('local echo continuous typing expires oldest prediction without resetting timer', async ({
  page,
}) => {
  const daemon = await startDaemon({
    initialContent: 'seed\n',
  });
  // ~2400ms RTT gives plenty of headroom past oldest-op 1520ms expiry even with continuous typing up to t=1000ms
  const proxy = await startWsDelayProxy(daemon.url, 1200);

  try {
    await openEditor(page, proxy.url, {
      width: 1024,
      height: 700,
      expectedText: 'seed',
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

    const t0 = performance.now();
    await page.keyboard.type('a', { delay: 0 });
    await page.waitForFunction(
      () =>
        window.__webnvim?.getRowText(0).trimEnd() === 'seeda' &&
        window.__webnvim.pendingPredictionCount() === 1,
      undefined,
      { timeout: 150 },
    );

    await page.waitForTimeout(450);
    await page.keyboard.type('b', { delay: 0 });
    await page.waitForTimeout(450);
    await page.keyboard.type('c', { delay: 0 });

    await page.waitForFunction(
      () =>
        window.__webnvim?.getRowText(0).trimEnd() === 'seedabc' &&
        window.__webnvim.pendingPredictionCount() === 3,
      undefined,
      { timeout: 150 },
    );

    // Oldest op ('a' at t0) must expire at ~1520ms from t0 (under 1850ms), NOT t0 + 900 + 1550 = 2450ms!
    await page.waitForFunction(
      () =>
        window.__webnvim?.pendingPredictionCount() === 0 &&
        window.__webnvim.getRowText(0).trimEnd() === 'seed',
      undefined,
      { timeout: 1850 - Math.min(1200, Math.round(performance.now() - t0)) },
    );
    const expiredAtMs = performance.now() - t0;
    expect(expiredAtMs).toBeLessThan(1900);

    // Delayed server redraw eventually arrives and commits 'seedabc'
    await waitForCanvasText(page, 'seedabc', { row: 0 });
  } finally {
    await proxy.stop();
    await daemon.stop();
  }
});
