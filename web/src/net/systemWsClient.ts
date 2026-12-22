import { decodeBase64, encodeBase64 } from './base64';
import {
  JSONRPC_VERSION,
  resolveDefaultSystemWsUrl,
  type ErrorCode,
  type ProtocolError,
  type RequestId,
  type SpawnExit,
  type SpawnRequestParams,
  type SpawnSignal,
  type SystemRequest,
  type SystemRequestEnvelope,
  type SystemResponseEnvelope,
} from './systemProtocol';

export const WS_CONNECTING = 0;
export const WS_OPEN = 1;
export const WS_CLOSING = 2;
export const WS_CLOSED = 3;

export interface WebSocketLike {
  readonly readyState: number;
  onopen: ((ev: Event) => void) | null;
  onclose: ((ev: CloseEvent) => void) | null;
  onerror: ((ev: Event) => void) | null;
  onmessage: ((ev: MessageEvent) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface SystemWsAuthConfig {
  token?: string;
  /** Query parameter name for token auth (default `'token'`; set `false` to disable). */
  queryParam?: string | false;
  /** Optional WebSocket subprotocol prefix, e.g. `'bearer.'` -> `bearer.<token>`. */
  subprotocolPrefix?: string;
  /** Explicit WebSocket subprotocols override. */
  protocols?: string | string[];
}

export interface SystemWsClientOptions {
  url?: string;
  auth?: SystemWsAuthConfig;
  getAuth?: () => SystemWsAuthConfig | Promise<SystemWsAuthConfig | null | undefined> | null | undefined;
  protocols?: string | string[];
  autoReconnect?: boolean;
  initialReconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  backoffFactor?: number;
  jitterRatio?: number;
  requestTimeoutMs?: number;
  createWebSocket?: (url: string, protocols?: string | string[]) => WebSocketLike;
  random?: () => number;
}

export interface SpawnCallbacks {
  onStdout?: (data: Uint8Array) => void;
  onStderr?: (data: Uint8Array) => void;
  onExit?: (result: SpawnExit) => void;
  onError?: (err: Error) => void;
}

export interface SpawnHandle {
  readonly streamId: number;
  readonly started: Promise<void>;
  readonly exit: Promise<SpawnExit>;
  write: (data: Uint8Array | string, eof?: boolean) => Promise<void>;
  closeStdin: () => Promise<void>;
  kill: (signal?: SpawnSignal) => Promise<void>;
}

interface ActiveSpawnStream {
  callbacks?: SpawnCallbacks;
  resolveExit: (result: SpawnExit) => void;
  rejectExit: (err: Error) => void;
}

const textEncoder = new TextEncoder();

function encodeStdinToBase64(data: Uint8Array | string): string {
  const bytes = typeof data === 'string' ? textEncoder.encode(data) : data;
  return encodeBase64(bytes);
}

export class SystemProtocolError extends Error {
  readonly code: ErrorCode;
  readonly retryable: boolean;

  constructor(err: ProtocolError) {
    super(err.message);
    this.name = 'SystemProtocolError';
    this.code = err.code;
    this.retryable = err.retryable;
  }
}

interface PendingRequest {
  onEnvelope: (env: SystemResponseEnvelope) => boolean;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

interface OpenWaiter {
  resolve: () => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

function appendTokenToUrl(baseUrl: string, queryParam: string, token: string): string {
  try {
    const parsed = new URL(baseUrl, typeof window !== 'undefined' ? window.location.href : 'http://127.0.0.1');
    parsed.searchParams.set(queryParam, token);
    return parsed.toString();
  } catch {
    const sep = baseUrl.includes('?') ? '&' : '?';
    return `${baseUrl}${sep}${encodeURIComponent(queryParam)}=${encodeURIComponent(token)}`;
  }
}

export function computeReconnectDelayMs(
  attempt: number,
  initialDelayMs: number,
  maxDelayMs: number,
  backoffFactor: number,
  jitterRatio: number,
  randomFn: () => number,
): number {
  const exp = initialDelayMs * backoffFactor ** Math.max(0, attempt);
  const capped = Math.min(maxDelayMs, exp);
  if (jitterRatio <= 0) {
    return Math.max(0, Math.round(capped));
  }
  const r = Math.min(1, Math.max(0, randomFn()));
  const delta = capped * jitterRatio * (2 * r - 1);
  return Math.max(0, Math.round(capped + delta));
}

export class SystemWsClient {
  private readonly options: SystemWsClientOptions;
  private readonly autoReconnect: boolean;
  private readonly initialReconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly backoffFactor: number;
  private readonly jitterRatio: number;
  private readonly requestTimeoutMs: number;
  private readonly randomFn: () => number;

  private ws: WebSocketLike | null = null;
  private connectGeneration = 0;
  private connecting = false;
  private disposed = false;
  private manualClose = false;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private nextRequestId = 1;
  private nextSpawnStreamId = 1;

  private readonly pending = new Map<RequestId, PendingRequest>();
  private readonly spawnStreams = new Map<number, ActiveSpawnStream>();
  private readonly openWaiters = new Set<OpenWaiter>();
  private readonly openHandlers = new Set<() => void>();
  private readonly closeHandlers = new Set<(ev: { code: number; reason: string }) => void>();
  private readonly errorHandlers = new Set<(err: Error) => void>();
  private readonly protocolErrorHandlers = new Set<(err: ProtocolError) => void>();

  constructor(options: SystemWsClientOptions = {}) {
    this.options = options;
    this.autoReconnect = options.autoReconnect ?? true;
    this.initialReconnectDelayMs = options.initialReconnectDelayMs ?? 250;
    this.maxReconnectDelayMs = options.maxReconnectDelayMs ?? 15_000;
    this.backoffFactor = options.backoffFactor ?? 2;
    this.jitterRatio = options.jitterRatio ?? 0.25;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    this.randomFn = options.random ?? Math.random;
  }

  isOpen(): boolean {
    return !this.disposed && this.ws !== null && this.ws.readyState === WS_OPEN;
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  connect(): void {
    if (this.disposed) {
      return;
    }
    if (this.ws && (this.ws.readyState === WS_OPEN || this.ws.readyState === WS_CONNECTING)) {
      return;
    }
    if (this.connecting) {
      return;
    }
    this.manualClose = false;
    this.clearReconnectTimer();
    const generation = ++this.connectGeneration;
    this.connecting = true;
    void this.openSocketForGeneration(generation);
  }

  async waitUntilOpen(timeoutMs = 5_000): Promise<void> {
    if (this.disposed) {
      throw new Error('SystemWsClient disposed');
    }
    if (this.isOpen()) {
      return;
    }
    this.connect();
    return new Promise<void>((resolve, reject) => {
      const waiter: OpenWaiter = {
        resolve: () => {
          if (waiter.timer !== null) clearTimeout(waiter.timer);
          this.openWaiters.delete(waiter);
          resolve();
        },
        reject: (err: Error) => {
          if (waiter.timer !== null) clearTimeout(waiter.timer);
          this.openWaiters.delete(waiter);
          reject(err);
        },
        timer: null,
      };
      if (timeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          waiter.reject(new Error(`Timed out waiting for SystemWsClient connection (${timeoutMs}ms)`));
        }, timeoutMs);
      }
      this.openWaiters.add(waiter);
    });
  }

  close(): void {
    this.manualClose = true;
    this.connectGeneration += 1;
    this.connecting = false;
    this.clearReconnectTimer();
    this.rejectAllPending(new Error('SystemWsClient closed'));
    this.rejectAllOpenWaiters(new Error('SystemWsClient closed'));
    const socket = this.ws;
    this.ws = null;
    if (socket) {
      this.detachSocketHandlers(socket);
      try {
        socket.close(1000, 'client close');
      } catch {
        // Ignore close errors during teardown
      }
    }
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.close();
    this.openHandlers.clear();
    this.closeHandlers.clear();
    this.errorHandlers.clear();
    this.protocolErrorHandlers.clear();
  }

  onOpen(handler: () => void): () => void {
    this.openHandlers.add(handler);
    return () => this.openHandlers.delete(handler);
  }

  onClose(handler: (ev: { code: number; reason: string }) => void): () => void {
    this.closeHandlers.add(handler);
    return () => this.closeHandlers.delete(handler);
  }

  onError(handler: (err: Error) => void): () => void {
    this.errorHandlers.add(handler);
    return () => this.errorHandlers.delete(handler);
  }

  onProtocolError(handler: (err: ProtocolError) => void): () => void {
    this.protocolErrorHandlers.add(handler);
    return () => this.protocolErrorHandlers.delete(handler);
  }

  spawn(params: SpawnRequestParams, callbacks?: SpawnCallbacks): SpawnHandle {
    const streamId = this.nextSpawnStreamId++;
    let resolveExit!: (result: SpawnExit) => void;
    let rejectExit!: (err: Error) => void;
    const exit = new Promise<SpawnExit>((resolve, reject) => {
      resolveExit = resolve;
      rejectExit = reject;
    });

    const entry: ActiveSpawnStream = {
      callbacks,
      resolveExit,
      rejectExit,
    };
    this.spawnStreams.set(streamId, entry);

    const stdinB64 =
      params.stdinB64 !== undefined && params.stdinB64 !== null
        ? params.stdinB64
        : params.stdin !== undefined && params.stdin !== null
          ? encodeStdinToBase64(params.stdin)
          : null;

    const started = this.unaryRequest<void>(
      {
        method: 'spawn_start',
        params: {
          stream_id: streamId,
          command: params.command,
          args: params.args ?? [],
          cwd: params.cwd ?? null,
          env: params.env ?? {},
          clear_env: params.clearEnv ?? false,
          timeout_ms: params.timeoutMs ?? null,
          close_stdin: params.closeStdin ?? false,
          stdin_b64: stdinB64,
        },
      },
      (env) => {
        if (env.kind === 'spawn_started') {
          return;
        }
        throw new Error(`Unexpected response kind for spawn_start: ${env.kind}`);
      },
    ).catch((err: unknown) => {
      const error = err instanceof Error ? err : new Error(String(err));
      if (this.spawnStreams.get(streamId) === entry) {
        this.spawnStreams.delete(streamId);
        callbacks?.onError?.(error);
        rejectExit(error);
      }
      throw error;
    });

    return {
      streamId,
      started,
      exit,
      write: async (data, eof = false) => {
        const dataB64 = encodeStdinToBase64(data);
        await this.unaryRequest<void>(
          {
            method: 'spawn_stdin',
            params: {
              stream_id: streamId,
              data_b64: dataB64,
              eof,
            },
          },
          (env) => {
            if (env.kind === 'spawn_stdin_ack') {
              return;
            }
            throw new Error(`Unexpected response kind for spawn_stdin: ${env.kind}`);
          },
        );
      },
      closeStdin: async () => {
        await this.unaryRequest<void>(
          {
            method: 'spawn_stdin',
            params: {
              stream_id: streamId,
              data_b64: '',
              eof: true,
            },
          },
          (env) => {
            if (env.kind === 'spawn_stdin_ack') {
              return;
            }
            throw new Error(`Unexpected response kind for spawn_stdin: ${env.kind}`);
          },
        );
      },
      kill: async (signal) => {
        await this.unaryRequest<void>(
          {
            method: 'spawn_kill',
            params: {
              stream_id: streamId,
              signal: signal ?? null,
            },
          },
          (env) => {
            if (env.kind === 'spawn_kill_ack') {
              return;
            }
            throw new Error(`Unexpected response kind for spawn_kill: ${env.kind}`);
          },
        );
      },
    };
  }

  private unaryRequest<T>(
    req: SystemRequest,
    extract: (env: SystemResponseEnvelope) => T,
  ): Promise<T> {
    if (this.disposed) {
      return Promise.reject(new Error('SystemWsClient disposed'));
    }
    if (!this.isOpen() || !this.ws) {
      return Promise.reject(new Error('System WebSocket is not connected'));
    }

    const id = this.nextRequestId++;
    const envelope: SystemRequestEnvelope = {
      ...req,
      jsonrpc: JSONRPC_VERSION,
      id,
    };

    let serialized: string;
    try {
      serialized = JSON.stringify(envelope);
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }

    return new Promise<T>((resolve, reject) => {
      const cleanup = () => {
        const entry = this.pending.get(id);
        if (entry?.timer !== null && entry?.timer !== undefined) {
          clearTimeout(entry.timer);
        }
        this.pending.delete(id);
      };

      const finishResolve = (val: T) => {
        cleanup();
        resolve(val);
      };

      const finishReject = (err: Error) => {
        cleanup();
        reject(err);
      };

      const timer =
        this.requestTimeoutMs > 0
          ? setTimeout(() => {
              finishReject(new Error(`System request ${req.method} (${id}) timed out`));
            }, this.requestTimeoutMs)
          : null;

      this.pending.set(id, {
        timer,
        reject: finishReject,
        onEnvelope: (env) => {
          if (env.kind === 'error') {
            finishReject(new SystemProtocolError(env.result));
            return true;
          }
          try {
            finishResolve(extract(env));
          } catch (err) {
            finishReject(err instanceof Error ? err : new Error(String(err)));
          }
          return true;
        },
      });

      try {
        this.ws!.send(serialized);
      } catch (err) {
        finishReject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private async openSocketForGeneration(generation: number): Promise<void> {
    let url = this.options.url ?? resolveDefaultSystemWsUrl();
    let protocols = this.options.protocols;

    try {
      const resolvedAuth = this.options.getAuth ? await this.options.getAuth() : this.options.auth;
      if (this.disposed || this.manualClose || generation !== this.connectGeneration) {
        return;
      }
      if (resolvedAuth) {
        if (resolvedAuth.protocols !== undefined) {
          protocols = resolvedAuth.protocols;
        }
        if (resolvedAuth.token) {
          if (resolvedAuth.queryParam !== false) {
            url = appendTokenToUrl(url, resolvedAuth.queryParam ?? 'token', resolvedAuth.token);
          }
          if (resolvedAuth.subprotocolPrefix) {
            const bearerProto = `${resolvedAuth.subprotocolPrefix}${resolvedAuth.token}`;
            if (Array.isArray(protocols)) {
              protocols = [...protocols, bearerProto];
            } else if (typeof protocols === 'string') {
              protocols = [protocols, bearerProto];
            } else {
              protocols = [bearerProto];
            }
          }
        }
      }

      const socket = this.options.createWebSocket
        ? this.options.createWebSocket(url, protocols)
        : protocols !== undefined
          ? new WebSocket(url, protocols)
          : new WebSocket(url);

      if (this.disposed || this.manualClose || generation !== this.connectGeneration) {
        try {
          socket.close(1000, 'stale connect');
        } catch {
          // Ignore stale close error
        }
        return;
      }

      this.ws = socket;
      this.connecting = false;
      this.bindSocketHandlers(socket, generation);
    } catch (err) {
      this.connecting = false;
      if (this.disposed || this.manualClose || generation !== this.connectGeneration) {
        return;
      }
      const error = err instanceof Error ? err : new Error(String(err));
      this.emitError(error);
      this.scheduleReconnect(generation);
    }
  }

  private bindSocketHandlers(socket: WebSocketLike, generation: number): void {
    socket.onopen = () => {
      if (this.disposed || this.ws !== socket || generation !== this.connectGeneration) {
        return;
      }
      this.reconnectAttempt = 0;
      this.clearReconnectTimer();
      for (const waiter of [...this.openWaiters]) {
        waiter.resolve();
      }
      for (const handler of this.openHandlers) {
        handler();
      }
    };

    socket.onmessage = (ev: MessageEvent) => {
      if (this.disposed || this.ws !== socket || generation !== this.connectGeneration) {
        return;
      }
      if (typeof ev.data !== 'string') {
        return;
      }
      let envelope: SystemResponseEnvelope;
      try {
        envelope = JSON.parse(ev.data) as SystemResponseEnvelope;
      } catch (err) {
        this.emitError(err instanceof Error ? err : new Error(`Invalid JSON from /ws: ${String(err)}`));
        return;
      }
      this.handleEnvelope(envelope);
    };

    socket.onerror = () => {
      if (this.disposed || this.ws !== socket || generation !== this.connectGeneration) {
        return;
      }
      this.emitError(new Error('System WebSocket error'));
    };

    socket.onclose = (ev: CloseEvent) => {
      if (this.ws !== socket || generation !== this.connectGeneration) {
        return;
      }
      this.detachSocketHandlers(socket);
      this.ws = null;
      this.connecting = false;
      const code = typeof ev?.code === 'number' ? ev.code : 1006;
      const reason = typeof ev?.reason === 'string' ? ev.reason : '';
      this.rejectAllPending(new Error(`System WebSocket closed (${code})`));
      for (const handler of this.closeHandlers) {
        handler({ code, reason });
      }
      if (!this.disposed && !this.manualClose) {
        this.scheduleReconnect(generation);
      }
    };
  }

  private detachSocketHandlers(socket: WebSocketLike): void {
    socket.onopen = null;
    socket.onmessage = null;
    socket.onerror = null;
    socket.onclose = null;
  }

  private handleEnvelope(envelope: SystemResponseEnvelope): void {
    if (envelope.kind === 'spawn_output') {
      const stream = this.spawnStreams.get(envelope.result.stream_id);
      if (stream) {
        const bytes = decodeBase64(envelope.result.data_b64);
        if (envelope.result.is_stderr) {
          stream.callbacks?.onStderr?.(bytes);
        } else {
          stream.callbacks?.onStdout?.(bytes);
        }
      }
      return;
    }

    if (envelope.kind === 'spawn_exit') {
      const stream = this.spawnStreams.get(envelope.result.stream_id);
      if (stream) {
        this.spawnStreams.delete(envelope.result.stream_id);
        stream.callbacks?.onExit?.(envelope.result);
        stream.resolveExit(envelope.result);
      }
      return;
    }

    if (envelope.id !== null && envelope.id !== undefined) {
      const pending = this.pending.get(envelope.id);
      if (pending) {
        pending.onEnvelope(envelope);
        return;
      }
    }

    if (envelope.kind === 'error') {
      for (const handler of this.protocolErrorHandlers) {
        handler(envelope.result);
      }
      this.emitError(new SystemProtocolError(envelope.result));
    }
  }

  private scheduleReconnect(generation: number): void {
    if (this.disposed || this.manualClose || !this.autoReconnect) {
      return;
    }
    if (this.reconnectTimer !== null) {
      return;
    }
    const delayMs = computeReconnectDelayMs(
      this.reconnectAttempt,
      this.initialReconnectDelayMs,
      this.maxReconnectDelayMs,
      this.backoffFactor,
      this.jitterRatio,
      this.randomFn,
    );
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.disposed || this.manualClose || generation !== this.connectGeneration) {
        return;
      }
      this.connect();
    }, delayMs);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [, entry] of this.pending) {
      if (entry.timer !== null) {
        clearTimeout(entry.timer);
      }
      entry.reject(err);
    }
    this.pending.clear();

    for (const [, stream] of this.spawnStreams) {
      stream.callbacks?.onError?.(err);
      stream.rejectExit(err);
    }
    this.spawnStreams.clear();
  }

  private rejectAllOpenWaiters(err: Error): void {
    for (const waiter of [...this.openWaiters]) {
      waiter.reject(err);
    }
  }

  private emitError(err: Error): void {
    for (const handler of this.errorHandlers) {
      handler(err);
    }
  }
}
