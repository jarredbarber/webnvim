import { test, expect } from '@playwright/test';
import {
  SystemProtocolError,
  SystemWsClient,
  WS_CLOSED,
  WS_CLOSING,
  WS_CONNECTING,
  WS_OPEN,
  computeReconnectDelayMs,
  type WebSocketLike,
} from '../src/net';

class MockWebSocket implements WebSocketLike {
  readyState = WS_CONNECTING;
  onopen: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  readonly sent: string[] = [];
  readonly url: string;
  closeCalls: Array<{ code?: number; reason?: string }> = [];

  constructor(url: string) {
    this.url = url;
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
    this.readyState = WS_CLOSED;
  }

  emitOpen(): void {
    this.readyState = WS_OPEN;
    this.onopen?.(new Event('open'));
  }

  emitMessage(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
  }

  emitClose(code = 1006, reason = 'abnormal'): void {
    this.readyState = WS_CLOSED;
    this.onclose?.({ code, reason } as CloseEvent);
  }
}

test('SystemWsClient correlates spawn requests, protocol errors, and reconnects with backoff', async () => {
  const sockets: MockWebSocket[] = [];
  const client = new SystemWsClient({
    url: 'ws://127.0.0.1:3000/ws',
    initialReconnectDelayMs: 25,
    maxReconnectDelayMs: 100,
    jitterRatio: 0,
    createWebSocket: (url) => {
      const ws = new MockWebSocket(url);
      sockets.push(ws);
      return ws;
    },
  });

  client.connect();
  await expect.poll(() => sockets.length).toBe(1);
  expect(sockets[0].url).toBe('ws://127.0.0.1:3000/ws');

  sockets[0].emitOpen();
  expect(client.isOpen()).toBe(true);

  // Spawn correlation + protocol error mapping
  const errHandle = client.spawn({ command: 'bad-cmd', closeStdin: true });
  const req1 = JSON.parse(sockets[0].sent[0]) as { id: number; method: string };
  expect(req1.method).toBe('spawn_start');
  sockets[0].emitMessage({
    jsonrpc: '2.0',
    id: req1.id,
    kind: 'error',
    result: {
      code: 'not_found',
      message: 'no such directory',
      retryable: false,
    },
  });
  await expect(errHandle.started).rejects.toBeInstanceOf(SystemProtocolError);
  await expect(errHandle.exit).rejects.toBeInstanceOf(SystemProtocolError);

  // Backoff delay computation
  expect(computeReconnectDelayMs(0, 100, 1000, 2, 0, () => 0.5)).toBe(100);
  expect(computeReconnectDelayMs(2, 100, 1000, 2, 0.25, () => 1)).toBe(500);
  expect(computeReconnectDelayMs(5, 100, 1000, 2, 0, () => 0.5)).toBe(1000);

  // Unexpected close triggers reconnect
  sockets[0].emitClose(1006, 'drop');
  await expect.poll(() => sockets.length).toBe(2);
  sockets[1].emitOpen();
  expect(client.isOpen()).toBe(true);

  // Dispose stops reconnect and rejects pending
  const inflight = client.spawn({ command: 'cat' });
  client.dispose();
  await expect(inflight.started).rejects.toThrow(/closed|disposed/i);
  await expect(inflight.exit).rejects.toThrow(/closed|disposed/i);
  expect(client.isDisposed()).toBe(true);
});

test('SystemWsClient.connect() over a closing socket fails what waited on it', async () => {
  const sockets: MockWebSocket[] = [];
  const client = new SystemWsClient({
    url: 'ws://127.0.0.1:3000/ws',
    createWebSocket: (url) => {
      const ws = new MockWebSocket(url);
      sockets.push(ws);
      return ws;
    },
  });
  let closed = 0;
  client.onClose(() => closed++);
  client.connect();
  sockets[0].emitOpen();
  const job = client.spawn({ command: 'cat', closeStdin: false });
  const exit = Promise.all([
    expect(job.started).rejects.toThrow('System WebSocket closed'),
    expect(job.exit).rejects.toThrow('System WebSocket closed'),
  ]);

  sockets[0].readyState = WS_CLOSING;
  client.connect();
  await exit;
  expect(sockets.length).toBe(2);
  expect(closed).toBe(1);
  client.close();
});
