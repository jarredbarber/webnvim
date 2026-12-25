import { decodeBase64, encodeBase64 } from './base64';
import {
  JSONRPC_VERSION,
  resolveDefaultSystemWsUrl,
  type ErrorCode,
  type ProtocolError,
  type PtySize,
  type RequestId,
  type SockAddr,
  type SockKind,
  type SockOption,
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

export interface SystemWsClientOptions {
  url?: string;
  autoReconnect?: boolean;
  initialReconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  backoffFactor?: number;
  jitterRatio?: number;
  requestTimeoutMs?: number;
  createWebSocket?: (url: string) => WebSocketLike;
  random?: () => number;
}

export interface SpawnCallbacks {
  onStdout?: (data: Uint8Array) => void;
  onStderr?: (data: Uint8Array) => void;
  /** The process has exited, and its output is still open. `onExit` follows. */
  onProcessExit?: (result: SpawnExit) => void;
  onExit?: (result: SpawnExit) => void;
  /** A process on a pseudoterminal stopped or continued. */
  onState?: (stopped: boolean) => void;
  onError?: (err: Error) => void;
}

export interface SpawnHandle {
  readonly streamId: number;
  /** Resolves when the process runs. `ptyName` is the slave of a pseudoterminal on the host. */
  readonly started: Promise<{ ptyName: string | null }>;
  readonly exit: Promise<SpawnExit>;
  write: (data: Uint8Array | string, eof?: boolean) => Promise<void>;
  closeStdin: () => Promise<void>;
  kill: (signal?: SpawnSignal) => Promise<void>;
  resize: (size: PtySize) => Promise<void>;
  /** Lets the daemon read this much more output of a pseudoterminal. */
  consumed: (bytes: number) => Promise<void>;
  /** Closes the read end of an output. */
  closeOutput: (isStderr: boolean) => Promise<void>;
}

export interface SockCallbacks {
  onData: (data: Uint8Array, eof: boolean) => void;
  /** A datagram of a UDP socket. */
  onDatagram?: (data: Uint8Array, from: SockAddr) => void;
  /** A listener accepted a connection. Returns the callbacks of the connection. */
  onAccept: (handle: SockHandle, local: SockAddr, peer: SockAddr) => SockCallbacks;
}

export interface SockHandle {
  readonly streamId: number;
  write: (data: Uint8Array, eof: boolean) => Promise<void>;
  /** A datagram, to `addr` or to the address that the socket connected to. */
  send: (data: Uint8Array, addr: SockAddr | null) => Promise<void>;
  setOption: (option: SockOption) => Promise<void>;
  close: () => Promise<void>;
}

interface ActiveSpawnStream {
  callbacks?: SpawnCallbacks;
  resolveExit: (result: SpawnExit) => void;
  rejectExit: (err: Error) => void;
}

const textEncoder = new TextEncoder();

/** The daemon of an earlier connection held the socket, and has closed it. */
function lostConnection(): SystemProtocolError {
  return new SystemProtocolError({ code: 'io_error', message: 'ECONNRESET', retryable: false });
}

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
  private nextSockId = 1;

  private readonly pending = new Map<RequestId, PendingRequest>();
  private readonly spawnStreams = new Map<number, ActiveSpawnStream>();
  private readonly socks = new Map<number, SockCallbacks>();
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
    // A socket that is closing has not fired `onclose`, and after this it cannot.
    if (this.ws) {
      this.dropSocket(this.ws, 1006, '');
      // A close handler can have closed or connected the client.
      if (this.disposed || this.ws || this.connecting) return;
    }
    this.manualClose = false;
    this.clearReconnectTimer();
    const generation = ++this.connectGeneration;
    this.connecting = true;
    this.openSocketForGeneration(generation);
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

    const started = this.unaryRequest<{ ptyName: string | null }>(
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
          pty: params.pty ?? null,
        },
      },
      (env) => {
        if (env.kind === 'spawn_started') {
          return { ptyName: env.result.pty_name ?? null };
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

    const acked = (req: SystemRequest): Promise<void> =>
      this.unaryRequest<void>(req, (env) => {
        if (env.kind !== `${req.method}_ack`) {
          throw new Error(`Unexpected response kind for ${req.method}: ${env.kind}`);
        }
      });
    const writeStdin = (dataB64: string, eof: boolean): Promise<void> =>
      acked({ method: 'spawn_stdin', params: { stream_id: streamId, data_b64: dataB64, eof } });

    return {
      streamId,
      started,
      exit,
      write: async (data, eof = false) => writeStdin(encodeStdinToBase64(data), eof),
      closeStdin: () => writeStdin('', true),
      kill: (signal) =>
        acked({ method: 'spawn_kill', params: { stream_id: streamId, signal: signal ?? null } }),
      resize: (size) => acked({ method: 'spawn_resize', params: { stream_id: streamId, size } }),
      consumed: (bytes) =>
        acked({ method: 'spawn_consumed', params: { stream_id: streamId, bytes } }),
      closeOutput: (isStderr) =>
        acked({
          method: 'spawn_close_output',
          params: { stream_id: streamId, is_stderr: isStderr },
        }),
    };
  }

  /**
   * Binds, listens on, or connects a socket of the host. With `streamId` of an earlier `bind`, it
   * continues that socket.
   */
  openSocket(
    op: 'bind' | 'listen' | 'connect',
    addr: SockAddr,
    callbacks: SockCallbacks,
    kind: SockKind = 'stream',
    streamId = this.nextSockId++,
    // `opened` rejects with the errno name of the daemon as the message.
  ): SockHandle & { opened: Promise<{ local: SockAddr; peer: SockAddr | null }> } {
    this.socks.set(streamId, callbacks);
    const opened = this.unaryRequest(
      { method: `sock_${op}`, params: { stream_id: streamId, addr, kind } },
      (env) => {
        if (env.kind === 'sock_opened') return env.result;
        if (env.kind === 'sock_failed') {
          throw new SystemProtocolError({ code: 'io_error', message: env.result.errno, retryable: false });
        }
        throw new Error(`Unexpected response kind for sock_${op}: ${env.kind}`);
      },
    );
    opened.catch(() => this.socks.delete(streamId));
    return { ...this.sockHandle(streamId), opened };
  }

  /** Every address of `host`, and the port of `service`. */
  async resolve(
    host: string | null,
    service: string | null,
  ): Promise<{ addresses: string[]; port: number | null }> {
    return this.unaryRequest({ method: 'sock_resolve', params: { host, service } }, (env) =>
      env.kind === 'sock_resolved' ? env.result : { addresses: [], port: null },
    );
  }

  private sockHandle(streamId: number): SockHandle {
    const generation = this.connectGeneration;
    // The daemon of a later connection can give this id to another socket.
    const request = (req: SystemRequest, ignoreLost = false): Promise<void> =>
      generation === this.connectGeneration
        ? this.unaryRequest(req, (env) => {
            // The daemon reports an error of the socket, such as `EPIPE` for a write.
            if (env.kind === 'sock_failed') {
              throw new SystemProtocolError({
                code: 'io_error',
                message: env.result.errno,
                retryable: false,
              });
            }
          })
        : ignoreLost
          ? Promise.resolve()
          : Promise.reject(lostConnection());
    return {
      streamId,
      write: (data, eof) =>
        request({
          method: 'sock_write',
          params: { stream_id: streamId, data_b64: encodeStdinToBase64(data), eof },
        }),
      send: (data, addr) =>
        request({
          method: 'sock_send',
          params: { stream_id: streamId, addr, data_b64: encodeStdinToBase64(data) },
        }),
      setOption: (option) =>
        request({ method: 'sock_set_opt', params: { stream_id: streamId, option } }, true),
      close: () => {
        if (generation === this.connectGeneration) this.socks.delete(streamId);
        return request({ method: 'sock_close', params: { stream_id: streamId } }, true);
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

  private openSocketForGeneration(generation: number): void {
    const url = this.options.url ?? resolveDefaultSystemWsUrl();

    try {
      const socket = this.options.createWebSocket
        ? this.options.createWebSocket(url)
        : new WebSocket(url);

      this.ws = socket;
      this.connecting = false;
      this.bindSocketHandlers(socket, generation);
    } catch (err) {
      this.connecting = false;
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
      const code = typeof ev?.code === 'number' ? ev.code : 1006;
      const reason = typeof ev?.reason === 'string' ? ev.reason : '';
      this.dropSocket(socket, code, reason);
      if (!this.disposed && !this.manualClose) {
        this.scheduleReconnect(generation);
      }
    };
  }

  /** Forgets a lost connection and fails what was waiting on it. */
  private dropSocket(socket: WebSocketLike, code: number, reason: string): void {
    this.detachSocketHandlers(socket);
    this.ws = null;
    this.connecting = false;
    this.rejectAllPending(new Error(`System WebSocket closed (${code})`));
    for (const handler of this.closeHandlers) {
      handler({ code, reason });
    }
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

    if (envelope.kind === 'spawn_process_exit') {
      this.spawnStreams.get(envelope.result.stream_id)?.callbacks?.onProcessExit?.(envelope.result);
      return;
    }

    if (envelope.kind === 'spawn_state') {
      this.spawnStreams.get(envelope.result.stream_id)?.callbacks?.onState?.(envelope.result.stopped);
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

    if (envelope.kind === 'sock_data') {
      const { stream_id: id, data_b64: data, eof } = envelope.result;
      this.socks.get(id)?.onData(decodeBase64(data), eof);
      return;
    }

    if (envelope.kind === 'sock_datagram') {
      const { stream_id: id, from, data_b64: data } = envelope.result;
      this.socks.get(id)?.onDatagram?.(decodeBase64(data), from);
      return;
    }

    if (envelope.kind === 'sock_accept') {
      const { listener_id: listenerId, stream_id: id, local, peer } = envelope.result;
      const listener = this.socks.get(listenerId);
      // Without a listener, it was closed while this connection was on its way.
      if (listener) this.socks.set(id, listener.onAccept(this.sockHandle(id), local, peer));
      else void this.sockHandle(id).close().catch(() => {});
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

    // The daemon closes the sockets of a lost connection.
    for (const callbacks of this.socks.values()) callbacks.onData(new Uint8Array(0), true);
    this.socks.clear();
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
