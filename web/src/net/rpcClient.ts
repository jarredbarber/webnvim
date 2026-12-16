import { decode, encode } from '@msgpack/msgpack';

const RPC_REQUEST = 0;
const RPC_RESPONSE = 1;

const DEFAULT_INITIAL_BACKOFF_MS = 250;
const DEFAULT_MAX_BACKOFF_MS = 15_000;
const DEFAULT_JITTER_RATIO = 0.25;
const DEFAULT_STALE_CONNECTING_MS = 2_000;

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
}

export interface RpcClientOptions {
  url: string;
  onBinaryFrame: (bytes: Uint8Array) => void;
  onOpen?: () => void;
  onClose?: (event: CloseEvent) => void;
  onError?: (event: Event) => void;
  autoReconnect?: boolean;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  jitterRatio?: number;
  staleConnectingMs?: number;
}

export class RpcClient {
  private ws: WebSocket | null = null;
  private connectStartedAt = 0;
  private nextMsgId = 1;
  private pending = new Map<number, PendingRequest>();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private intentionalClose = false;
  private lifecycleBound = false;
  private readonly options: RpcClientOptions;

  private readonly handleVisibilityChange = (): void => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      this.reconnectNow();
    }
  };

  private readonly handleOnline = (): void => {
    this.reconnectNow();
  };

  constructor(options: RpcClientOptions) {
    this.options = options;
  }

  connect(): void {
    this.intentionalClose = false;
    this.clearReconnectTimer();
    this.bindLifecycleListeners();

    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }

    this.openSocket();
  }

  reconnectNow(): void {
    if (this.intentionalClose || !this.autoReconnectEnabled()) {
      return;
    }
    if (this.ws) {
      if (this.ws.readyState === WebSocket.OPEN) {
        return;
      }
      if (this.ws.readyState === WebSocket.CONNECTING) {
        const staleMs = this.options.staleConnectingMs ?? DEFAULT_STALE_CONNECTING_MS;
        if (Date.now() - this.connectStartedAt < staleMs) {
          return;
        }
      }
    }

    this.clearReconnectTimer();
    this.reconnectAttempt = 0;
    this.openSocket();
  }

  getReconnectAttempt(): number {
    return this.reconnectAttempt;
  }

  isOpen(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  sendRequest(method: string, params: unknown[]): Promise<unknown> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('WebSocket is not open'));
    }
    const msgid = this.nextMsgId++;
    const payload = encode([RPC_REQUEST, msgid, method, params]);
    this.ws.send(payload);
    return new Promise((resolve, reject) => {
      this.pending.set(msgid, { resolve, reject });
    });
  }

  attachUi(cols: number, rows: number): Promise<unknown> {
    return this.sendRequest('nvim_ui_attach', [
      cols,
      rows,
      { ext_linegrid: true, rgb: true },
    ]);
  }

  tryResize(cols: number, rows: number): Promise<unknown> {
    return this.sendRequest('nvim_ui_try_resize', [cols, rows]);
  }

  sendInput(keys: string): void {
    if (!this.isOpen()) return;
    void this.sendRequest('nvim_input', [keys]).catch(() => {
      // Errors surface via socket close and automatic reconnect
    });
  }

  close(): void {
    this.intentionalClose = true;
    this.reconnectAttempt = 0;
    this.clearReconnectTimer();
    this.unbindLifecycleListeners();
    this.rejectAllPending('WebSocket closed');
    const prev = this.ws;
    this.ws = null;
    if (
      prev &&
      (prev.readyState === WebSocket.OPEN || prev.readyState === WebSocket.CONNECTING)
    ) {
      prev.close();
    }
  }

  private openSocket(): void {
    if (this.ws) {
      const stale = this.ws;
      this.ws = null;
      this.rejectAllPending('WebSocket replaced');
      if (
        stale.readyState === WebSocket.OPEN ||
        stale.readyState === WebSocket.CONNECTING
      ) {
        stale.close();
      }
    }

    const ws = new WebSocket(this.options.url);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    this.connectStartedAt = Date.now();

    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      this.reconnectAttempt = 0;
      this.clearReconnectTimer();
      this.options.onOpen?.();
    });

    ws.addEventListener('message', (event: MessageEvent) => {
      if (this.ws !== ws) return;
      if (!(event.data instanceof ArrayBuffer)) {
        return;
      }
      const bytes = new Uint8Array(event.data);
      // Fast check: RPC response is a 4-element Msgpack array [1, msgid, err, res] -> 0x94 0x01 ...
      if (bytes.length >= 4 && bytes[0] === 0x94 && bytes[1] === RPC_RESPONSE) {
        try {
          const decoded = decode(bytes);
          if (Array.isArray(decoded) && decoded.length >= 4 && decoded[0] === RPC_RESPONSE) {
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
        } catch {
          // Fall through to frame handler
        }
      }
      this.options.onBinaryFrame(bytes);
    });

    ws.addEventListener('close', (event) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.rejectAllPending('WebSocket closed');
      this.options.onClose?.(event);
      if (!this.intentionalClose && this.autoReconnectEnabled()) {
        this.scheduleReconnect();
      }
    });

    ws.addEventListener('error', (event) => {
      if (this.ws !== ws) return;
      this.options.onError?.(event);
    });
  }

  private autoReconnectEnabled(): boolean {
    return this.options.autoReconnect ?? true;
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null || this.intentionalClose) {
      return;
    }
    const attempt = this.reconnectAttempt;
    this.reconnectAttempt += 1;

    const initial = Math.max(1, this.options.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS);
    const max = Math.max(initial, this.options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS);
    const base = Math.min(max, initial * 2 ** attempt);
    const jitterRatio = Math.max(
      0,
      Math.min(1, this.options.jitterRatio ?? DEFAULT_JITTER_RATIO),
    );
    const jitter = jitterRatio === 0 ? 0 : (Math.random() * 2 - 1) * jitterRatio * base;
    const delayMs = Math.max(0, Math.min(max, Math.round(base + jitter)));

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.intentionalClose) return;
      if (
        this.ws &&
        (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
      ) {
        return;
      }
      this.openSocket();
    }, delayMs);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private rejectAllPending(message: string): void {
    for (const [, req] of this.pending) {
      req.reject(new Error(message));
    }
    this.pending.clear();
  }

  private bindLifecycleListeners(): void {
    if (this.lifecycleBound || !this.autoReconnectEnabled()) {
      return;
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.handleVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('online', this.handleOnline);
    }
    this.lifecycleBound = true;
  }

  private unbindLifecycleListeners(): void {
    if (!this.lifecycleBound) {
      return;
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.handleVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', this.handleOnline);
    }
    this.lifecycleBound = false;
  }
}
