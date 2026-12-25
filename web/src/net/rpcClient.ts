import { decode, encode } from '@msgpack/msgpack';
import {
  NVIM_INPUT_MOUSE,
  NVIM_PASTE,
  RPC_NOTIFICATION,
  RPC_REQUEST,
  RPC_RESPONSE,
} from './protocol';
import type { SystemWsClient } from './systemWsClient';
import { WorkerTransport, type PrewarmedWorker, type RpcTransport } from './workerTransport';

export const DEFAULT_PASTE_CHUNK_CHARS = 64 * 1024;
/** Time without an answer to one `nvim_paste` or ordered Lua request after which held input is released. */
export const DEFAULT_PASTE_STALL_MS = 1000;

/**
 * Splits paste text into bounded chunks without breaking UTF-16 surrogate pairs or `\r\n` pairs.
 */
export function splitPasteChunks(text: string, maxChunkChars = DEFAULT_PASTE_CHUNK_CHARS): string[] {
  if (text.length === 0) {
    return [];
  }
  const limit = Math.max(4, Math.floor(maxChunkChars));
  if (text.length <= limit) {
    return [text];
  }
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + limit);
    if (end < text.length) {
      const lastCode = text.charCodeAt(end - 1);
      const nextCode = text.charCodeAt(end);
      const splitsSurrogate =
        lastCode >= 0xd800 && lastCode <= 0xdbff && nextCode >= 0xdc00 && nextCode <= 0xdfff;
      const splitsCrlf = lastCode === 0x0d && nextCode === 0x0a;
      if (splitsSurrogate || splitsCrlf) {
        end -= 1;
      }
    }
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}

export type MouseButton = 'left' | 'right' | 'middle' | 'wheel' | 'move' | 'x1' | 'x2';
export type MouseAction = 'press' | 'drag' | 'release' | 'up' | 'down' | 'left' | 'right';

/**
 * What an ordered Lua call does while Neovim waits for a key, as at the hit-enter prompt. Neovim
 * may not run Lua until the wait ends. `interrupt` ends it.
 */
export type WhenBlocked = 'wait' | 'interrupt' | 'skip';

type NvimMode = { mode?: string; blocking?: boolean } | null;

const MAX_PROMPTS = 4;

/** The key that ends a wait for a key, or null if Neovim does not wait. */
function promptCloseKey(state: NvimMode): string | null {
  // `blocking` is false at a prompt that a timer opened, so look at the mode first.
  switch (state?.mode) {
    case 'r':
      // Not `<C-c>`, which also ends Insert mode.
      return '<CR>';
    case 'rm':
      return 'q';
    case 'r?':
      return '<Esc>';
    default:
      return state?.blocking ? '<C-c>' : null;
  }
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
}

export type RpcReplyFn = (error: unknown, result: unknown) => void;

export interface RpcClientOptions {
  transport?: RpcTransport;
  workerUrl?: string;
  wasmBaseUrl?: string;
  prewarmedWorker?: PrewarmedWorker | null;
  workspaceRoot?: string | null;
  /** Files and options for `nvim`, after the arguments that webnvim sets. */
  startupArgs?: string[];
  homeDir?: string | null;
  hostPath?: string | null;
  hostShell?: string | null;
  runtimeDir?: string | null;
  systemClient?: SystemWsClient | null;
  /** Overrides `DEFAULT_PASTE_STALL_MS`. */
  pasteStallMs?: number;
  /**
   * Stream receiver. Raw worker `stdout` byte chunks are handed
   * straight to `onStreamBytes` (e.g. `WebNvimCore.process_rpc_stream`) with zero JS heap
   * churn on `redraw`, and non-`redraw` frames are fed back via `dispatchControlFrame`.
   */
  onStreamBytes: (chunk: Uint8Array) => void;
  onNotification?: (method: string, params: unknown[]) => void;
  onRequest?: (msgid: number, method: string, params: unknown[], reply: RpcReplyFn) => void;
  onOpen?: () => void;
  onClose?: () => void;
  onExit?: (code: number) => void;
  onStatus?: (text: string) => void;
  onError?: (message: string) => void;
}

export class RpcClient {
  private readonly transport: RpcTransport;
  private readonly options: RpcClientOptions;
  private sessionGeneration = 0;
  private nextMsgId = 1;
  private pending = new Map<number, PendingRequest>();
  private unbindFns: Array<() => void> = [];
  private listenersBound = false;
  private pasteQueue: Promise<void> = Promise.resolve();
  private pendingOrdered = 0;
  private pasteStalled = false;
  private heldInput: Array<{ method: string; params: unknown[] }> = [];

  constructor(options: RpcClientOptions) {
    this.options = options;
    this.transport =
      options.transport ??
      new WorkerTransport({
        workerUrl: options.workerUrl,
        wasmBaseUrl: options.wasmBaseUrl,
        prewarmedWorker: options.prewarmedWorker,
        workspaceRoot: options.workspaceRoot,
        startupArgs: options.startupArgs,
        homeDir: options.homeDir,
        hostPath: options.hostPath,
        hostShell: options.hostShell,
        runtimeDir: options.runtimeDir,
        systemClient: options.systemClient,
      });
  }

  connect(): void {
    this.bindTransportListeners();
    this.transport.connect();
  }

  isOpen(): boolean {
    return this.transport.isOpen();
  }

  getTransport(): RpcTransport {
    return this.transport;
  }

  sendRequest(method: string, params: unknown[]): Promise<unknown> {
    if (!this.transport.isOpen()) {
      return Promise.reject(new Error('Worker transport is not open'));
    }
    const msgid = this.nextMsgId++;
    const payload = encode([RPC_REQUEST, msgid, method, params]);
    if (!this.transport.send(payload)) {
      return Promise.reject(new Error('Failed to write RPC request to worker ring buffer'));
    }
    return new Promise((resolve, reject) => {
      this.pending.set(msgid, { resolve, reject });
    });
  }

  sendNotification(method: string, params: unknown[]): void {
    if (!this.transport.isOpen()) {
      return;
    }
    const payload = encode([RPC_NOTIFICATION, method, params]);
    this.transport.send(payload);
  }

  attachUi(cols: number, rows: number): Promise<unknown> {
    return this.sendRequest('nvim_ui_attach', [
      cols,
      rows,
      { ext_linegrid: true, ext_multigrid: true, rgb: true },
    ]);
  }

  tryResize(cols: number, rows: number): Promise<unknown> {
    return this.sendRequest('nvim_ui_try_resize', [cols, rows]);
  }

  sendInput(keys: string): void {
    this.sendInputAfterPastes('nvim_input', [keys]);
  }

  /**
   * Sends input in call order with pastes. Neovim handles input when it reads the message but
   * defers `nvim_paste`, so input sent during a paste would be applied first. No key is special:
   * an `<Esc>` directly after a paste would leave Insert mode before the text arrives.
   *
   * The hold ends after `pasteStallMs` without an answer. Neovim can wait for a key (`r`, the
   * hit-enter prompt) before it answers `nvim_paste`, so a hold without a limit is a deadlock.
   */
  private sendInputAfterPastes(method: string, params: unknown[]): void {
    if (this.pasteStalled || (this.pendingOrdered === 0 && this.heldInput.length === 0)) {
      this.sendNotification(method, params);
      return;
    }
    const entry = { method, params };
    this.heldInput.push(entry);
    this.pasteQueue = this.pasteQueue.then(() => {
      // A stall or the end of the session can remove the entry before its turn.
      if (this.heldInput[0] === entry) {
        this.heldInput.shift();
        this.sendNotification(method, params);
      }
    });
  }

  paste(text: string): Promise<void> {
    if (text.length === 0) {
      return Promise.resolve();
    }
    if (!this.transport.isOpen()) {
      return Promise.reject(new Error('Worker transport is not open'));
    }
    const expectedGeneration = this.sessionGeneration;
    return this.runInInputOrder(() => this.executePaste(text, expectedGeneration));
  }

  /**
   * Runs Lua after the input and pastes before it, and holds later input until it answers.
   * Resolves with null if `whenBlocked` is `skip` and Neovim waits for a key.
   */
  callLuaInOrder(code: string, args: unknown[], whenBlocked: WhenBlocked): Promise<unknown> {
    const expectedGeneration = this.sessionGeneration;
    return this.runInInputOrder(async () => {
      if (expectedGeneration !== this.sessionGeneration) {
        throw new Error('Worker transport is not open');
      }
      if (whenBlocked !== 'wait') {
        // Neovim answers `nvim_get_mode` also at a prompt.
        let state = (await this.sendHoldingRequest('nvim_get_mode', [])) as NvimMode;
        // A closed prompt can show another one.
        for (let i = 0; i < MAX_PROMPTS; i += 1) {
          const key = promptCloseKey(state);
          if (key === null) break;
          if (whenBlocked === 'skip') return null;
          this.sendNotification('nvim_input', [key]);
          // Unlike `nvim_get_mode`, Lua runs after Neovim used the key.
          state = (await this.sendHoldingRequest('nvim_exec_lua', [
            'return vim.api.nvim_get_mode()',
            [],
          ])) as NvimMode;
        }
      }
      return this.sendHoldingRequest('nvim_exec_lua', [code, args]);
    });
  }

  private runInInputOrder<T>(task: () => Promise<T>): Promise<T> {
    this.pendingOrdered += 1;
    const run = this.pasteQueue.then(async () => {
      try {
        return await task();
      } finally {
        this.pendingOrdered -= 1;
      }
    });
    this.pasteQueue = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  private async executePaste(text: string, expectedGeneration: number): Promise<void> {
    if (expectedGeneration !== this.sessionGeneration || !this.transport.isOpen()) {
      throw new Error('Worker transport is not open');
    }
    const chunks = splitPasteChunks(text);
    if (chunks.length === 1) {
      await this.sendPasteChunk(chunks[0], -1);
      return;
    }
    for (let i = 0; i < chunks.length; i += 1) {
      if (expectedGeneration !== this.sessionGeneration || !this.transport.isOpen()) {
        throw new Error('Worker transport closed');
      }
      const phase = i === 0 ? 1 : i === chunks.length - 1 ? 3 : 2;
      const shouldContinue = await this.sendPasteChunk(chunks[i], phase);
      if (shouldContinue === false) {
        return;
      }
    }
  }

  private sendPasteChunk(chunk: string, phase: number): Promise<unknown> {
    return this.sendHoldingRequest(NVIM_PASTE, [chunk, true, phase]);
  }

  private async sendHoldingRequest(method: string, params: unknown[]): Promise<unknown> {
    const stallTimer = setTimeout(() => {
      this.pasteStalled = true;
      for (const held of this.heldInput.splice(0)) {
        this.sendNotification(held.method, held.params);
      }
    }, this.options.pasteStallMs ?? DEFAULT_PASTE_STALL_MS);
    try {
      return await this.sendRequest(method, params);
    } finally {
      clearTimeout(stallTimer);
      this.pasteStalled = false;
    }
  }

  sendResponse(
    msgid: number,
    error: unknown,
    result: unknown,
    expectedGeneration?: number,
  ): void {
    if (expectedGeneration !== undefined && expectedGeneration !== this.sessionGeneration) {
      return;
    }
    if (!this.transport.isOpen()) {
      return;
    }

    let payload: Uint8Array;
    try {
      payload = encode([RPC_RESPONSE, msgid, error ?? null, result ?? null]);
    } catch (err) {
      const msg = `Failed to encode RPC response: ${err instanceof Error ? err.message : String(err)}`;
      this.options.onError?.(msg);
      this.sendFallbackErrorResponse(msgid, msg, expectedGeneration);
      return;
    }

    const onAsyncFailure = (err: Error) => {
      if (expectedGeneration !== undefined && expectedGeneration !== this.sessionGeneration) {
        return;
      }
      if (!this.transport.isOpen()) {
        return;
      }
      this.options.onError?.(err.message);
      if (error == null || payload.length > 512) {
        this.sendFallbackErrorResponse(msgid, err.message, expectedGeneration);
      }
    };

    let accepted = false;
    try {
      accepted = this.transport.send(payload, onAsyncFailure);
    } catch (err) {
      const msg = `Failed to send RPC response: ${err instanceof Error ? err.message : String(err)}`;
      this.options.onError?.(msg);
      if (error == null || payload.length > 512) {
        this.sendFallbackErrorResponse(msgid, msg, expectedGeneration);
      }
      return;
    }

    if (!accepted && this.transport.isOpen()) {
      const msg = `Failed to deliver RPC response (${payload.length} bytes)`;
      this.options.onError?.(msg);
      if (error == null || payload.length > 512) {
        this.sendFallbackErrorResponse(msgid, msg, expectedGeneration);
      }
    }
  }

  private sendFallbackErrorResponse(
    msgid: number,
    message: string,
    expectedGeneration?: number,
  ): void {
    if (expectedGeneration !== undefined && expectedGeneration !== this.sessionGeneration) {
      return;
    }
    if (!this.transport.isOpen()) {
      return;
    }
    const maxLen = 200;
    const truncated = message.length > maxLen ? `${message.slice(0, maxLen - 3)}...` : message;
    try {
      const errPayload = encode([RPC_RESPONSE, msgid, truncated, null]);
      this.transport.send(errPayload);
    } catch {
      // Ignore secondary failures during fallback error delivery
    }
  }

  sendMouseInput(
    button: MouseButton,
    action: MouseAction,
    modifier: string,
    grid: number,
    row: number,
    col: number,
  ): void {
    this.sendInputAfterPastes(NVIM_INPUT_MOUSE, [button, action, modifier, grid, row, col]);
  }

  /**
   * Decodes and dispatches a single complete Msgpack-RPC frame (response, request, or
   * non-`redraw` notification), popped from `WebNvimCore.pop_non_redraw_frame()`.
   */
  dispatchControlFrame(bytes: Uint8Array, generation = this.sessionGeneration): void {
    if (
      bytes.length >= 3 &&
      ((bytes[0] === 0x94 && (bytes[1] === RPC_RESPONSE || bytes[1] === RPC_REQUEST)) ||
        (bytes[0] === 0x93 && bytes[1] === RPC_NOTIFICATION))
    ) {
      try {
        const decoded = decode(bytes);
        if (Array.isArray(decoded) && decoded.length >= 3) {
          if (decoded[0] === RPC_RESPONSE && decoded.length >= 4) {
            const msgid = Number(decoded[1]);
            const pending = this.pending.get(msgid);
            if (pending) {
              this.pending.delete(msgid);
              if (decoded[2] != null) {
                pending.reject(decoded[2]);
              } else {
                pending.resolve(decoded[3]);
              }
            }
            return;
          }
          if (decoded[0] === RPC_NOTIFICATION && typeof decoded[1] === 'string') {
            const params = Array.isArray(decoded[2]) ? decoded[2] : [];
            this.options.onNotification?.(decoded[1], params);
            return;
          }
          if (decoded[0] === RPC_REQUEST && decoded.length >= 4) {
            const msgid = Number(decoded[1]);
            const method = String(decoded[2]);
            const params = Array.isArray(decoded[3]) ? decoded[3] : [];
            let replied = false;
            const reply: RpcReplyFn = (error, result) => {
              if (replied) {
                return;
              }
              replied = true;
              this.sendResponse(msgid, error, result, generation);
            };
            if (this.options.onRequest) {
              try {
                this.options.onRequest(msgid, method, params, reply);
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                this.options.onError?.(`RPC request handler error (${method}): ${msg}`);
                reply(msg, null);
              }
            } else {
              reply(`unhandled rpc request: ${method}`, null);
            }
            return;
          }
        }
      } catch {
        // Ignore a frame that does not decode
      }
    }
  }

  close(): void {
    this.sessionGeneration += 1;
    this.rejectAllPending('Worker transport closed');
    this.transport.close();
    this.unbindTransportListeners();
    this.options.onClose?.();
  }

  private bindTransportListeners(): void {
    if (this.listenersBound) return;
    this.listenersBound = true;

    this.unbindFns.push(
      this.transport.onReady(() => {
        this.sessionGeneration += 1;
        this.options.onOpen?.();
      }),
    );

    this.unbindFns.push(
      this.transport.onBytes((chunk) => {
        this.options.onStreamBytes(chunk);
      }),
    );

    this.unbindFns.push(
      this.transport.onExit((code) => {
        this.sessionGeneration += 1;
        this.rejectAllPending(`nvim-wasm exited with code ${code}`);
        this.options.onExit?.(code);
        this.options.onClose?.();
      }),
    );

    if (this.transport.onStatus) {
      this.unbindFns.push(
        this.transport.onStatus((text) => {
          this.options.onStatus?.(text);
        }),
      );
    }

    if (this.transport.onError) {
      this.unbindFns.push(
        this.transport.onError((message) => {
          if (!this.transport.isOpen()) {
            this.sessionGeneration += 1;
            this.rejectAllPending(message);
          }
          this.options.onError?.(message);
        }),
      );
    }
  }

  private unbindTransportListeners(): void {
    for (const unbind of this.unbindFns) {
      unbind();
    }
    this.unbindFns = [];
    this.listenersBound = false;
  }

  private rejectAllPending(message: string): void {
    for (const [, req] of this.pending) {
      req.reject(new Error(message));
    }
    this.pending.clear();
    // Every caller ends the session, so held input must not reach the next one.
    this.heldInput = [];
  }
}
