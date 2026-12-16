import { decode, encode } from '@msgpack/msgpack';

const RPC_REQUEST = 0;
const RPC_RESPONSE = 1;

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
}

export class RpcClient {
  private ws: WebSocket | null = null;
  private nextMsgId = 1;
  private pending = new Map<number, PendingRequest>();
  private readonly options: RpcClientOptions;

  constructor(options: RpcClientOptions) {
    this.options = options;
  }

  connect(): void {
    const ws = new WebSocket(this.options.url);
    ws.binaryType = 'arraybuffer';

    ws.addEventListener('open', () => {
      this.options.onOpen?.();
    });

    ws.addEventListener('message', (event: MessageEvent) => {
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
      for (const [, req] of this.pending) {
        req.reject(new Error('WebSocket closed'));
      }
      this.pending.clear();
      this.options.onClose?.(event);
    });

    ws.addEventListener('error', (event) => {
      this.options.onError?.(event);
    });

    this.ws = ws;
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
      // Errors surface via socket close / reconnect in later epic
    });
  }

  close(): void {
    this.ws?.close();
    this.ws = null;
  }
}
