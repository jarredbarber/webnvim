/** Neovim's stdio: stdin from the shared ring buffer, stdout and stderr to the page. */
import type { EmscriptenModule, StdinStream, StdoutStream } from './emscripten';
import { HOSTFS_ERRNO } from './errno';

export const STDIN_FD = 9;

let cap = 1 << 18;
let state: Int32Array | null = null;
let ringData: Uint8Array | null = null;
let moduleRef: EmscriptenModule | null = null;
let stderrBuffer: number[] = [];

export function attachRing(sab: SharedArrayBuffer, ringCap: unknown): void {
  cap = typeof ringCap === 'number' && ringCap > 0 ? ringCap : 1 << 18;
  state = new Int32Array(sab, 0, 3);
  ringData = new Uint8Array(sab, 12, cap);
}

export function attachModule(m: EmscriptenModule): void {
  moduleRef = m;
}

function unreadCount(): number {
  if (!state) return 0;
  const head = Atomics.load(state, 0);
  const tail = Atomics.load(state, 1);
  return (head - tail + cap) % cap;
}

export function markReadable(): void {
  if (!moduleRef) return;
  const n = unreadCount();
  try {
    if (typeof moduleRef._uv_browser_set_readable === 'function') {
      moduleRef._uv_browser_set_readable(STDIN_FD, n);
    } else {
      moduleRef.ccall('uv_browser_set_readable', null, ['number', 'number'], [STDIN_FD, n]);
    }
  } catch (e) {
    postMessage({ type: 'status', text: 'uv_browser_set_readable failed: ' + e });
  }
}

export function shutdownStdin(): void {
  if (!state) return;
  Atomics.store(state, 2, 1);
  Atomics.notify(state, 1);
  Atomics.notify(state, 0);
  markReadable();
}

function postTransfer(message: unknown, transfer: Transferable[]): void {
  (postMessage as unknown as (msg: unknown, t: Transferable[]) => void)(message, transfer);
}

export function flushStderr(): void {
  if (stderrBuffer.length === 0) return;
  const bytes = new Uint8Array(stderrBuffer);
  stderrBuffer = [];
  postTransfer({ type: 'stderr', bytes }, [bytes.buffer]);
}

export function writeStderr(c: number): void {
  stderrBuffer.push(c & 0xff);
  if (c === 10 || stderrBuffer.length >= 256) {
    flushStderr();
  }
}

export function installStdoutWrite(stdoutStream: StdoutStream | null): void {
  if (!stdoutStream?.stream_ops || typeof stdoutStream.stream_ops.write !== 'function') {
    throw new Error('stdout stream has no stream_ops.write');
  }
  stdoutStream.stream_ops.write = function (_stream, buffer, offset, length) {
    if (length > 0) {
      const view = new Uint8Array(buffer.buffer, buffer.byteOffset + offset, length);
      const chunk = view.slice();
      postTransfer({ type: 'stdout', bytes: chunk }, [chunk.buffer]);
    }
    return length;
  };
}

export function installStdinRead(stdinStream: StdinStream | null): void {
  if (!stdinStream?.stream_ops || typeof stdinStream.stream_ops.read !== 'function') {
    throw new Error('stdin stream has no stream_ops.read');
  }
  stdinStream.stream_ops.read = function (_stream, buffer, offset, length) {
    if (length <= 0) {
      return 0;
    }
    const ring = state!;
    const data = ringData!;
    const head = Atomics.load(ring, 0);
    const tail = Atomics.load(ring, 1);
    const unread = (head - tail + cap) % cap;
    if (unread === 0) {
      markReadable();
      Atomics.notify(ring, 1, 1);
      if (Atomics.load(ring, 2) === 1) {
        return 0;
      }
      throw new moduleRef!.FS.ErrnoError(HOSTFS_ERRNO.EAGAIN);
    }
    const toRead = Math.min(length, unread);
    const dst = new Uint8Array(buffer.buffer, buffer.byteOffset + offset, toRead);
    const first = Math.min(toRead, cap - tail);
    dst.set(data.subarray(tail, tail + first), 0);
    if (first < toRead) {
      dst.set(data.subarray(0, toRead - first), first);
    }
    const nextTail = (tail + toRead) % cap;
    Atomics.store(ring, 1, nextTail);
    Atomics.notify(ring, 1, 1);
    markReadable();
    return toRead;
  };
}
