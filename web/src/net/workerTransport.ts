import { getWebnvimLuaFiles } from './luaBundle';

export const DEFAULT_RING_CAPACITY = 1 << 18;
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
  send(bytes: Uint8Array): boolean;
  close(): void;
  onReady(handler: () => void): () => void;
  onBytes(handler: (bytes: Uint8Array) => void): () => void;
  onExit(handler: (code: number) => void): () => void;
  onStatus?(handler: (text: string) => void): () => void;
  onError?(handler: (message: string) => void): () => void;
  persist?(): Promise<void> | void;
}

export interface WorkerTransportOptions {
  workerUrl?: string;
  wasmBaseUrl?: string;
  workspaceRoot?: string | null;
  args?: string[];
  rtpFiles?: Record<string, string>;
  nvimConfigFiles?: Record<string, string>;
  ringCapacity?: number;
  createWorker?: (url: string) => WorkerLike;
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
  private state: Int32Array | null = null;
  private ringData: Uint8Array | null = null;
  private sharedState: Int32Array | null = null;
  private stdinFd = 9;
  private worker: WorkerLike | null = null;
  private open = false;
  private intentionalClose = false;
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

    const sab = new SharedArrayBuffer(SAB_HEADER_BYTES + this.cap);
    this.state = new Int32Array(sab, 0, 3);
    this.ringData = new Uint8Array(sab, SAB_HEADER_BYTES, this.cap);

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
      this.emitError(ev.message || 'nvim-wasm worker error');
    };

    const rtpFiles = this.options.rtpFiles ?? getWebnvimLuaFiles();
    worker.postMessage({
      type: 'init',
      sab,
      cap: this.cap,
      wasmBaseUrl,
      workspaceRoot: this.options.workspaceRoot ?? null,
      args: this.options.args,
      rtpFiles,
      nvimConfigFiles: this.options.nvimConfigFiles ?? {},
    });
  }

  isOpen(): boolean {
    return this.open && this.worker !== null && !this.intentionalClose;
  }

  send(bytes: Uint8Array): boolean {
    if (!this.isOpen() || !this.state || !this.ringData || !this.worker) {
      return false;
    }
    if (bytes.length === 0) {
      return true;
    }

    const head = Atomics.load(this.state, 0);
    const tail = Atomics.load(this.state, 1);
    const used = (head - tail + this.cap) % this.cap;
    const free = this.cap - 1 - used;
    if (bytes.length > free) {
      this.emitError(`stdin ring buffer full (needed ${bytes.length}, free ${free})`);
      return false;
    }

    const firstSpan = Math.min(bytes.length, this.cap - head);
    this.ringData.set(bytes.subarray(0, firstSpan), head);
    if (firstSpan < bytes.length) {
      this.ringData.set(bytes.subarray(firstSpan), 0);
    }

    const nextHead = (head + bytes.length) % this.cap;
    Atomics.store(this.state, 0, nextHead);

    if (this.sharedState) {
      const currentTail = Atomics.load(this.state, 1);
      const unread = (nextHead - currentTail + this.cap) % this.cap;
      Atomics.store(this.sharedState, 1 + this.stdinFd, unread);
      Atomics.add(this.sharedState, 0, 1);
      Atomics.notify(this.sharedState, 0, 1);
    }

    this.worker.postMessage({ type: 'readable-hint' });
    return true;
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

  close(): void {
    this.intentionalClose = true;
    this.open = false;
    for (const [, entry] of this.pendingPersists) {
      clearTimeout(entry.timer);
      entry.resolve();
    }
    this.pendingPersists.clear();
    if (this.state) {
      Atomics.store(this.state, 2, 1);
      Atomics.notify(this.state, 0);
    }
    const prev = this.worker;
    this.worker = null;
    this.sharedState = null;
    this.state = null;
    this.ringData = null;
    if (prev) {
      try {
        prev.postMessage({ type: 'shutdown' });
      } catch {
        // Ignore postMessage failure during teardown
      }
      prev.terminate();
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
      this.open = false;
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
