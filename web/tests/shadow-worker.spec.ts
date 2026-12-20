import { decode, encode } from '@msgpack/msgpack';
import { expect, test } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  REDRAW_METHOD,
  RPC_NOTIFICATION,
  RPC_REQUEST,
  RPC_RESPONSE,
} from '../src/net/protocol';
import {
  MsgpackRpcStream,
  SabStdinChannel,
  ShadowWasiShim,
  VfsMount,
  encodeRpcNotification,
  encodeRpcRequest,
  gunzipBytes,
  parseTar,
} from '../src/shadow';
import type * as ShadowModule from '../src/shadow';

const WEB_DIR = path.resolve(import.meta.dirname, '..');
const VENDOR_DIR = path.join(WEB_DIR, 'public', 'vendor', 'nvim-wasm');

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('failed to allocate free port')));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
    srv.on('error', reject);
  });
}

async function startViteServer(): Promise<{ url: string; stop: () => Promise<void> }> {
  const port = await getFreePort();
  const viteBin = path.join(WEB_DIR, 'node_modules', '.bin', 'vite');
  const child: ChildProcess = spawn(
    viteBin,
    ['--host', '127.0.0.1', '--port', String(port), '--strictPort'],
    {
      cwd: WEB_DIR,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env },
    },
  );

  const url = `http://127.0.0.1:${port}`;
  await new Promise<void>((resolve, reject) => {
    let logs = '';
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for Vite dev server on ${url}. Logs:\n${logs}`));
    }, 15_000);

    const onData = (chunk: Buffer): void => {
      logs += chunk.toString('utf8');
      const clean = logs.replace(/\x1b\[[0-9;]*m/g, '');
      if (clean.includes(`http://127.0.0.1:${port}`)) {
        clearTimeout(timer);
        resolve();
      }
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Vite exited early (${code}). Logs:\n${logs}`));
    });
  });

  return {
    url,
    stop: async () => {
      child.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
        setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, 2000);
      });
    },
  };
}

test('MsgpackRpcStream decodes split chunks, coalesced frames, responses, requests, and redraw notifications', () => {
  const responses: Array<{ msgid: number; error: unknown; result: unknown }> = [];
  const notifications: Array<{ method: string; params: unknown[] }> = [];
  const requests: Array<{ msgid: number; method: string; params: unknown[] }> = [];
  const redrawFrames: Uint8Array[] = [];

  const stream = new MsgpackRpcStream({
    onResponse: (msgid, error, result) => responses.push({ msgid, error, result }),
    onNotification: (method, params) => notifications.push({ method, params }),
    onRequest: (msgid, method, params) => requests.push({ msgid, method, params }),
    onRedrawFrame: (raw) => redrawFrames.push(raw.slice()),
  });

  const respBytes = encode([RPC_RESPONSE, 7, null, { ok: true }]);
  const redrawBytes = encode([
    RPC_NOTIFICATION,
    REDRAW_METHOD,
    [['grid_line', 1, 0, 0, [['h'], ['i']]]],
  ]);
  const reqBytes = encode([RPC_REQUEST, 42, 'webnvim_ping', ['hello', 123]]);
  const otherNotifBytes = encode([RPC_NOTIFICATION, 'nvim_buf_lines_event', [1, 2]]);

  // Concatenate all frames and feed 1-byte and odd-sized chunks
  const combined = new Uint8Array(
    respBytes.length + redrawBytes.length + reqBytes.length + otherNotifBytes.length,
  );
  let off = 0;
  for (const part of [respBytes, redrawBytes, reqBytes, otherNotifBytes]) {
    combined.set(part, off);
    off += part.length;
  }

  for (let i = 0; i < combined.length; i += 3) {
    stream.push(combined.subarray(i, Math.min(combined.length, i + 3)));
  }

  expect(responses).toEqual([{ msgid: 7, error: null, result: { ok: true } }]);
  expect(redrawFrames).toHaveLength(1);
  expect(decode(redrawFrames[0])).toEqual([
    RPC_NOTIFICATION,
    REDRAW_METHOD,
    [['grid_line', 1, 0, 0, [['h'], ['i']]]],
  ]);
  expect(notifications).toEqual([{ method: 'nvim_buf_lines_event', params: [1, 2] }]);
  expect(requests).toEqual([{ msgid: 42, method: 'webnvim_ping', params: ['hello', 123] }]);

  const encodedReq = encodeRpcRequest(99, 'nvim_ui_attach', [80, 24, { rgb: true }]);
  expect(decode(encodedReq)).toEqual([
    RPC_REQUEST,
    99,
    'nvim_ui_attach',
    [80, 24, { rgb: true }],
  ]);
  const encodedNotif = encodeRpcNotification('nvim_input', ['ihello']);
  expect(decode(encodedNotif)).toEqual([RPC_NOTIFICATION, 'nvim_input', ['ihello']]);
});

test('parseTar, gunzipBytes, and VfsMount extract real nvim-runtime-min.tar.gz and support file/dir operations', async () => {
  const tarGzPath = path.join(VENDOR_DIR, 'nvim-runtime-min.tar.gz');
  expect(fs.existsSync(tarGzPath)).toBe(true);
  const gzBytes = new Uint8Array(fs.readFileSync(tarGzPath));
  const tarBytes = await gunzipBytes(gzBytes);
  expect(tarBytes.byteLength).toBe(zlib.gunzipSync(gzBytes).byteLength);
  const entries = parseTar(tarBytes);
  expect(entries.length).toBeGreaterThan(50);

  const vfs = new VfsMount();
  vfs.mkdirp('/nvim');
  vfs.mkdirp('/tmp');
  vfs.mountTar('/nvim', entries);

  const defaultsStat = vfs.stat('/nvim/runtime/lua/vim/_core/defaults.lua');
  expect(defaultsStat?.type).toBe('file');
  expect(defaultsStat?.size).toBeGreaterThan(0);

  const runtimeDir = vfs.readdir('/nvim/runtime');
  expect(runtimeDir.some((e) => e.name === 'lua' && e.type === 'dir')).toBe(true);

  vfs.writeFile('/tmp/test.txt', new TextEncoder().encode('alpha\nbeta\n'));
  expect(new TextDecoder().decode(vfs.readFile('/tmp/test.txt'))).toBe('alpha\nbeta\n');
  vfs.rename('/tmp/test.txt', '/tmp/renamed.txt');
  expect(vfs.stat('/tmp/test.txt')).toBeNull();
  expect(vfs.stat('/tmp/renamed.txt')?.type).toBe('file');
  vfs.unlink('/tmp/renamed.txt');
  expect(vfs.stat('/tmp/renamed.txt')).toBeNull();

  // Verify SabStdinChannel wrap-around and EOF semantics
  const ring = new SabStdinChannel(16);
  expect(ring.push(new TextEncoder().encode('0123456789'))).toBe(10);
  expect(new TextDecoder().decode(ring.read(6)!)).toBe('012345');
  expect(ring.push(new TextEncoder().encode('ABCDEFGH'))).toBe(8);
  expect(new TextDecoder().decode(ring.read(32)!)).toBe('6789ABCDEFGH');
  expect(ring.read(4)).toEqual(new Uint8Array(0));
  ring.close();
  expect(ring.read(4)).toBeNull();
});

test('ShadowWasiShim handles preopens, args/env, stdout/stderr, stdin ring, VFS fd ops, and poll_oneoff', () => {
  const vfs = new VfsMount();
  vfs.mkdirp('/nvim/runtime');
  vfs.mkdirp('/tmp');
  vfs.writeFile('/nvim/runtime/hello.txt', new TextEncoder().encode('hello-wasi'));

  const stdoutChunks: Uint8Array[] = [];
  const stderrChunks: Uint8Array[] = [];
  const stdin = new SabStdinChannel(4096);

  const shim = new ShadowWasiShim({
    vfs,
    preopens: ['/nvim', '/tmp'],
    args: ['nvim', '--embed', '-u', 'NORC'],
    env: { VIMRUNTIME: '/nvim/runtime', HOME: '/nvim/home' },
    stdin,
    onStdout: (chunk) => stdoutChunks.push(chunk.slice()),
    onStderr: (chunk) => stderrChunks.push(chunk.slice()),
  });

  const memory = new WebAssembly.Memory({ initial: 4 });
  shim.bindMemory(memory);

  const view = new DataView(memory.buffer);
  const u8 = new Uint8Array(memory.buffer);
  const wasi = shim.imports.wasi_snapshot_preview1;

  // args_sizes_get & args_get
  expect(wasi.args_sizes_get(0, 4)).toBe(0);
  const argc = view.getUint32(0, true);
  const argvBufSize = view.getUint32(4, true);
  expect(argc).toBe(4);
  expect(argvBufSize).toBeGreaterThan(10);
  expect(wasi.args_get(16, 64)).toBe(0);

  // fd_prestat_get for fd 3 (/nvim) and fd 4 (/tmp)
  expect(wasi.fd_prestat_get(3, 256)).toBe(0);
  const prestatTag = view.getUint8(256);
  const nameLen = view.getUint32(260, true);
  expect(prestatTag).toBe(0);
  expect(wasi.fd_prestat_dir_name(3, 272, nameLen)).toBe(0);
  expect(new TextDecoder().decode(u8.subarray(272, 272 + nameLen))).toBe('/nvim');

  // fd_write to stdout (fd 1)
  const msg = new TextEncoder().encode('out-msg');
  u8.set(msg, 512);
  view.setUint32(500, 512, true);
  view.setUint32(504, msg.length, true);
  expect(wasi.fd_write(1, 500, 1, 508)).toBe(0);
  expect(view.getUint32(508, true)).toBe(msg.length);
  expect(new TextDecoder().decode(stdoutChunks[0])).toBe('out-msg');

  // path_open & fd_read on /nvim/runtime/hello.txt
  const relPath = new TextEncoder().encode('runtime/hello.txt');
  u8.set(relPath, 600);
  expect(wasi.path_open(3, 0, 600, relPath.length, 0, 0xffffffffn, 0xffffffffn, 0, 640)).toBe(0);
  const openedFd = view.getUint32(640, true);
  expect(openedFd).toBeGreaterThanOrEqual(5);
  view.setUint32(648, 700, true);
  view.setUint32(652, 64, true);
  expect(wasi.fd_read(openedFd, 648, 1, 656)).toBe(0);
  const readBytes = view.getUint32(656, true);
  expect(new TextDecoder().decode(u8.subarray(700, 700 + readBytes))).toBe('hello-wasi');
  expect(wasi.fd_close(openedFd)).toBe(0);

  // stdin push + poll_oneoff + fd_read
  stdin.push(new TextEncoder().encode('rpc-in'));
  // 1 subscription: userdata=11n, tag=1 (FD_READ), fd=0
  const subPtr = 800;
  const evPtr = 900;
  view.setBigUint64(subPtr, 11n, true);
  view.setUint8(subPtr + 8, 1);
  view.setUint32(subPtr + 16, 0, true);
  expect(wasi.poll_oneoff(subPtr, evPtr, 1, 960)).toBe(0);
  expect(view.getUint32(960, true)).toBe(1);
  expect(view.getBigUint64(evPtr, true)).toBe(11n);
  expect(view.getUint16(evPtr + 8, true)).toBe(0);
  expect(view.getUint8(evPtr + 10)).toBe(1);

  view.setUint32(964, 1000, true);
  view.setUint32(968, 32, true);
  expect(wasi.fd_read(0, 964, 1, 972)).toBe(0);
  const stdinRead = view.getUint32(972, true);
  expect(new TextDecoder().decode(u8.subarray(1000, 1000 + stdinRead))).toBe('rpc-in');
});

test('Chromium shadow Web Worker boots real nvim-opt.wasm, attaches UI, edits buffer, and reports latency', async ({
  page,
}) => {
  const server = await startViteServer();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  try {
    await page.route('**/api/**', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }),
    );
    await page.goto(`${server.url}/`);
    const isolated = await page.evaluate(() => window.crossOriginIsolated);
    expect(isolated).toBe(true);

    const result = await page.evaluate(async () => {
      const modPath = '/src/shadow/index.ts';
      const shadowMod = (await import(/* @vite-ignore */ modPath)) as typeof ShadowModule;
      const client = new shadowMod.ShadowWorkerClient();
      const redraws: Array<{ ts: number; bytes: number; events: unknown[] }> = [];
      const stderrLines: string[] = [];

      client.onRedraw((rawBytes: Uint8Array, events: unknown[]) => {
        redraws.push({ ts: performance.now(), bytes: rawBytes.byteLength, events });
      });
      client.onStderr((text: string) => {
        stderrLines.push(text);
      });

      const bootMetrics = await client.start({
        wasmUrl: '/vendor/nvim-wasm/nvim-opt.wasm',
        runtimeTarUrl: '/vendor/nvim-wasm/nvim-runtime-min.tar.gz',
      });

      const attachStarted = performance.now();
      await client.attachUi(80, 24);

      const waitForRedraw = async (minCount: number, timeoutMs = 8000): Promise<void> => {
        const deadline = performance.now() + timeoutMs;
        while (redraws.length < minCount) {
          if (performance.now() > deadline) {
            throw new Error(
              `Timed out waiting for redraw #${minCount}. Got ${redraws.length}. stderr=${stderrLines.join('')}`,
            );
          }
          await new Promise((r) => setTimeout(r, 15));
        }
      };

      await waitForRedraw(1);
      const firstRedrawLatencyMs = redraws[0].ts - attachStarted;

      const beforeEditCount = redraws.length;
      await client.setBufferLines(0, 0, -1, true, ['hello shadow wasm']);
      await client.sendInput('osecond line<Esc>');
      await waitForRedraw(beforeEditCount + 1);

      const lines = (await client.sendRequest('nvim_buf_get_lines', [0, 0, -1, true])) as string[];
      const redrawEventNames = redraws.flatMap((r) =>
        r.events.map((ev) => (Array.isArray(ev) ? String(ev[0]) : '')),
      );
      await client.stop();

      let postStopError = '';
      try {
        await client.sendRequest('nvim_get_mode', []);
      } catch (err) {
        postStopError = err instanceof Error ? err.message : String(err);
      }

      return {
        bootMetrics,
        firstRedrawLatencyMs,
        redrawCount: redraws.length,
        redrawEventNames: [...new Set(redrawEventNames)],
        lines,
        postStopError,
        stderr: stderrLines.join(''),
      };
    });

    console.log('[shadow-worker metrics]', JSON.stringify(result, null, 2));
    expect(pageErrors).toEqual([]);
    expect(result.bootMetrics.totalBootMs).toBeGreaterThan(0);
    expect(result.firstRedrawLatencyMs).toBeGreaterThanOrEqual(0);
    expect(result.redrawCount).toBeGreaterThanOrEqual(2);
    expect(result.redrawEventNames).toContain('grid_line');
    expect(result.redrawEventNames).toContain('flush');
    expect(result.lines).toEqual(['hello shadow wasm', 'second line']);
    expect(result.postStopError).toContain('not running');
  } finally {
    await server.stop();
  }
});
