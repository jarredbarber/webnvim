import { decodeBase64, encodeBase64 } from './base64';
import {
  JSONRPC_VERSION,
  resolveDefaultSystemWsUrl,
  type BaseRevision,
  type CanceledResult,
  type ErrorCode,
  type ExecDoneResult,
  type ExecOutputResult,
  type ExecRequestParams,
  type ExecResult,
  type FileMetadata,
  type ListResult,
  type ProtocolError,
  type ReadResult,
  type RemoveResult,
  type RenameResult,
  type RequestId,
  type SearchMatch,
  type SearchRequestParams,
  type SearchResult,
  type SpawnExit,
  type SpawnRequestParams,
  type SpawnSignal,
  type SystemRequest,
  type SystemRequestEnvelope,
  type SystemResponseEnvelope,
  type UnwatchAckResult,
  type WatchAckResult,
  type WatchEvent,
  type WriteCasResult,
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

export interface ExecStreamCallbacks {
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
  onOutput?: (chunk: ExecOutputResult) => void;
  onDone?: (result: ExecDoneResult) => void;
  onError?: (err: Error) => void;
  onCanceled?: () => void;
}

export interface ExecStreamOptions {
  timeoutMs?: number;
}

export interface ExecHandle {
  readonly requestId: RequestId;
  readonly promise: Promise<ExecResult>;
  cancel: () => Promise<CanceledResult>;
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
  private readonly watchEventHandlers = new Set<(event: WatchEvent) => void>();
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
    this.watchEventHandlers.clear();
    this.openHandlers.clear();
    this.closeHandlers.clear();
    this.errorHandlers.clear();
    this.protocolErrorHandlers.clear();
  }

  onWatchEvent(handler: (event: WatchEvent) => void): () => void {
    this.watchEventHandlers.add(handler);
    return () => this.watchEventHandlers.delete(handler);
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

  stat(uri: string): Promise<FileMetadata> {
    return this.unaryRequest({ method: 'stat', params: { uri } }, (env) => {
      if (env.kind === 'stat') return env.result;
      throw new Error(`Unexpected response kind for stat: ${env.kind}`);
    });
  }

  read(uri: string): Promise<ReadResult> {
    return this.unaryRequest({ method: 'read', params: { uri } }, (env) => {
      if (env.kind === 'read') return env.result;
      throw new Error(`Unexpected response kind for read: ${env.kind}`);
    });
  }

  writeCas(
    uri: string,
    expectedBase: BaseRevision | null,
    content: string,
  ): Promise<WriteCasResult> {
    return this.unaryRequest(
      {
        method: 'write_cas',
        params: { uri, expected_base: expectedBase, content },
      },
      (env) => {
        if (env.kind === 'write_cas_ok') {
          return {
            status: 'ok',
            uri: env.result.uri,
            base_revision: env.result.base_revision,
            metadata: env.result.metadata,
          };
        }
        if (env.kind === 'write_cas_conflict') {
          return {
            status: 'conflict',
            conflict: env.result,
          };
        }
        throw new Error(`Unexpected response kind for write_cas: ${env.kind}`);
      },
    );
  }

  list(uri: string, recursive = false): Promise<ListResult> {
    return this.unaryRequest({ method: 'list', params: { uri, recursive } }, (env) => {
      if (env.kind === 'list') return env.result;
      throw new Error(`Unexpected response kind for list: ${env.kind}`);
    });
  }

  rename(from: string, to: string): Promise<RenameResult> {
    return this.unaryRequest({ method: 'rename', params: { from, to } }, (env) => {
      if (env.kind === 'rename_ok') return env.result;
      throw new Error(`Unexpected response kind for rename: ${env.kind}`);
    });
  }

  remove(uri: string): Promise<RemoveResult> {
    return this.unaryRequest({ method: 'remove', params: { uri } }, (env) => {
      if (env.kind === 'remove_ok') return env.result;
      throw new Error(`Unexpected response kind for remove: ${env.kind}`);
    });
  }

  watch(uri: string, recursive = false): Promise<WatchAckResult> {
    return this.unaryRequest({ method: 'watch', params: { uri, recursive } }, (env) => {
      if (env.kind === 'watch_ack') return env.result;
      throw new Error(`Unexpected response kind for watch: ${env.kind}`);
    });
  }

  unwatch(uri: string): Promise<UnwatchAckResult> {
    return this.unaryRequest({ method: 'unwatch', params: { uri } }, (env) => {
      if (env.kind === 'unwatch_ack') return env.result;
      throw new Error(`Unexpected response kind for unwatch: ${env.kind}`);
    });
  }

  async cancel(targetId: RequestId): Promise<CanceledResult> {
    const res = await this.unaryRequest(
      { method: 'cancel', params: { target_id: targetId } },
      (env) => {
        if (env.kind === 'canceled') return env.result;
        throw new Error(`Unexpected response kind for cancel: ${env.kind}`);
      },
    );
    const pending = this.pending.get(res.target_id);
    if (pending) {
      pending.onEnvelope({
        jsonrpc: JSONRPC_VERSION,
        id: res.target_id,
        kind: 'canceled',
        result: res,
      });
    }
    return res;
  }

  search(
    params: SearchRequestParams,
    onMatch?: (match: SearchMatch) => void,
  ): Promise<SearchResult> {
    const matches: SearchMatch[] = [];
    return this.streamRequest(
      {
        method: 'search',
        params: {
          query: params.query,
          root: params.root ?? null,
          case_sensitive: params.case_sensitive ?? false,
          max_results: params.max_results ?? null,
        },
      },
      (env, resolve, reject) => {
        if (env.kind === 'search_match') {
          matches.push(env.result);
          onMatch?.(env.result);
          return false;
        }
        if (env.kind === 'search_done') {
          resolve({
            matches,
            total_matches: env.result.total_matches,
            truncated: env.result.truncated,
          });
          return true;
        }
        if (env.kind === 'canceled') {
          reject(new Error('Search canceled'));
          return true;
        }
        reject(new Error(`Unexpected response kind for search: ${env.kind}`));
        return true;
      },
    );
  }

  startExec(
    params: ExecRequestParams,
    callbacks?: ExecStreamCallbacks,
    options?: ExecStreamOptions,
  ): ExecHandle {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let cancelPromise: Promise<CanceledResult> | null = null;
    const timeoutMs =
      options?.timeoutMs ?? (this.options.requestTimeoutMs !== undefined ? this.requestTimeoutMs : 65_000);

    const { id, promise } = this.startStreamRequest<ExecResult>(
      {
        method: 'exec',
        params: {
          command: params.command,
          args: params.args ?? [],
          cwd: params.cwd ?? null,
        },
      },
      (env, resolve, reject) => {
        if (env.kind === 'exec_output') {
          stdout += env.result.stdout;
          stderr += env.result.stderr;
          if (env.result.stdout.length > 0) {
            callbacks?.onStdout?.(env.result.stdout);
          }
          if (env.result.stderr.length > 0) {
            callbacks?.onStderr?.(env.result.stderr);
          }
          callbacks?.onOutput?.(env.result);
          return false;
        }
        if (env.kind === 'exec_done') {
          settled = true;
          callbacks?.onDone?.(env.result);
          resolve({ stdout, stderr, exit_code: env.result.exit_code });
          return true;
        }
        if (env.kind === 'canceled') {
          settled = true;
          callbacks?.onCanceled?.();
          reject(
            new SystemProtocolError({
              code: 'canceled',
              message: 'Exec canceled',
              retryable: false,
            }),
          );
          return true;
        }
        const unexpected = new Error(`Unexpected response kind for exec: ${env.kind}`);
        settled = true;
        callbacks?.onError?.(unexpected);
        reject(unexpected);
        return true;
      },
      timeoutMs,
    );

    void promise.catch((err: unknown) => {
      if (!settled) {
        settled = true;
        callbacks?.onError?.(err instanceof Error ? err : new Error(String(err)));
      }
    });

    return {
      requestId: id,
      promise,
      cancel: () => {
        if (settled || id === -1) {
          return Promise.resolve({ target_id: id });
        }
        if (!cancelPromise) {
          cancelPromise = this.cancel(id);
        }
        return cancelPromise;
      },
    };
  }

  exec(
    params: ExecRequestParams,
    onOutput?: (chunk: ExecOutputResult) => void,
  ): Promise<ExecResult> {
    return this.startExec(params, onOutput ? { onOutput } : undefined).promise;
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
    return this.streamRequest<T>(req, (env, resolve, reject) => {
      try {
        resolve(extract(env));
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
      return true;
    });
  }

  private streamRequest<T>(
    req: SystemRequest,
    handler: (
      env: SystemResponseEnvelope,
      resolve: (value: T) => void,
      reject: (reason: Error) => void,
    ) => boolean,
    timeoutMs = this.requestTimeoutMs,
  ): Promise<T> {
    return this.startStreamRequest(req, handler, timeoutMs).promise;
  }

  private startStreamRequest<T>(
    req: SystemRequest,
    handler: (
      env: SystemResponseEnvelope,
      resolve: (value: T) => void,
      reject: (reason: Error) => void,
    ) => boolean,
    timeoutMs = this.requestTimeoutMs,
  ): { id: RequestId; promise: Promise<T> } {
    if (this.disposed) {
      return { id: -1, promise: Promise.reject(new Error('SystemWsClient disposed')) };
    }
    if (!this.isOpen() || !this.ws) {
      return { id: -1, promise: Promise.reject(new Error('System WebSocket is not connected')) };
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
      return { id: -1, promise: Promise.reject(err instanceof Error ? err : new Error(String(err))) };
    }

    const promise = new Promise<T>((resolve, reject) => {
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
        timeoutMs > 0
          ? setTimeout(() => {
              finishReject(new Error(`System request ${req.method} (${id}) timed out`));
            }, timeoutMs)
          : null;

      this.pending.set(id, {
        timer,
        reject: finishReject,
        onEnvelope: (env) => {
          if (env.kind === 'error') {
            finishReject(new SystemProtocolError(env.result));
            return true;
          }
          return handler(env, finishResolve, finishReject);
        },
      });

      try {
        this.ws!.send(serialized);
      } catch (err) {
        finishReject(err instanceof Error ? err : new Error(String(err)));
      }
    });

    return { id, promise };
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
    if (envelope.kind === 'watch_event') {
      for (const handler of this.watchEventHandlers) {
        handler(envelope.result);
      }
      return;
    }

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
