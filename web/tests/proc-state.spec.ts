import { test, expect } from '@playwright/test';
import {
  PROC_EXIT,
  PROC_FRAME_HEADER_BYTES,
  PROC_PROCESS_EXIT,
  PROC_REVALIDATE_END,
  PROC_RING_HEADER_BYTES,
  PROC_SOCK_FAILED,
  PROC_STARTED,
  PROC_STATE,
} from '../src/net/procFrames';
import { HOSTFS_ERRNO as ERRNO } from '../src/worker/errno';
import { HostFsCache } from '../src/worker/hostFsCache';
import { installProc, type HostRevalidator } from '../src/worker/proc';

/** `proc.ts` without a browser: frames go into the ring as the page would write them. */
const FIRST_PID = 1_000_000;

function setup(revalidator: HostRevalidator | null = null) {
  const sab = new SharedArrayBuffer(PROC_RING_HEADER_BYTES + 4096);
  const head = new Int32Array(sab, 0, 2);
  const ring = new Uint8Array(sab, PROC_RING_HEADER_BYTES);
  const posted: unknown[] = [];
  const push = (type: number, pid: number, body: Uint8Array): void => {
    const at = Atomics.load(head, 0);
    const view = new DataView(ring.buffer, ring.byteOffset);
    view.setUint32(at, body.length, true);
    view.setUint8(at + 4, type);
    view.setUint32(at + 5, pid, true);
    ring.set(body, at + PROC_FRAME_HEADER_BYTES);
    Atomics.store(head, 0, at + PROC_FRAME_HEADER_BYTES + body.length);
  };
  const module = {
    FS: {
      registerDevice() {},
      makedev: () => 0,
      cwd: () => '/work',
      nextfd: () => 3,
      mkdev() {},
      open: () => ({ fd: 3 }),
      unlink() {},
    },
    HEAPU8: { buffer: new ArrayBuffer(4096) },
    ccall: () => 0,
  };
  (globalThis as { postMessage?: unknown }).postMessage = (msg: unknown) => {
    posted.push(msg);
  };
  installProc(module as never, { enabled: true, sab, getRevalidator: () => revalidator });
  const proc = (module as unknown as { webnvimProc: any }).webnvimProc;
  const spawn = (pty: boolean): number =>
    proc.spawn(
      { command: 'sh', args: [], cwd: '/work', env: [], clearEnv: false, pty: pty ? { cols: 80, rows: 24 } : undefined },
      -1,
      -1,
      -1,
    );
  const sock = (module as unknown as { webnvimSock: any }).webnvimSock;
  return { proc, sock, push, spawn, posted };
}

const text = (s: string) => new TextEncoder().encode(s);

test('proc: a terminal process keeps its name and its stops until the exit is taken', () => {
  const { proc, push, spawn } = setup();
  push(PROC_STARTED, FIRST_PID, text('/dev/pts/7'));
  const pid = spawn(true);
  expect(pid).toBe(FIRST_PID);
  expect(proc.ptyName(pid)).toBe('/dev/pts/7');
  expect(proc.takeState(pid)).toBe(0);

  // Each change is kept in order, and Neovim takes each once.
  push(PROC_STATE, pid, Uint8Array.of(1));
  push(PROC_STATE, pid, Uint8Array.of(0));
  push(PROC_STATE, pid, Uint8Array.of(1));
  proc.poll();
  expect([proc.takeState(pid), proc.takeState(pid), proc.takeState(pid), proc.takeState(pid)]).toEqual([1, 2, 1, 0]);

  // The name and the state go with the process.
  const exit = new Uint8Array(8);
  new DataView(exit.buffer).setInt32(0, 3, true);
  push(PROC_EXIT, pid, exit);
  proc.poll();
  expect(proc.takeExit(pid)).toEqual({ code: 3, signal: 0 });
  expect(proc.ptyName(pid)).toBe('');
  push(PROC_STATE, pid, Uint8Array.of(1));
  proc.poll();
  expect(proc.takeState(pid)).toBe(0);
});

test('proc: a process without a terminal has no name and no state', () => {
  const { proc, push, spawn } = setup();
  push(PROC_STARTED, FIRST_PID, new Uint8Array(0));
  const pid = spawn(false);
  push(PROC_STATE, pid, Uint8Array.of(1));
  proc.poll();
  expect(proc.ptyName(pid)).toBe('');
  expect(proc.takeState(pid)).toBe(0);
});

test('sock: a UDP `bind` that fails returns its errno at once', () => {
  const { sock, push } = setup();
  push(PROC_SOCK_FAILED, FIRST_PID, text('{"errno":"EADDRINUSE"}'));
  const fd = sock.socket(2, true);
  const started = Date.now();
  expect(sock.bind(fd, { tcp: { host: '127.0.0.1', port: 1 } })).toBe(-ERRNO.EADDRINUSE);
  expect(Date.now() - started).toBeLessThan(1000);
});

test('proc: command exits withhold until revalidation completes, while unchecked connection-loss exits release immediately and mark stale', () => {
  const cache = new HostFsCache();
  cache.putStat('/work/file.txt', true, { mode: 0o100644, size: 1 });
  const { proc, push, spawn, posted } = setup(cache);

  // 1. Normal exit is withheld until PROC_REVALIDATE_END arrives.
  push(PROC_STARTED, FIRST_PID, new Uint8Array(0));
  const pid1 = spawn(false);
  const exit0 = new Uint8Array(9);
  push(PROC_PROCESS_EXIT, pid1, exit0.subarray(0, 8));
  proc.poll();
  expect(proc.takeExit(pid1)).toBeUndefined();
  const revMsgs = posted.filter((m: any) => m?.op === 'revalidate') as Array<{ id: number }>;
  expect(revMsgs).toHaveLength(1);

  push(PROC_REVALIDATE_END, revMsgs[0].id, Uint8Array.of(1));
  proc.poll();
  expect(proc.takeExit(pid1)).toEqual({ code: 0, signal: 0 });

  // 2. Unchecked exit (connection loss: byte 8 == 1) releases immediately and marks cache stale.
  push(PROC_STARTED, FIRST_PID + 1, new Uint8Array(0));
  const pid2 = spawn(false);
  const uncheckedExit = new Uint8Array(9);
  new DataView(uncheckedExit.buffer).setInt32(4, 9, true);
  uncheckedExit[8] = 1;
  push(PROC_EXIT, pid2, uncheckedExit);
  proc.poll();
  expect(proc.takeExit(pid2)).toEqual({ code: 0, signal: 9 });
  expect(cache.isStale).toBe(true);
});
