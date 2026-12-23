/** Neovim's stdio: stdin from the shared ring buffer, stdout and stderr to the page. */
import type { EmscriptenModule, StdinStream, StdoutStream } from './emscripten';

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

// Only `get_char` calls this, after `attachRing`.
function popByte(ring: Int32Array, data: Uint8Array): number {
  const head = Atomics.load(ring, 0);
  const tail = Atomics.load(ring, 1);
  if (head === tail) return -1;
  const b = data[tail];
  const nextTail = (tail + 1) % cap;
  Atomics.store(ring, 1, nextTail);
  if ((nextTail & 0x3fff) === 0) {
    Atomics.notify(ring, 1, 1);
  }
  return b;
}

export function flushStderr(): void {
  if (stderrBuffer.length === 0) return;
  const bytes = new Uint8Array(stderrBuffer);
  stderrBuffer = [];
  postMessage({ type: 'stderr', bytes }, [bytes.buffer]);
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
      postMessage({ type: 'stdout', bytes: chunk }, [chunk.buffer]);
    }
    return length;
  };
}

export function installStdinGetChar(stdinStream: StdinStream | null): void {
  if (!stdinStream?.tty?.ops) {
    throw new Error('stdin stream has no .tty.ops');
  }
  stdinStream.tty.ops.get_char = function () {
    const b = popByte(state!, ringData!);
    if (b !== -1) {
      markReadable();
      return b;
    }
    markReadable();
    Atomics.notify(state!, 1, 1);
    if (Atomics.load(state!, 2) === 1) {
      return null;
    }
    return undefined;
  };
}
