import { getWebnvimLuaFiles } from './luaBundle';

export const DEFAULT_RING_CAPACITY = 1 << 18;
export const DEFAULT_MAX_QUEUED_BYTES = 16 * 1024 * 1024;
const DEFAULT_DRAIN_POLL_INTERVAL_MS = 4;
const DEFAULT_DRAIN_TIMEOUT_MS = 30_000;
const SAB_HEADER_BYTES = 12;
const SHARED_STATE_WORDS = 1 + 256 + 256;
const PERSIST_TIMEOUT_MS = 5_000;

export interface WorkerLike {
  onmessage: ((ev: MessageEvent) => void) | null;
  onerror: ((ev: ErrorEvent) => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
  terminate(): void;
}

export interface RpcTransport {
  connect(): void;
  isOpen(): boolean;
  send(bytes: Uint8Array, onFailure?: (err: Error) => void): boolean;
  close(): void;
  onReady(handler: () => void): () => void;
  onBytes(handler: (bytes: Uint8Array) => void): () => void;
  onExit(handler: (code: number) => void): () => void;
  onStatus?(handler: (text: string) => void): () => void;
  onError?(handler: (message: string) => void): () => void;
  persist?(): Promise<void> | void;
  invalidateHostFsCache?(): void;
}

export interface WorkerTransportOptions {
  workerUrl?: string;
  wasmBaseUrl?: string;
  workspaceRoot?: string | null;
  fsRoots?: string[];
  homeDir?: string | null;
  hostFs?: boolean;
  args?: string[];
  rtpFiles?: Record<string, string>;
  nvimConfigFiles?: Record<string, string>;
  ringCapacity?: number;
  maxQueuedBytes?: number;
  drainPollIntervalMs?: number;
  drainTimeoutMs?: number;
  createWorker?: (url: string) => WorkerLike;
}

interface OutboundQueueEntry {
  bytes: Uint8Array;
  offset: number;
  onFailure?: (err: Error) => void;
}

type AtomicsWaitAsyncResult =
  | { async: false; value: 'not-equal' | 'timed-out' }
  | { async: true; value: Promise<'ok' | 'timed-out'> };

type AtomicsWaitAsyncFn = (
  typedArray: Int32Array,
  index: number,
  value: number,
) => AtomicsWaitAsyncResult;

function getAtomicsWaitAsync(): AtomicsWaitAsyncFn | null {
  const candidate = (Atomics as unknown as { waitAsync?: AtomicsWaitAsyncFn }).waitAsync;
  return typeof candidate === 'function' ? candidate : null;
}

interface WorkerOutboundMessage {
  type?: string;
  id?: number | null;
  error?: string | null;
  bytes?: Uint8Array | ArrayBuffer | number[];
  memory?: ArrayBufferLike;
  statePtr?: number;
  stdinFd?: number;
  code?: number;
  text?: string;
  message?: string;
}

function defaultBaseUrl(): string {
  const base =
    typeof import.meta !== 'undefined' && typeof import.meta.env?.BASE_URL === 'string'
      ? import.meta.env.BASE_URL
      : '/';
  if (typeof window !== 'undefined' && window.location?.href) {
    return new URL(base, window.location.href).href;
  }
  return base.endsWith('/') ? base : `${base}/`;
}

function defaultWorkerUrl(): string {
  const base = `${defaultBaseUrl()}nvim-worker.js`;
  const buildId = typeof __WEBNVIM_BUILD_ID__ === 'string' ? __WEBNVIM_BUILD_ID__ : '';
  return buildId.length > 0 ? `${base}?v=${encodeURIComponent(buildId)}` : base;
}

function defaultWasmBaseUrl(): string {
  return `${defaultBaseUrl()}nvim-wasm/`;
}

function toUint8Array(raw: Uint8Array | ArrayBuffer | number[]): Uint8Array {
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  return new Uint8Array(raw);
}

/**
 * SharedArrayBuffer + Atomics ring-buffer transport owning the local `nvim-wasm` Web Worker.
 * Requires COOP/COEP headers (`crossOriginIsolated === true`) in browser contexts.
 */
export class WorkerTransport implements RpcTransport {
  private readonly options: WorkerTransportOptions;
  private readonly cap: number;
  private readonly maxQueuedBytes: number;
  private readonly drainPollIntervalMs: number;
  private readonly drainTimeoutMs: number;
  private readonly hostFs: boolean;
  private state: Int32Array | null = null;
  private ringData: Uint8Array | null = null;
  private hostFsControl: Int32Array | null = null;
  private sharedState: Int32Array | null = null;
  private stdinFd = 9;
  private worker: WorkerLike | null = null;
  private open = false;
  private intentionalClose = false;
  private outboundQueue: OutboundQueueEntry[] = [];
  private queuedBytes = 0;
  private drainTimer: ReturnType<typeof setTimeout> | null = null;
  private drainGeneration = 0;
  private waitAsyncTail: number | null = null;
  private lastDrainProgressAtMs = 0;
  private nextPersistId = 1;
  private readonly pendingPersists = new Map<
    number,
    { resolve: () => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();

  private readonly readyHandlers = new Set<() => void>();
  private readonly bytesHandlers = new Set<(bytes: Uint8Array) => void>();
  private readonly exitHandlers = new Set<(code: number) => void>();
  private readonly statusHandlers = new Set<(text: string) => void>();
  private readonly errorHandlers = new Set<(message: string) => void>();

  constructor(options: WorkerTransportOptions = {}) {
    this.options = options;
    this.cap = options.ringCapacity ?? DEFAULT_RING_CAPACITY;
    this.maxQueuedBytes = options.maxQueuedBytes ?? DEFAULT_MAX_QUEUED_BYTES;
    this.drainPollIntervalMs = Math.max(
      1,
      options.drainPollIntervalMs ?? DEFAULT_DRAIN_POLL_INTERVAL_MS,
    );
    this.drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
    this.hostFs = options.hostFs !== false;
  }

  connect(): void {
    if (this.worker) {
      return;
    }

    if (typeof SharedArrayBuffer === 'undefined') {
      const msg =
        'SharedArrayBuffer is unavailable. Serve the page with COOP/COEP headers (Cross-Origin-Opener-Policy: same-origin, Cross-Origin-Embedder-Policy: require-corp).';
      this.emitError(msg);
      throw new Error(msg);
    }
    if (typeof window !== 'undefined' && globalThis.crossOriginIsolated === false) {
      const msg =
        'Page is not cross-origin isolated (crossOriginIsolated === false); SharedArrayBuffer is unavailable.';
      this.emitError(msg);
      throw new Error(msg);
    }

    this.intentionalClose = false;
    this.open = false;
    this.sharedState = null;
    this.stdinFd = 9;
    this.cancelOutboundQueue();

    const sab = new SharedArrayBuffer(SAB_HEADER_BYTES + this.cap);
    this.state = new Int32Array(sab, 0, 3);
    this.ringData = new Uint8Array(sab, SAB_HEADER_BYTES, this.cap);
    const hostFsSab = this.hostFs ? new SharedArrayBuffer(4) : null;
    this.hostFsControl = hostFsSab ? new Int32Array(hostFsSab, 0, 1) : null;

    const workerUrl = this.options.workerUrl ?? defaultWorkerUrl();
    const wasmBaseUrl = this.options.wasmBaseUrl ?? defaultWasmBaseUrl();
    const worker = this.options.createWorker
      ? this.options.createWorker(workerUrl)
      : new Worker(workerUrl);

    this.worker = worker;
    worker.onmessage = (ev: MessageEvent) => {
      if (this.worker !== worker) return;
      this.handleWorkerMessage(ev.data as WorkerOutboundMessage);
    };
    worker.onerror = (ev: ErrorEvent) => {
      if (this.worker !== worker) return;
      const message = ev.message || 'nvim-wasm worker error';
      this.teardownTransport(new Error(message), false);
      this.emitError(message);
    };

    const rtpFiles = this.options.rtpFiles ?? getWebnvimLuaFiles();
    worker.postMessage({
      type: 'init',
      sab,
      hostFsSab,
      cap: this.cap,
      wasmBaseUrl,
      workspaceRoot: this.options.workspaceRoot ?? null,
      fsRoots: this.options.fsRoots ?? [],
      homeDir: this.options.homeDir ?? null,
      hostFs: this.hostFs,
      args: this.options.args,
      rtpFiles,
      nvimConfigFiles: this.options.nvimConfigFiles ?? {},
    });
  }

  isOpen(): boolean {
    return this.open && this.worker !== null && !this.intentionalClose;
  }

  send(bytes: Uint8Array, onFailure?: (err: Error) => void): boolean {
    if (!this.isOpen() || !this.state || !this.ringData || !this.worker) {
      return false;
    }
    if (bytes.length === 0) {
      return true;
    }

    if (this.outboundQueue.length === 0) {
      const head = Atomics.load(this.state, 0);
      const tail = Atomics.load(this.state, 1);
      const used = (head - tail + this.cap) % this.cap;
      const free = this.cap - 1 - used;
      if (bytes.length <= free) {
        this.writeRingSpan(bytes, 0, bytes.length, head);
        this.commitRingHead((head + bytes.length) % this.cap);
        return true;
      }
    }

    if (this.queuedBytes + bytes.length > this.maxQueuedBytes) {
      this.emitError(
        `stdin outbound queue full (needed ${bytes.length}, queued ${this.queuedBytes}, max ${this.maxQueuedBytes})`,
      );
      return false;
    }

    const wasQueueEmpty = this.outboundQueue.length === 0;
    this.outboundQueue.push({
      bytes: bytes.slice(),
      offset: 0,
      onFailure,
    });
    this.queuedBytes += bytes.length;
    if (wasQueueEmpty) {
      this.lastDrainProgressAtMs = Date.now();
    }
    this.flushQueueToRing();
    if (this.outboundQueue.length > 0) {
      this.scheduleDrain();
    }
    return true;
  }

  private writeRingSpan(bytes: Uint8Array, offset: number, length: number, head: number): void {
    if (!this.ringData || length <= 0) {
      return;
    }
    const firstSpan = Math.min(length, this.cap - head);
    this.ringData.set(bytes.subarray(offset, offset + firstSpan), head);
    if (firstSpan < length) {
      this.ringData.set(bytes.subarray(offset + firstSpan, offset + length), 0);
    }
  }

  private commitRingHead(nextHead: number): void {
    if (!this.state || !this.worker) {
      return;
    }
    Atomics.store(this.state, 0, nextHead);
    if (this.sharedState) {
      const currentTail = Atomics.load(this.state, 1);
      const unread = (nextHead - currentTail + this.cap) % this.cap;
      Atomics.store(this.sharedState, 1 + this.stdinFd, unread);
      Atomics.add(this.sharedState, 0, 1);
      Atomics.notify(this.sharedState, 0, 1);
    }
    this.worker.postMessage({ type: 'readable-hint' });
  }

  private flushQueueToRing(): number {
    if (!this.isOpen() || !this.state || !this.ringData || !this.worker) {
      return 0;
    }
    if (this.outboundQueue.length === 0) {
      return 0;
    }

    let head = Atomics.load(this.state, 0);
    const tail = Atomics.load(this.state, 1);
    const used = (head - tail + this.cap) % this.cap;
    let free = this.cap - 1 - used;
    if (free <= 0) {
      return 0;
    }

    let totalWritten = 0;
    while (free > 0 && this.outboundQueue.length > 0) {
      const entry = this.outboundQueue[0];
      const remaining = entry.bytes.length - entry.offset;
      const chunkLen = Math.min(free, remaining);
      if (chunkLen > 0) {
        this.writeRingSpan(entry.bytes, entry.offset, chunkLen, head);
        head = (head + chunkLen) % this.cap;
        entry.offset += chunkLen;
        this.queuedBytes -= chunkLen;
        free -= chunkLen;
        totalWritten += chunkLen;
      }
      if (entry.offset >= entry.bytes.length) {
        this.outboundQueue.shift();
      }
    }

    if (totalWritten > 0) {
      this.lastDrainProgressAtMs = Date.now();
      this.commitRingHead(head);
    }
    return totalWritten;
  }

  private clearDrainTimer(): void {
    if (this.drainTimer !== null) {
      clearTimeout(this.drainTimer);
      this.drainTimer = null;
    }
  }

  private resetOutboundQueue(): OutboundQueueEntry[] {
    this.drainGeneration += 1;
    this.clearDrainTimer();
    this.waitAsyncTail = null;
    const dropped = this.outboundQueue;
    this.outboundQueue = [];
    this.queuedBytes = 0;
    return dropped;
  }

  private cancelOutboundQueue(failureError?: Error): void {
    const dropped = this.resetOutboundQueue();
    if (failureError) {
      for (const entry of dropped) {
        if (!this.open || entry.offset === 0) {
          entry.onFailure?.(failureError);
        }
      }
    }
  }

  private scheduleDrain(immediate = false): void {
    if (!this.isOpen() || !this.state || this.outboundQueue.length === 0) {
      return;
    }
    const gen = this.drainGeneration;
    const observedTail = Atomics.load(this.state, 1);
    const waitAsync = getAtomicsWaitAsync();

    if (!immediate && waitAsync && this.waitAsyncTail !== observedTail) {
      this.waitAsyncTail = observedTail;
      const waitRes = waitAsync(this.state, 1, observedTail);
      if (!waitRes.async) {
        this.waitAsyncTail = null;
        this.clearDrainTimer();
        this.drainTimer = setTimeout(() => {
          this.drainTimer = null;
          if (gen === this.drainGeneration) {
            this.runDrainStep();
          }
        }, 0);
        return;
      }
      void waitRes.value.then(() => {
        if (this.waitAsyncTail === observedTail) {
          this.waitAsyncTail = null;
        }
        if (gen !== this.drainGeneration || !this.isOpen() || this.outboundQueue.length === 0) {
          return;
        }
        this.clearDrainTimer();
        this.runDrainStep();
      });
    }

    if (this.drainTimer === null) {
      const delayMs = immediate ? 0 : this.drainPollIntervalMs;
      this.drainTimer = setTimeout(() => {
        this.drainTimer = null;
        if (gen !== this.drainGeneration) {
          return;
        }
        this.runDrainStep();
      }, delayMs);
    }
  }

  private runDrainStep(): void {
    if (!this.isOpen() || !this.state || this.outboundQueue.length === 0) {
      return;
    }
    const written = this.flushQueueToRing();
    if (written > 0) {
      this.waitAsyncTail = null;
      if (this.outboundQueue.length > 0) {
        const head = Atomics.load(this.state, 0);
        const tail = Atomics.load(this.state, 1);
        const used = (head - tail + this.cap) % this.cap;
        const free = this.cap - 1 - used;
        this.scheduleDrain(free > 0);
      }
      return;
    }

    if (
      this.drainTimeoutMs > 0 &&
      Date.now() - this.lastDrainProgressAtMs >= this.drainTimeoutMs
    ) {
      const hasPartialFrame = this.outboundQueue.some((entry) => entry.offset > 0);
      const msg = hasPartialFrame
        ? `stdin ring buffer drain timed out after ${this.drainTimeoutMs}ms with partial frame in ring; closing transport`
        : `stdin ring buffer drain timed out after ${this.drainTimeoutMs}ms`;
      const err = new Error(msg);
      if (hasPartialFrame) {
        this.teardownTransport(err);
      } else {
        this.cancelOutboundQueue(err);
      }
      this.emitError(msg);
      return;
    }

    this.scheduleDrain(false);
  }

  persist(): Promise<void> {
    if (!this.worker || !this.open) {
      return Promise.resolve();
    }
    const id = this.nextPersistId++;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingPersists.delete(id);
        resolve();
      }, PERSIST_TIMEOUT_MS);
      this.pendingPersists.set(id, { resolve, reject, timer });
      try {
        this.worker!.postMessage({ type: 'persist', id });
      } catch (err) {
        clearTimeout(timer);
        this.pendingPersists.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  invalidateHostFsCache(): void {
    if (!this.hostFsControl) {
      return;
    }
    Atomics.add(this.hostFsControl, 0, 1);
  }

  close(): void {
    this.intentionalClose = true;
    this.teardownTransport();
  }

  private teardownTransport(failureError?: Error, sendShutdown = true): void {
    this.open = false;
    const dropped = this.resetOutboundQueue();
    const persists = Array.from(this.pendingPersists.values());
    this.pendingPersists.clear();
    for (const entry of persists) {
      clearTimeout(entry.timer);
    }
    if (sendShutdown && this.state) {
      Atomics.store(this.state, 2, 1);
      Atomics.notify(this.state, 1);
      Atomics.notify(this.state, 0);
    }
    const prev = this.worker;
    this.worker = null;
    this.sharedState = null;
    this.hostFsControl = null;
    this.state = null;
    this.ringData = null;
    if (prev) {
      if (sendShutdown) {
        try {
          prev.postMessage({ type: 'shutdown' });
        } catch {
          // Ignore postMessage failure during teardown
        }
      }
      prev.terminate();
    }
    for (const entry of persists) {
      if (failureError) {
        entry.reject(failureError);
      } else {
        entry.resolve();
      }
    }
    if (failureError) {
      for (const entry of dropped) {
        entry.onFailure?.(failureError);
      }
    }
  }

  onReady(handler: () => void): () => void {
    this.readyHandlers.add(handler);
    return () => this.readyHandlers.delete(handler);
  }

  onBytes(handler: (bytes: Uint8Array) => void): () => void {
    this.bytesHandlers.add(handler);
    return () => this.bytesHandlers.delete(handler);
  }

  onExit(handler: (code: number) => void): () => void {
    this.exitHandlers.add(handler);
    return () => this.exitHandlers.delete(handler);
  }

  onStatus(handler: (text: string) => void): () => void {
    this.statusHandlers.add(handler);
    return () => this.statusHandlers.delete(handler);
  }

  onError(handler: (message: string) => void): () => void {
    this.errorHandlers.add(handler);
    return () => this.errorHandlers.delete(handler);
  }

  private handleWorkerMessage(msg: WorkerOutboundMessage): void {
    if (!msg || typeof msg.type !== 'string') return;

    if (msg.type === 'stdout' && msg.bytes !== undefined) {
      const chunk = toUint8Array(msg.bytes);
      for (const handler of this.bytesHandlers) {
        handler(chunk);
      }
      return;
    }

    if (msg.type === 'shared-info') {
      if (msg.memory && typeof msg.statePtr === 'number') {
        this.sharedState = new Int32Array(msg.memory, msg.statePtr, SHARED_STATE_WORDS);
      }
      if (typeof msg.stdinFd === 'number' && msg.stdinFd >= 0) {
        this.stdinFd = msg.stdinFd;
      }
      return;
    }

    if (msg.type === 'ready') {
      this.open = true;
      for (const handler of this.readyHandlers) {
        handler();
      }
      return;
    }

    if (msg.type === 'exited') {
      this.teardownTransport(undefined, false);
      const code = typeof msg.code === 'number' ? msg.code : 0;
      for (const handler of this.exitHandlers) {
        handler(code);
      }
      return;
    }

    if (msg.type === 'stderr' && msg.bytes !== undefined) {
      const text = new TextDecoder().decode(toUint8Array(msg.bytes));
      this.emitStatus(`[stderr] ${text}`);
      return;
    }

    if (msg.type === 'status' && typeof msg.text === 'string') {
      this.emitStatus(msg.text);
      return;
    }

    if (msg.type === 'persisted') {
      const id = typeof msg.id === 'number' ? msg.id : null;
      if (id !== null) {
        const entry = this.pendingPersists.get(id);
        if (entry) {
          clearTimeout(entry.timer);
          this.pendingPersists.delete(id);
          if (msg.error) {
            entry.reject(new Error(msg.error));
          } else {
            entry.resolve();
          }
        }
      }
      return;
    }

    if (msg.type === 'error' && typeof msg.message === 'string') {
      this.teardownTransport(new Error(msg.message), false);
      this.emitError(msg.message);
    }
  }

  private emitStatus(text: string): void {
    for (const handler of this.statusHandlers) {
      handler(text);
    }
  }

  private emitError(message: string): void {
    for (const handler of this.errorHandlers) {
      handler(message);
    }
  }
}
