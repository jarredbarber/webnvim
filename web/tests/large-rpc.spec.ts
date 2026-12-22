import { decode as decodeMsgpack, encode as encodeMsgpack } from '@msgpack/msgpack';
import { test, expect } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  MockRpcTransport,
  MockWorker,
  openEditor,
  runNvimCommand,
  runNvimLua,
  startDaemon,
  waitForAnimationsSettled,
  waitForCanvasText,
} from './helpers';
import { RPC_RESPONSE, RpcClient, WorkerTransport } from '../src/net';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');

function drainRingBytes(ringState: Int32Array, ringData: Uint8Array, cap: number, maxBytes = cap): number[] {
  const head = Atomics.load(ringState, 0);
  let tail = Atomics.load(ringState, 1);
  const out: number[] = [];
  while (tail !== head && out.length < maxBytes) {
    out.push(ringData[tail]);
    tail = (tail + 1) % cap;
  }
  Atomics.store(ringState, 1, tail);
  Atomics.notify(ringState, 1);
  return out;
}

test('WorkerTransport streams oversized messages and queued follow-up messages in strict FIFO order', async () => {
  const workers: MockWorker[] = [];
  const errors: string[] = [];
  const cap = 16;

  const transport = new WorkerTransport({
    ringCapacity: cap,
    maxQueuedBytes: 1024,
    drainPollIntervalMs: 1,
    workerUrl: '/nvim-worker.js',
    wasmBaseUrl: '/nvim-wasm/',
    createWorker: () => {
      const w = new MockWorker();
      workers.push(w);
      return w;
    },
  });
  transport.onError((msg) => errors.push(msg));

  transport.connect();
  const w = workers[0];
  const initMsg = w.posted[0] as { sab: SharedArrayBuffer; cap: number };
  const sharedMem = new SharedArrayBuffer(4 * (1 + 256 + 256));
  w.emitMessage({ type: 'shared-info', memory: sharedMem, statePtr: 0, stdinFd: 9 });
  w.emitMessage({ type: 'ready' });

  const ringState = new Int32Array(initMsg.sab, 0, 3);
  const ringData = new Uint8Array(initMsg.sab, 12, cap);

  // Start tail near wrap-around boundary to exercise ring wrap on chunked drain
  Atomics.store(ringState, 0, 11);
  Atomics.store(ringState, 1, 11);

  const msg1 = Uint8Array.from({ length: 64 }, (_, i) => (i + 1) & 0xff);
  const msg2 = Uint8Array.from({ length: 10 }, (_, i) => (200 + i) & 0xff);
  const msg3 = Uint8Array.from({ length: 25 }, (_, i) => (100 + i) & 0xff);

  // Send oversized msg1 (64 bytes > cap-1=15), followed immediately by msg2 and msg3
  expect(transport.send(msg1)).toBe(true);
  // Mutating caller's buffer after send() must not corrupt queued bytes
  msg1.fill(0);

  expect(transport.send(msg2)).toBe(true);
  expect(transport.send(msg3)).toBe(true);
  expect(errors).toEqual([]);

  const received: number[] = [];
  const expected = [
    ...Array.from({ length: 64 }, (_, i) => (i + 1) & 0xff),
    ...Array.from({ length: 10 }, (_, i) => (200 + i) & 0xff),
    ...Array.from({ length: 25 }, (_, i) => (100 + i) & 0xff),
  ];

  // Drain in small irregular chunks without Atomics.notify on the first few reads
  const deadline = Date.now() + 2000;
  while (received.length < expected.length && Date.now() < deadline) {
    const head = Atomics.load(ringState, 0);
    let tail = Atomics.load(ringState, 1);
    let count = 0;
    while (tail !== head && count < 7) {
      received.push(ringData[tail]);
      tail = (tail + 1) % cap;
      count += 1;
    }
    if (count > 0) {
      Atomics.store(ringState, 1, tail);
      if (received.length % 2 === 0) {
        Atomics.notify(ringState, 1);
      }
    }
    await new Promise((r) => setTimeout(r, 2));
  }

  expect(received).toEqual(expected);
  expect(errors).toEqual([]);

  transport.close();
});

test('WorkerTransport rejects messages exceeding maxQueuedBytes without writing partial bytes', () => {
  const workers: MockWorker[] = [];
  const errors: string[] = [];
  const cap = 16;

  const transport = new WorkerTransport({
    ringCapacity: cap,
    maxQueuedBytes: 20,
    createWorker: () => {
      const w = new MockWorker();
      workers.push(w);
      return w;
    },
  });
  transport.onError((msg) => errors.push(msg));

  transport.connect();
  const w = workers[0];
  const initMsg = w.posted[0] as { sab: SharedArrayBuffer };
  w.emitMessage({ type: 'ready' });

  const ringState = new Int32Array(initMsg.sab, 0, 3);

  // Fill 10 bytes in ring (free = 5)
  expect(transport.send(new Uint8Array(10))).toBe(true);
  const headBefore = Atomics.load(ringState, 0);
  expect(headBefore).toBe(10);

  // 25-byte payload needs queuing and exceeds maxQueuedBytes (20) -> rejected cleanly with zero bytes written
  expect(transport.send(new Uint8Array(25))).toBe(false);
  expect(Atomics.load(ringState, 0)).toBe(headBefore);
  expect(errors).toHaveLength(1);

  transport.close();
});

test('WorkerTransport.close() while large message is pending cancels drain timers and stops posting', async () => {
  const workers: MockWorker[] = [];
  const errors: string[] = [];
  const cap = 16;

  const transport = new WorkerTransport({
    ringCapacity: cap,
    maxQueuedBytes: 1024,
    drainPollIntervalMs: 5,
    createWorker: () => {
      const w = new MockWorker();
      workers.push(w);
      return w;
    },
  });
  transport.onError((msg) => errors.push(msg));

  transport.connect();
  const w = workers[0];
  const initMsg = w.posted[0] as { sab: SharedArrayBuffer };
  w.emitMessage({ type: 'ready' });

  const ringState = new Int32Array(initMsg.sab, 0, 3);
  const ringData = new Uint8Array(initMsg.sab, 12, cap);

  expect(transport.send(new Uint8Array(200).fill(0xab))).toBe(true);
  const postedCountAtClose = w.posted.length;

  transport.close();
  expect(w.terminated).toBe(true);
  expect(Atomics.load(ringState, 2)).toBe(1);

  // Even if consumer drains ring after close(), no further writes or worker posts occur
  const drained = drainRingBytes(ringState, ringData, cap);
  expect(drained.length).toBe(15);
  await new Promise((r) => setTimeout(r, 30));
  expect(Atomics.load(ringState, 0)).toBe(15);
  expect(w.posted.length).toBe(postedCountAtClose + 1); // only the shutdown message
  expect(errors).toEqual([]);
});

test('RpcClient sends [1, msgid, error, null] fallback when reply delivery or handler fails', async () => {
  const mockTransport = new MockRpcTransport();
  const errors: string[] = [];

  const rpc = new RpcClient({
    transport: mockTransport,
    onError: (msg) => errors.push(msg),
    onRequest: (_msgid, method, _params, reply) => {
      if (method === 'sync_throw') {
        throw new Error('handler exploded');
      }
      if (method === 'unencodable_reply') {
        reply(null, { bad: BigInt(1) });
        return;
      }
      if (method === 'oversized_reply') {
        mockTransport.rejectNextSend = true;
        reply(null, [['huge-payload'], 'v']);
        return;
      }
      if (method === 'async_fail_reply') {
        reply(null, [['queued-then-failed'], 'v']);
      }
    },
  });

  rpc.connect();
  mockTransport.emitReady();

  // 1. Synchronous handler throw sends [1, msgid, error, null]
  mockTransport.emitBytes(encodeMsgpack([0, 10, 'sync_throw', []]));
  expect(mockTransport.sent).toHaveLength(1);
  expect(decodeMsgpack(mockTransport.sent[0])).toEqual([RPC_RESPONSE, 10, 'handler exploded', null]);

  // 2. Unencodable reply sends small fallback [1, msgid, error, null]
  mockTransport.emitBytes(encodeMsgpack([0, 11, 'unencodable_reply', []]));
  expect(mockTransport.sent).toHaveLength(2);
  const resp11 = decodeMsgpack(mockTransport.sent[1]) as unknown[];
  expect(resp11[0]).toBe(RPC_RESPONSE);
  expect(resp11[1]).toBe(11);
  expect(typeof resp11[2]).toBe('string');
  expect(resp11[3]).toBeNull();

  // 3. Synchronous transport.send failure sends small fallback [1, msgid, error, null]
  mockTransport.emitBytes(encodeMsgpack([0, 12, 'oversized_reply', []]));
  expect(mockTransport.sent).toHaveLength(3);
  const resp12 = decodeMsgpack(mockTransport.sent[2]) as unknown[];
  expect(resp12[0]).toBe(RPC_RESPONSE);
  expect(resp12[1]).toBe(12);
  expect(String(resp12[2])).toContain('Failed to deliver RPC response');
  expect(resp12[3]).toBeNull();

  // 4. Asynchronous delivery failure while open sends fallback [1, msgid, error, null]
  mockTransport.emitBytes(encodeMsgpack([0, 13, 'async_fail_reply', []]));
  expect(mockTransport.sent).toHaveLength(4);
  expect(mockTransport.lastOnFailure).not.toBeNull();
  mockTransport.lastOnFailure!(new Error('async drain failed'));
  expect(mockTransport.sent).toHaveLength(5);
  expect(decodeMsgpack(mockTransport.sent[4])).toEqual([RPC_RESPONSE, 13, 'async drain failed', null]);

  // 5. Stale generation async failure after reconnect does NOT send into new session
  mockTransport.lastOnFailure = null;
  mockTransport.emitBytes(encodeMsgpack([0, 14, 'async_fail_reply', []]));
  const staleFailure = mockTransport.lastOnFailure!;
  mockTransport.emitExit(0);
  mockTransport.emitReady();
  const countAfterRestart = mockTransport.sent.length;
  staleFailure(new Error('stale failure'));
  expect(mockTransport.sent).toHaveLength(countAfterRestart);

  expect(errors.length).toBeGreaterThanOrEqual(3);
  rpc.close();
});

test('WorkerTransport does not reset drainTimeoutMs stall clock on follow-up send() when outboundQueue is non-empty', async () => {
  const workers: MockWorker[] = [];
  const errors: string[] = [];
  const followUpFailures: Error[] = [];

  const transport = new WorkerTransport({
    ringCapacity: 16,
    maxQueuedBytes: 1024,
    drainPollIntervalMs: 5,
    drainTimeoutMs: 40,
    createWorker: () => {
      const w = new MockWorker();
      workers.push(w);
      return w;
    },
  });
  transport.onError((msg) => errors.push(msg));

  transport.connect();
  workers[0].emitMessage({ type: 'ready' });

  // Stalled oversized message populates outboundQueue (15 bytes written, 85 remaining)
  expect(transport.send(new Uint8Array(100).fill(0x5a))).toBe(true);

  // Send periodic small follow-up messages faster than drainTimeoutMs (every 10ms < 40ms)
  const sender = setInterval(() => {
    if (transport.isOpen()) {
      transport.send(new Uint8Array([1, 2, 3, 4]), (err) => followUpFailures.push(err));
    }
  }, 10);

  try {
    await expect.poll(() => errors.length, { timeout: 250 }).toBe(1);
    expect(errors[0]).toContain('drain timed out');
    expect(transport.isOpen()).toBe(false);
    expect(followUpFailures.length).toBeGreaterThanOrEqual(1);
  } finally {
    clearInterval(sender);
    transport.close();
  }
});

test('WorkerTransport partial-frame drain timeout (offset > 0) closes transport, stops writes, and fails queued entries', async () => {
  const workers: MockWorker[] = [];
  const errors: string[] = [];
  const headFailures: Error[] = [];
  const queuedFailures: Error[] = [];
  const cap = 16;

  const transport = new WorkerTransport({
    ringCapacity: cap,
    maxQueuedBytes: 1024,
    drainPollIntervalMs: 2,
    drainTimeoutMs: 25,
    createWorker: () => {
      const w = new MockWorker();
      workers.push(w);
      return w;
    },
  });
  transport.onError((msg) => errors.push(msg));

  const rpc = new RpcClient({ transport });
  rpc.connect();
  const w = workers[0];
  const initMsg = w.posted[0] as { sab: SharedArrayBuffer };
  w.emitMessage({ type: 'ready' });

  const ringState = new Int32Array(initMsg.sab, 0, 3);
  const ringData = new Uint8Array(initMsg.sab, 12, cap);

  // Head entry writes 15 bytes (offset = 15 > 0) and stalls; second entry stays queued at offset = 0
  expect(transport.send(new Uint8Array(100).fill(0x5a), (err) => headFailures.push(err))).toBe(true);
  expect(transport.send(new Uint8Array(10).fill(0x6b), (err) => queuedFailures.push(err))).toBe(true);
  expect(Atomics.load(ringState, 0)).toBe(15);

  await expect.poll(() => errors.length, { timeout: 1000 }).toBe(1);
  expect(errors[0]).toContain('drain timed out');
  expect(transport.isOpen()).toBe(false);
  expect(rpc.isOpen()).toBe(false);
  expect(Atomics.load(ringState, 2)).toBe(1);
  expect(w.terminated).toBe(true);
  expect(w.posted).toContainEqual({ type: 'shutdown' });
  expect(headFailures).toHaveLength(1);
  expect(headFailures[0].message).toContain('drain timed out');
  expect(queuedFailures).toHaveLength(1);
  expect(queuedFailures[0].message).toContain('drain timed out');

  // Subsequent writes are rejected so truncated framing cannot be appended
  expect(transport.send(new Uint8Array([0x01, 0x02, 0x03]))).toBe(false);
  await expect(rpc.sendRequest('nvim_eval', ['1'])).rejects.toThrow('Worker transport is not open');

  // Even if consumer drains the partial bytes later, no further ring writes or worker posts happen
  const postedAtTimeout = w.posted.length;
  const drained = drainRingBytes(ringState, ringData, cap);
  expect(drained).toHaveLength(15);
  await new Promise((r) => setTimeout(r, 20));
  expect(Atomics.load(ringState, 0)).toBe(15);
  expect(w.posted.length).toBe(postedAtTimeout);

  rpc.close();
});

test('WorkerTransport zero-offset drain timeout (offset === 0) drops queued entries, invokes onFailure, and stays open', async () => {
  const workers: MockWorker[] = [];
  const errors: string[] = [];
  const queuedFailures: Error[] = [];
  const cap = 16;

  const transport = new WorkerTransport({
    ringCapacity: cap,
    maxQueuedBytes: 1024,
    drainPollIntervalMs: 2,
    drainTimeoutMs: 25,
    createWorker: () => {
      const w = new MockWorker();
      workers.push(w);
      return w;
    },
  });
  transport.onError((msg) => errors.push(msg));

  transport.connect();
  const w = workers[0];
  const initMsg = w.posted[0] as { sab: SharedArrayBuffer };
  w.emitMessage({ type: 'ready' });

  const ringState = new Int32Array(initMsg.sab, 0, 3);
  const ringData = new Uint8Array(initMsg.sab, 12, cap);

  // Fill ring completely (free = 0) with a complete 15-byte frame
  expect(transport.send(new Uint8Array(15).fill(0x11))).toBe(true);
  expect(Atomics.load(ringState, 0)).toBe(15);

  // Next frame cannot write any bytes, so it stays queued at offset === 0
  expect(transport.send(new Uint8Array(8).fill(0x22), (err) => queuedFailures.push(err))).toBe(true);

  await expect.poll(() => errors.length, { timeout: 1000 }).toBe(1);
  expect(errors[0]).toContain('drain timed out');
  expect(queuedFailures).toHaveLength(1);
  expect(queuedFailures[0].message).toContain('drain timed out');
  expect(transport.isOpen()).toBe(true);
  expect(w.terminated).toBe(false);
  expect(Atomics.load(ringState, 2)).toBe(0);

  // Once consumer drains the ring, subsequent small frames still succeed cleanly
  expect(drainRingBytes(ringState, ringData, cap)).toEqual(Array(15).fill(0x11));
  expect(transport.send(new Uint8Array([0x33, 0x44, 0x55]))).toBe(true);
  expect(drainRingBytes(ringState, ringData, cap)).toEqual([0x33, 0x44, 0x55]);

  transport.close();
});

test('WorkerTransport worker exited event clears pending outbound queue without leaked timers', async () => {
  const workers: MockWorker[] = [];
  const cap = 16;

  const transport = new WorkerTransport({
    ringCapacity: cap,
    maxQueuedBytes: 1024,
    drainPollIntervalMs: 2,
    drainTimeoutMs: 5000,
    createWorker: () => {
      const w = new MockWorker();
      workers.push(w);
      return w;
    },
  });

  const rpc = new RpcClient({ transport });
  rpc.connect();
  const w = workers[0];
  const initMsg = w.posted[0] as { sab: SharedArrayBuffer };
  w.emitMessage({ type: 'ready' });

  const ringState = new Int32Array(initMsg.sab, 0, 3);
  const ringData = new Uint8Array(initMsg.sab, 12, cap);

  const pendingReq = rpc.sendRequest('nvim_eval', ['1']);
  // Drain the small request first so the oversized message leaves a pending queue entry
  drainRingBytes(ringState, ringData, cap);
  expect(transport.send(new Uint8Array(100).fill(0x7c))).toBe(true);
  const headAtExit = Atomics.load(ringState, 0);
  const postedAtExit = w.posted.length;

  const exitSeen = new Promise<number>((resolve) => transport.onExit(resolve));
  w.emitMessage({ type: 'exited', code: 0 });
  await expect(exitSeen).resolves.toBe(0);
  await expect(pendingReq).rejects.toThrow('exited with code 0');
  expect(transport.isOpen()).toBe(false);

  // Draining ring after exit must not trigger any further queue writes or worker posts
  drainRingBytes(ringState, ringData, cap);
  await new Promise((r) => setTimeout(r, 20));
  expect(Atomics.load(ringState, 0)).toBe(headAtExit);
  expect(w.posted.length).toBe(postedAtExit);

  rpc.close();
});

test('clipboard.lua make_paste_handler surfaces RPC errors visibly via vim.notify without E5108', () => {
  const luaRtp = path.join(REPO_ROOT, 'lua', 'webnvim');
  const script = `
    vim.opt.rtp:prepend(${JSON.stringify(luaRtp)})
    local notified = {}
    local orig_notify = vim.notify
    vim.notify = function(msg, level)
      table.insert(notified, { msg = msg, level = level })
      orig_notify(msg, level)
    end
    local rpc = require('webnvim.rpc')
    rpc.request = function()
      return false, 'clipboard payload exceeded queue limit'
    end
    local clipboard = require('webnvim.clipboard')
    vim.g.clipboard = clipboard.provider()
    local val = vim.fn.getreg('+')
    vim.wait(50, function() return #notified > 0 end)
    assert(val == '', 'expected empty fallback register, got: ' .. tostring(val))
    assert(#notified >= 1, 'expected vim.notify to be called on clipboard rpc failure')
    assert(notified[1].level == vim.log.levels.ERROR, 'expected ERROR log level')
    assert(tostring(notified[1].msg):find('clipboard payload exceeded queue limit', 1, true), 'expected error text in notification: ' .. tostring(notified[1].msg))
    io.stdout:write('LUA_CLIPBOARD_ERROR_OK\\n')
  `;
  const res = spawnSync(
    'nvim',
    ['--clean', '--headless', '-u', 'NONE', '-c', `lua ${script.replace(/\n/g, ' ')}`, '-c', 'qa!'],
    { encoding: 'utf8' },
  );
  expect(res.status).toBe(0);
  const combined = `${res.stdout}\n${res.stderr}`;
  expect(combined).toContain('LUA_CLIPBOARD_ERROR_OK');
  expect(combined).not.toContain('E5108');
});

test('E2E: "+p with >= 1 MB clipboard text inserts all content and editor stays responsive', async ({
  page,
}) => {
  const daemon = await startDaemon();

  // Build >= 1 MB (1,048,576+ bytes) multi-line clipboard payload with start/middle/end sentinels
  const line = '0123456789abcdef_webnvim_large_paste_line_payload_0123456789abcd'; // 64 bytes
  const lineCount = 16500; // 16500 * 65 = 1,072,500 bytes (> 1 MB)
  const middleIdx = Math.floor(lineCount / 2);
  const lines: string[] = [];
  for (let i = 0; i < lineCount; i += 1) {
    if (i === 0) {
      lines.push('START_LARGE_PASTE_SENTINEL');
    } else if (i === middleIdx) {
      lines.push('MIDDLE_LARGE_PASTE_SENTINEL');
    } else if (i === lineCount - 1) {
      lines.push('END_LARGE_PASTE_SENTINEL');
    } else {
      lines.push(`${String(i).padStart(5, '0')}_${line}`);
    }
  }
  const bigClipboardText = `${lines.join('\n')}\n`;
  expect(Buffer.byteLength(bigClipboardText, 'utf8')).toBeGreaterThan(1024 * 1024);

  await page.addInitScript((text) => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async () => {},
        readText: async () => text,
      },
    });
  }, bigClipboardText);

  try {
    await openEditor(page, daemon.url, {
      width: 1024,
      height: 700,
      expectedText: 'hello world',
      expectedRow: 0,
    });

    // Clear initial line and paste >= 1 MB from + register via "+p
    await page.keyboard.type('dd', { delay: 10 });
    await page.keyboard.type('"+p', { delay: 20 });

    // Wait for Neovim to complete the paste and report full buffer line count via :lua
    await expect
      .poll(
        async () => {
          await runNvimLua(
            page,
            `vim.g._paste_count = vim.api.nvim_buf_line_count(0)`,
          );
          await runNvimCommand(page, `:echo 'LINES=' . g:_paste_count`);
          return page.evaluate(() => {
            const w = window.__webnvim;
            if (!w) return '';
            for (let r = 0; r < w.rows(); r += 1) {
              const t = w.getRowText(r);
              if (t.includes('LINES=')) return t;
            }
            return '';
          });
        },
        { timeout: 15_000, intervals: [500] },
      )
      .toContain(`LINES=${lineCount + 1}`);

    // Verify responsiveness after >= 1 MB paste: jump to end, append sentinel, and save with :w
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');
    await page.keyboard.press('G');
    await page.keyboard.type('oRESPONSIVE_AFTER_1MB_PASTE', { delay: 10 });
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');
    await runNvimCommand(page, ':w');

    await expect
      .poll(
        () => {
          try {
            return fs.readFileSync(daemon.targetFile, 'utf8').includes('RESPONSIVE_AFTER_1MB_PASTE');
          } catch {
            return false;
          }
        },
        { timeout: 10_000 },
      )
      .toBe(true);

    const saved = fs.readFileSync(daemon.targetFile, 'utf8');
    expect(Buffer.byteLength(saved, 'utf8')).toBeGreaterThan(1024 * 1024);
    expect(saved).toContain('START_LARGE_PASTE_SENTINEL');
    expect(saved).toContain('MIDDLE_LARGE_PASTE_SENTINEL');
    expect(saved).toContain('END_LARGE_PASTE_SENTINEL');
    expect(saved).toContain('RESPONSIVE_AFTER_1MB_PASTE');

    await waitForAnimationsSettled(page);
    await waitForCanvasText(page, 'RESPONSIVE_AFTER_1MB_PASTE');

    // Non-destructive beforeunload does not prompt or tear down after :w; pagehide triggers clean teardown
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    const beforeUnloadPrevented = await page.evaluate(() => {
      const ev = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(ev);
      return ev.defaultPrevented;
    });
    expect(beforeUnloadPrevented).toBe(false);
    expect(await page.evaluate(() => window.__webnvim?.isConnected())).toBe(true);

    await page.evaluate(() => {
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(await page.evaluate(() => window.__webnvim === undefined)).toBe(true);
    expect(pageErrors).toEqual([]);
  } finally {
    await daemon.stop();
  }
});

test('E2E: "+p with oversized (>16 MB) clipboard surfaces RPC error without hanging Neovim', async ({
  page,
}) => {
  const daemon = await startDaemon();
  const oversizedText = 'X'.repeat(17 * 1024 * 1024);

  await page.addInitScript((text) => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async () => {},
        readText: async () => text,
      },
    });
  }, oversizedText);

  try {
    await openEditor(page, daemon.url, {
      width: 1024,
      height: 700,
      expectedText: 'hello world',
      expectedRow: 0,
    });

    await page.keyboard.type('"+p', { delay: 20 });

    // Neovim receives the RPC error response instead of hanging and surfaces it in :messages
    await waitForCanvasText(page, 'webnvim clipboard paste failed (+)', { timeout: 15_000 });
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');

    await runNvimCommand(page, ':messages');
    await waitForCanvasText(page, 'Failed to deliver RPC response');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');

    // Editor still responds normally after the failed oversized paste
    await page.keyboard.type('oSTILL_ALIVE', { delay: 10 });
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');
    await waitForCanvasText(page, 'STILL_ALIVE');
  } finally {
    await daemon.stop();
  }
});
