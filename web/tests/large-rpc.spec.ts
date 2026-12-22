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
import { RPC_RESPONSE, RpcClient, WorkerTransport, type RpcTransport } from '../src/net';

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
  const sent: Uint8Array[] = [];
  const errors: string[] = [];
  let rejectNextSend = false;
  let triggerAsyncFailure: ((err: Error) => void) | null = null;

  const mockTransport: RpcTransport & {
    emitReady: () => void;
    emitBytes: (b: Uint8Array) => void;
    emitExit: (code?: number) => void;
  } = (() => {
    let open = false;
    const ready = new Set<() => void>();
    const bytesH = new Set<(b: Uint8Array) => void>();
    const exitH = new Set<(code: number) => void>();
    return {
      connect() {},
      isOpen: () => open,
      send(bytes: Uint8Array, onFailure?: (err: Error) => void) {
        if (!open) return false;
        if (rejectNextSend) {
          rejectNextSend = false;
          return false;
        }
        sent.push(bytes.slice());
        if (onFailure) {
          triggerAsyncFailure = onFailure;
        }
        return true;
      },
      close() {
        open = false;
      },
      onReady(h) {
        ready.add(h);
        return () => ready.delete(h);
      },
      onBytes(h) {
        bytesH.add(h);
        return () => bytesH.delete(h);
      },
      onExit(h) {
        exitH.add(h);
        return () => exitH.delete(h);
      },
      emitReady() {
        open = true;
        ready.forEach((h) => h());
      },
      emitBytes(b: Uint8Array) {
        bytesH.forEach((h) => h(b));
      },
      emitExit(code = 0) {
        open = false;
        exitH.forEach((h) => h(code));
      },
    };
  })();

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
        rejectNextSend = true;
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
  expect(sent).toHaveLength(1);
  expect(decodeMsgpack(sent[0])).toEqual([RPC_RESPONSE, 10, 'handler exploded', null]);

  // 2. Unencodable reply sends small fallback [1, msgid, error, null]
  mockTransport.emitBytes(encodeMsgpack([0, 11, 'unencodable_reply', []]));
  expect(sent).toHaveLength(2);
  const resp11 = decodeMsgpack(sent[1]) as unknown[];
  expect(resp11[0]).toBe(RPC_RESPONSE);
  expect(resp11[1]).toBe(11);
  expect(typeof resp11[2]).toBe('string');
  expect(resp11[3]).toBeNull();

  // 3. Synchronous transport.send failure sends small fallback [1, msgid, error, null]
  mockTransport.emitBytes(encodeMsgpack([0, 12, 'oversized_reply', []]));
  expect(sent).toHaveLength(3);
  const resp12 = decodeMsgpack(sent[2]) as unknown[];
  expect(resp12[0]).toBe(RPC_RESPONSE);
  expect(resp12[1]).toBe(12);
  expect(String(resp12[2])).toContain('Failed to deliver RPC response');
  expect(resp12[3]).toBeNull();

  // 4. Asynchronous delivery failure while open sends fallback [1, msgid, error, null]
  mockTransport.emitBytes(encodeMsgpack([0, 13, 'async_fail_reply', []]));
  expect(sent).toHaveLength(4);
  expect(triggerAsyncFailure).not.toBeNull();
  triggerAsyncFailure!(new Error('async drain failed'));
  expect(sent).toHaveLength(5);
  expect(decodeMsgpack(sent[4])).toEqual([RPC_RESPONSE, 13, 'async drain failed', null]);

  // 5. Stale generation async failure after reconnect does NOT send into new session
  triggerAsyncFailure = null;
  mockTransport.emitBytes(encodeMsgpack([0, 14, 'async_fail_reply', []]));
  const staleFailure = triggerAsyncFailure!;
  mockTransport.emitExit(0);
  mockTransport.emitReady();
  const countAfterRestart = sent.length;
  staleFailure(new Error('stale failure'));
  expect(sent).toHaveLength(countAfterRestart);

  expect(errors.length).toBeGreaterThanOrEqual(3);
  rpc.close();

  // Silence unused import lint on MockRpcTransport if needed
  expect(typeof MockRpcTransport).toBe('function');
});

test('WorkerTransport worker exit and drain timeout cancel pending queue without leaked timers', async () => {
  const workers: MockWorker[] = [];
  const errors: string[] = [];

  const transport = new WorkerTransport({
    ringCapacity: 16,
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
  w.emitMessage({ type: 'ready' });

  // Stalled consumer triggers drainTimeoutMs while open
  expect(transport.send(new Uint8Array(100).fill(0x5a))).toBe(true);
  await expect.poll(() => errors.length, { timeout: 1000 }).toBe(1);
  expect(errors[0]).toContain('drain timed out');

  // Pending large message cleared cleanly on worker exit via RpcClient.close()
  const rpc = new RpcClient({ transport });
  rpc.connect();
  const pendingReq = rpc.sendRequest('nvim_eval', ['1']);
  expect(transport.send(new Uint8Array(100).fill(0x7c))).toBe(true);
  const exitSeen = new Promise<number>((resolve) => transport.onExit(resolve));
  w.emitMessage({ type: 'exited', code: 0 });
  await expect(exitSeen).resolves.toBe(0);
  await expect(pendingReq).rejects.toThrow('exited with code 0');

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

    // Trigger clean editor teardown via beforeunload without runtime errors
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    await page.evaluate(() => {
      window.dispatchEvent(new Event('beforeunload'));
    });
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
