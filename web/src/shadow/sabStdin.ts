const HEADER_WORDS = 4;
const HEADER_BYTES = HEADER_WORDS * 4;
const IDX_HEAD = 0;
const IDX_TAIL = 1;
const IDX_SEQ = 2;
const IDX_CLOSED = 3;

export const DEFAULT_SAB_STDIN_CAPACITY = 256 * 1024;

/**
 * Lock-free single-producer / single-consumer SharedArrayBuffer byte ring
 * enabling synchronous blocking reads via `Atomics.wait` inside a Web Worker.
 */
export class SabStdinChannel {
  readonly buffer: SharedArrayBuffer;
  private readonly ctrl: Int32Array;
  private readonly data: Uint8Array;
  private readonly capacity: number;

  constructor(capacityBytes = DEFAULT_SAB_STDIN_CAPACITY, existingBuffer?: SharedArrayBuffer) {
    if (existingBuffer) {
      if (existingBuffer.byteLength <= HEADER_BYTES) {
        throw new Error('SharedArrayBuffer too small for SabStdinChannel header');
      }
      this.buffer = existingBuffer;
    } else {
      this.buffer = new SharedArrayBuffer(HEADER_BYTES + capacityBytes);
    }
    this.ctrl = new Int32Array(this.buffer, 0, HEADER_WORDS);
    this.capacity = this.buffer.byteLength - HEADER_BYTES;
    this.data = new Uint8Array(this.buffer, HEADER_BYTES, this.capacity);
  }

  static fromBuffer(buffer: SharedArrayBuffer): SabStdinChannel {
    return new SabStdinChannel(0, buffer);
  }

  availableBytes(): number {
    const head = Atomics.load(this.ctrl, IDX_HEAD);
    const tail = Atomics.load(this.ctrl, IDX_TAIL);
    return (tail - head + this.capacity) % this.capacity;
  }

  freeBytes(): number {
    return this.capacity - 1 - this.availableBytes();
  }

  isClosed(): boolean {
    return Atomics.load(this.ctrl, IDX_CLOSED) !== 0;
  }

  push(bytes: Uint8Array): number {
    if (bytes.length === 0 || this.isClosed()) {
      return 0;
    }
    const free = this.freeBytes();
    const toWrite = Math.min(bytes.length, free);
    if (toWrite === 0) {
      return 0;
    }

    const tail = Atomics.load(this.ctrl, IDX_TAIL);
    const firstPart = Math.min(toWrite, this.capacity - tail);
    this.data.set(bytes.subarray(0, firstPart), tail);
    if (toWrite > firstPart) {
      this.data.set(bytes.subarray(firstPart, toWrite), 0);
    }

    const nextTail = (tail + toWrite) % this.capacity;
    Atomics.store(this.ctrl, IDX_TAIL, nextTail);
    Atomics.add(this.ctrl, IDX_SEQ, 1);
    Atomics.notify(this.ctrl, IDX_SEQ);
    return toWrite;
  }

  close(): void {
    Atomics.store(this.ctrl, IDX_CLOSED, 1);
    Atomics.add(this.ctrl, IDX_SEQ, 1);
    Atomics.notify(this.ctrl, IDX_SEQ);
  }

  /**
   * Reads up to `maxBytes`. Returns `null` on EOF (`closed && empty`),
   * or an empty `Uint8Array` if currently empty and still open.
   */
  read(maxBytes: number): Uint8Array | null {
    const avail = this.availableBytes();
    if (avail === 0) {
      return this.isClosed() ? null : new Uint8Array(0);
    }
    const toRead = Math.min(maxBytes, avail);
    const head = Atomics.load(this.ctrl, IDX_HEAD);
    const out = new Uint8Array(toRead);
    const firstPart = Math.min(toRead, this.capacity - head);
    out.set(this.data.subarray(head, head + firstPart), 0);
    if (toRead > firstPart) {
      out.set(this.data.subarray(0, toRead - firstPart), firstPart);
    }
    const nextHead = (head + toRead) % this.capacity;
    Atomics.store(this.ctrl, IDX_HEAD, nextHead);
    return out;
  }

  /**
   * Blocks the calling Worker thread until bytes arrive, the channel closes,
   * or `timeoutMs` elapses.
   */
  waitForReadable(timeoutMs?: number): 'readable' | 'closed' | 'timed-out' {
    if (this.availableBytes() > 0) return 'readable';
    if (this.isClosed()) return 'closed';

    const seq = Atomics.load(this.ctrl, IDX_SEQ);
    if (this.availableBytes() > 0) return 'readable';
    if (this.isClosed()) return 'closed';

    const res = Atomics.wait(this.ctrl, IDX_SEQ, seq, timeoutMs);
    if (this.availableBytes() > 0) return 'readable';
    if (this.isClosed()) return 'closed';
    return res === 'timed-out' ? 'timed-out' : 'readable';
  }
}
