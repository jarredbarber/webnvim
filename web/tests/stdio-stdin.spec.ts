import { test, expect } from '@playwright/test';
import { HOSTFS_ERRNO } from '../src/worker/errno';
import {
  STDIN_FD,
  attachModule,
  attachRing,
  installStdinRead,
} from '../src/worker/stdio';

class FakeErrnoError extends Error {
  errno: number;
  constructor(errno: number) {
    super(`errno ${errno}`);
    this.errno = errno;
  }
}

function setup(cap = 16) {
  const sab = new SharedArrayBuffer(12 + cap);
  const state = new Int32Array(sab, 0, 3);
  const ring = new Uint8Array(sab, 12, cap);
  const readableCalls: Array<{ fd: number; unread: number }> = [];

  attachRing(sab, cap);
  attachModule({
    FS: { ErrnoError: FakeErrnoError },
    _uv_browser_set_readable(fd: number, unread: number) {
      readableCalls.push({ fd, unread });
    },
  } as never);

  const stream: {
    stream_ops: {
      read: (
        s: unknown,
        buffer: Uint8Array | Int8Array,
        offset: number,
        length: number,
      ) => number;
    };
  } = {
    stream_ops: {
      read: () => -1,
    },
  };
  installStdinRead(stream);

  const read = (
    buffer: Uint8Array | Int8Array,
    offset: number,
    length: number,
  ): number => stream.stream_ops.read(stream, buffer, offset, length);

  const writeRing = (bytes: Uint8Array): void => {
    let head = Atomics.load(state, 0);
    for (const b of bytes) {
      ring[head] = b;
      head = (head + 1) % cap;
    }
    Atomics.store(state, 0, head);
  };

  return { state, ring, readableCalls, read, writeRing, stream };
}

test('stdin read: rejects streams without stream_ops.read', () => {
  expect(() => installStdinRead(null)).toThrow(/stream_ops\.read/);
  expect(() => installStdinRead({})).toThrow(/stream_ops\.read/);
  expect(() => installStdinRead({ stream_ops: {} })).toThrow(/stream_ops\.read/);
});

test('stdin read: single-span bulk copy calls markReadable once and works with Int8Array offset', () => {
  const { state, readableCalls, read, writeRing } = setup(16);
  writeRing(new Uint8Array([0x41, 0x42, 0x43, 0x80, 0xff]));

  const out = new Int8Array(10);
  const n = read(out, 2, 8);
  expect(n).toBe(5);
  expect(Array.from(new Uint8Array(out.buffer, 2, 5))).toEqual([0x41, 0x42, 0x43, 0x80, 0xff]);
  expect(Atomics.load(state, 1)).toBe(5);
  expect(readableCalls).toEqual([{ fd: STDIN_FD, unread: 0 }]);
});

test('stdin read: wrap-around two-span copy advances tail and notifies', () => {
  const { state, readableCalls, read, writeRing } = setup(16);
  Atomics.store(state, 0, 12);
  Atomics.store(state, 1, 12);
  writeRing(new Uint8Array([1, 2, 3, 4, 5, 6, 7]));

  const origNotify = Atomics.notify;
  const notifies: Array<{ index: number; count?: number }> = [];
  Atomics.notify = ((ta: Int32Array, index: number, count?: number) => {
    if (ta.buffer === state.buffer) notifies.push({ index, count });
    return origNotify(ta, index, count);
  }) as typeof Atomics.notify;

  try {
    const out = new Uint8Array(16);
    const n = read(out, 0, 16);
    expect(n).toBe(7);
    expect(Array.from(out.subarray(0, 7))).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(Atomics.load(state, 1)).toBe(3);
    expect(readableCalls).toEqual([{ fd: STDIN_FD, unread: 0 }]);
    expect(notifies).toContainEqual({ index: 1, count: 1 });
  } finally {
    Atomics.notify = origNotify;
  }
});

test('stdin read: partial read when length < unread leaves remaining unread count', () => {
  const { state, readableCalls, read, writeRing } = setup(16);
  writeRing(new Uint8Array([10, 11, 12, 13, 14, 15]));

  const out = new Uint8Array(4);
  expect(read(out, 0, 4)).toBe(4);
  expect(Array.from(out)).toEqual([10, 11, 12, 13]);
  expect(Atomics.load(state, 1)).toBe(4);
  expect(readableCalls).toEqual([{ fd: STDIN_FD, unread: 2 }]);

  const out2 = new Uint8Array(4);
  expect(read(out2, 0, 4)).toBe(2);
  expect(Array.from(out2.subarray(0, 2))).toEqual([14, 15]);
  expect(Atomics.load(state, 1)).toBe(6);
  expect(readableCalls).toEqual([
    { fd: STDIN_FD, unread: 2 },
    { fd: STDIN_FD, unread: 0 },
  ]);
});

test('stdin read: length <= 0 returns 0 without reading or marking readable', () => {
  const { state, readableCalls, read, writeRing } = setup(16);
  writeRing(new Uint8Array([1, 2, 3]));
  const out = new Uint8Array(4);

  expect(read(out, 0, 0)).toBe(0);
  expect(read(out, 0, -5)).toBe(0);
  expect(Atomics.load(state, 1)).toBe(0);
  expect(readableCalls).toEqual([]);
});

test('stdin read: empty ring throws ErrnoError(EAGAIN) and notifies tail', () => {
  const { state, readableCalls, read } = setup(16);
  const origNotify = Atomics.notify;
  const notifies: Array<{ index: number; count?: number }> = [];
  Atomics.notify = ((ta: Int32Array, index: number, count?: number) => {
    if (ta.buffer === state.buffer) notifies.push({ index, count });
    return origNotify(ta, index, count);
  }) as typeof Atomics.notify;

  try {
    let caught: unknown;
    try {
      read(new Uint8Array(8), 0, 8);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(FakeErrnoError);
    expect((caught as FakeErrnoError).errno).toBe(HOSTFS_ERRNO.EAGAIN);
    expect(readableCalls).toEqual([{ fd: STDIN_FD, unread: 0 }]);
    expect(notifies).toContainEqual({ index: 1, count: 1 });
  } finally {
    Atomics.notify = origNotify;
  }
});

test('stdin read: empty ring after shutdown returns EOF (0)', () => {
  const { state, read } = setup(16);
  Atomics.store(state, 2, 1); // as `WorkerTransport` does before it ends the worker
  expect(read(new Uint8Array(8), 0, 8)).toBe(0);
});

test('stdin read: drains a >256 KiB payload across bulk reads with one markReadable per read', () => {
  const cap = 1 << 18; // 256 KiB
  const { state, ring, readableCalls, read } = setup(cap);
  const total = 300 * 1024;
  const src = new Uint8Array(total);
  for (let i = 0; i < total; i++) src[i] = i & 0xff;

  const received = new Uint8Array(total);
  let written = 0;
  let got = 0;
  const scratch = new Uint8Array(64 * 1024);
  let readCalls = 0;

  while (got < total) {
    const head = Atomics.load(state, 0);
    const tail = Atomics.load(state, 1);
    const free = cap - 1 - ((head - tail + cap) % cap);
    if (free > 0 && written < total) {
      const chunk = Math.min(free, total - written);
      const first = Math.min(chunk, cap - head);
      ring.set(src.subarray(written, written + first), head);
      if (first < chunk) {
        ring.set(src.subarray(written + first, written + chunk), 0);
      }
      Atomics.store(state, 0, (head + chunk) % cap);
      written += chunk;
    }

    const n = read(scratch, 0, scratch.length);
    readCalls += 1;
    received.set(scratch.subarray(0, n), got);
    got += n;
  }

  expect(received).toEqual(src);
  expect(readableCalls.length).toBe(readCalls);
  expect(readCalls).toBeLessThanOrEqual(6);
});
