import { encodeRpcNotification, encodeRpcRequest, encodeRpcResponse } from './msgpackRpc';
import { DEFAULT_SAB_STDIN_CAPACITY, SabStdinChannel } from './sabStdin';
import type { WorkerInitMessage, WorkerOutboundMessage } from './shadowWorker';

export interface ShadowStartOptions {
  wasmUrl?: string;
  runtimeTarUrl?: string;
  args?: string[];
  env?: Record<string, string>;
  stdinCapacityBytes?: number;
}

export interface ShadowBootMetrics {
  fetchMs: number;
  untarMs: number;
  wasmCompileMs: number;
  bootStartMs: number;
  totalBootMs: number;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
}

export type ShadowRedrawListener = (rawFrame: Uint8Array, params: unknown[]) => void;
export type ShadowNotificationListener = (
  method: string,
  params: unknown[],
  rawFrame: Uint8Array,
) => void;
export type ShadowRequestListener = (
  msgid: number,
  method: string,
  params: unknown[],
  reply: (error: unknown, result: unknown) => void,
) => void;
export type ShadowStderrListener = (text: string) => void;
export type ShadowExitListener = (code: number) => void;
export type ShadowErrorListener = (error: Error) => void;

export class ShadowWorkerClient {
  private worker: Worker | null = null;
  private stdin: SabStdinChannel | null = null;
  private nextMsgId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly redrawListeners = new Set<ShadowRedrawListener>();
  private readonly notificationListeners = new Set<ShadowNotificationListener>();
  private readonly requestListeners = new Set<ShadowRequestListener>();
  private readonly stderrListeners = new Set<ShadowStderrListener>();
  private readonly exitListeners = new Set<ShadowExitListener>();
  private readonly errorListeners = new Set<ShadowErrorListener>();
  private running = false;

  isRunning(): boolean {
    return this.running;
  }

  onRedraw(listener: ShadowRedrawListener): () => void {
    this.redrawListeners.add(listener);
    return () => this.redrawListeners.delete(listener);
  }

  onNotification(listener: ShadowNotificationListener): () => void {
    this.notificationListeners.add(listener);
    return () => this.notificationListeners.delete(listener);
  }

  onRequest(listener: ShadowRequestListener): () => void {
    this.requestListeners.add(listener);
    return () => this.requestListeners.delete(listener);
  }

  onStderr(listener: ShadowStderrListener): () => void {
    this.stderrListeners.add(listener);
    return () => this.stderrListeners.delete(listener);
  }

  onExit(listener: ShadowExitListener): () => void {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  onError(listener: ShadowErrorListener): () => void {
    this.errorListeners.add(listener);
    return () => this.errorListeners.delete(listener);
  }

  async start(options: ShadowStartOptions = {}): Promise<ShadowBootMetrics> {
    if (this.worker) {
      await this.stop();
    }
    if (typeof SharedArrayBuffer === 'undefined') {
      throw new Error(
        'SharedArrayBuffer is unavailable (requires Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp)',
      );
    }

    const stdin = new SabStdinChannel(options.stdinCapacityBytes ?? DEFAULT_SAB_STDIN_CAPACITY);
    const worker = new Worker(new URL('./shadowWorker.ts', import.meta.url), {
      type: 'module',
    });

    this.stdin = stdin;
    this.worker = worker;

    const clientT0 = performance.now();

    return new Promise<ShadowBootMetrics>((resolve, reject) => {
      let settled = false;

      worker.onmessage = (ev: MessageEvent<WorkerOutboundMessage>) => {
        const msg = ev.data;
        if (!msg) return;

        if (msg.type === 'ready') {
          this.running = true;
          if (!settled) {
            settled = true;
            resolve({
              ...msg.metrics,
              totalBootMs: performance.now() - clientT0,
            });
          }
          return;
        }

        if (msg.type === 'error') {
          const err = new Error(msg.stack ? `${msg.message}\n${msg.stack}` : msg.message);
          this.running = false;
          this.rejectAllPending(err);
          for (const listener of this.errorListeners) {
            listener(err);
          }
          if (!settled) {
            settled = true;
            reject(err);
          }
          return;
        }

        if (msg.type === 'exit') {
          this.running = false;
          this.rejectAllPending(new Error(`Shadow Neovim exited with code ${msg.code}`));
          for (const listener of this.exitListeners) {
            listener(msg.code);
          }
          if (!settled) {
            settled = true;
            reject(new Error(`Shadow Neovim exited during startup with code ${msg.code}`));
          }
          return;
        }

        if (msg.type === 'stderr') {
          for (const listener of this.stderrListeners) {
            listener(msg.text);
          }
          return;
        }

        if (msg.type === 'rpc_response') {
          const pending = this.pending.get(msg.msgid);
          if (pending) {
            this.pending.delete(msg.msgid);
            if (msg.error != null) {
              pending.reject(msg.error);
            } else {
              pending.resolve(msg.result);
            }
          }
          return;
        }

        if (msg.type === 'rpc_redraw') {
          for (const listener of this.redrawListeners) {
            listener(msg.rawFrame, msg.params);
          }
          return;
        }

        if (msg.type === 'rpc_notification') {
          for (const listener of this.notificationListeners) {
            listener(msg.method, msg.params, msg.rawFrame);
          }
          return;
        }

        if (msg.type === 'rpc_request') {
          const reply = (error: unknown, result: unknown): void => {
            this.pushStdin(encodeRpcResponse(msg.msgid, error, result));
          };
          if (this.requestListeners.size === 0) {
            reply(`unhandled rpc request: ${msg.method}`, null);
            return;
          }
          for (const listener of this.requestListeners) {
            listener(msg.msgid, msg.method, msg.params, reply);
          }
        }
      };

      worker.onerror = (ev) => {
        const err = new Error(`Shadow worker error: ${ev.message}`);
        this.running = false;
        this.rejectAllPending(err);
        for (const listener of this.errorListeners) {
          listener(err);
        }
        if (!settled) {
          settled = true;
          reject(err);
        }
      };

      const initMsg: WorkerInitMessage = {
        type: 'init',
        wasmUrl: options.wasmUrl ?? '/vendor/nvim-wasm/nvim-opt.wasm',
        runtimeTarUrl: options.runtimeTarUrl ?? '/vendor/nvim-wasm/nvim-runtime-min.tar.gz',
        stdinSab: stdin.buffer,
        args: options.args,
        env: options.env,
      };
      worker.postMessage(initMsg);
    });
  }

  sendRequest(method: string, params: unknown[] = []): Promise<unknown> {
    if (!this.stdin || !this.running) {
      return Promise.reject(new Error('Shadow worker is not running'));
    }
    const msgid = this.nextMsgId++;
    const bytes = encodeRpcRequest(msgid, method, params);
    return new Promise((resolve, reject) => {
      this.pending.set(msgid, { resolve, reject });
      try {
        this.pushStdin(bytes);
      } catch (err) {
        this.pending.delete(msgid);
        reject(err);
      }
    });
  }

  sendNotification(method: string, params: unknown[] = []): void {
    if (!this.stdin || !this.running) {
      throw new Error('Shadow worker is not running');
    }
    this.pushStdin(encodeRpcNotification(method, params));
  }

  attachUi(cols: number, rows: number): Promise<unknown> {
    return this.sendRequest('nvim_ui_attach', [
      cols,
      rows,
      { ext_linegrid: true, ext_multigrid: true, rgb: true },
    ]);
  }

  sendInput(keys: string): void {
    this.sendNotification('nvim_input', [keys]);
  }

  setBufferLines(
    buffer: number,
    start: number,
    end: number,
    strictIndexing: boolean,
    replacement: string[],
  ): Promise<unknown> {
    return this.sendRequest('nvim_buf_set_lines', [
      buffer,
      start,
      end,
      strictIndexing,
      replacement,
    ]);
  }

  async stop(): Promise<void> {
    this.running = false;
    this.stdin?.close();
    this.stdin = null;
    this.rejectAllPending(new Error('Shadow worker stopped'));
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
  }

  private pushStdin(bytes: Uint8Array): void {
    if (!this.stdin) {
      throw new Error('Shadow stdin channel closed');
    }
    const written = this.stdin.push(bytes);
    if (written !== bytes.length) {
      throw new Error(`Shadow stdin ring overflow (wrote ${written}/${bytes.length} bytes)`);
    }
  }

  private rejectAllPending(reason: Error): void {
    for (const [, req] of this.pending) {
      req.reject(reason);
    }
    this.pending.clear();
  }
}
