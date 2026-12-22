import { decode as decodeMsgpack, encode as encodeMsgpack } from '@msgpack/msgpack';
import { expect, test } from '@playwright/test';
import {
  API_HEALTH_ROUTE,
  API_NVIM_CONFIG_ROUTE,
  SystemWsClient,
  WS_CLOSED,
  WS_CONNECTING,
  WS_OPEN,
  type WebSocketLike,
} from '../src/net';
import {
  SessionLifecycle,
  resolveHostFsFlag,
  type SessionCoreTarget,
  type SessionRuntime,
} from '../src/ui/sessionLifecycle';
import { MockRpcTransport } from './helpers';

class SpyRpcTransport extends MockRpcTransport {
  connectCalls = 0;
  closeCalls = 0;
  persistCalls = 0;

  override connect(): void {
    this.connectCalls += 1;
    super.connect();
  }

  override close(): void {
    this.closeCalls += 1;
    super.close();
  }

  persist(): void {
    this.persistCalls += 1;
  }
}

class MockWebSocket implements WebSocketLike {
  readyState = WS_CONNECTING;
  onopen: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  readonly sent: string[] = [];
  readonly url: string;
  closeCalls = 0;

  constructor(url: string) {
    this.url = url;
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closeCalls += 1;
    this.readyState = WS_CLOSED;
  }

  emitOpen(): void {
    this.readyState = WS_OPEN;
    this.onopen?.(new Event('open'));
  }
}

function createMockCore(): SessionCoreTarget & {
  clearStreamCalls: number;
  prepareReattachCalls: number;
} {
  const controlFrames: Uint8Array[] = [];
  return {
    clearStreamCalls: 0,
    prepareReattachCalls: 0,
    clear_rpc_stream() {
      this.clearStreamCalls += 1;
      controlFrames.length = 0;
    },
    prepare_reattach() {
      this.prepareReattachCalls += 1;
    },
    process_rpc_stream(chunk: Uint8Array) {
      if (chunk.length > 0) {
        controlFrames.push(chunk);
      }
      return false;
    },
    pending_non_redraw_count() {
      return controlFrames.length;
    },
    pop_non_redraw_frame() {
      return controlFrames.shift() ?? new Uint8Array(0);
    },
    mode_id() {
      return 0;
    },
    mode_name() {
      return 'normal';
    },
    needs_multigrid_resync() {
      return false;
    },
  };
}

function createMockRuntime(core = createMockCore()): SessionRuntime {
  return {
    core,
    prepareAttach: () => ({ cols: 80, rows: 24 }),
    getGridSize: () => ({ cols: 80, rows: 24 }),
    scheduleRender: () => {},
  };
}

function createQuickProbeFetch(workspaceRoot = '/tmp/workspace'): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url === API_HEALTH_ROUTE) {
      return new Response(JSON.stringify({ status: 'ok', workspace_root: workspaceRoot }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === API_NVIM_CONFIG_ROUTE) {
      return new Response(JSON.stringify({ files: { 'init.lua': '-- test' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
}

function createSpySystemWsClient(): {
  client: SystemWsClient;
  sockets: MockWebSocket[];
  getDisposeCalls: () => number;
} {
  const sockets: MockWebSocket[] = [];
  const client = new SystemWsClient({
    url: 'ws://127.0.0.1:9999/ws',
    autoReconnect: false,
    createWebSocket: (url) => {
      const ws = new MockWebSocket(url);
      sockets.push(ws);
      return ws;
    },
  });
  let disposeCalls = 0;
  const origDispose = client.dispose.bind(client);
  client.dispose = () => {
    disposeCalls += 1;
    origDispose();
  };
  return { client, sockets, getDisposeCalls: () => disposeCalls };
}

function trackTimers(): {
  activeIntervals: Set<ReturnType<typeof setInterval>>;
  activeTimeouts: Set<ReturnType<typeof setTimeout>>;
  restore: () => void;
} {
  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const activeIntervals = new Set<ReturnType<typeof setInterval>>();
  const activeTimeouts = new Set<ReturnType<typeof setTimeout>>();

  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    const id = origSetInterval(...args);
    activeIntervals.add(id);
    return id;
  }) as typeof setInterval;
  globalThis.clearInterval = ((id?: ReturnType<typeof setInterval>) => {
    if (id !== undefined) {
      activeIntervals.delete(id);
    }
    return origClearInterval(id);
  }) as typeof clearInterval;

  globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
    const id = origSetTimeout(...args);
    activeTimeouts.add(id);
    return id;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
    if (id !== undefined) {
      activeTimeouts.delete(id);
    }
    return origClearTimeout(id);
  }) as typeof clearTimeout;

  return {
    activeIntervals,
    activeTimeouts,
    restore: () => {
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    },
  };
}

test('SessionLifecycle disposes cleanly mid-probe before fetch resolves', async () => {
  const timers = trackTimers();
  try {
    const transport = new SpyRpcTransport();
    const { client: systemWs, getDisposeCalls } = createSpySystemWsClient();
    const abortSignals: AbortSignal[] = [];

    const hangingFetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.signal) {
        abortSignals.push(init.signal);
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(new DOMException('Aborted', 'AbortError')),
          { once: true },
        );
      });
    }) as typeof fetch;

    const session = new SessionLifecycle({
      transport,
      systemWsClient: systemWs,
      fetch: hangingFetch,
    });

    const startPromise = session.start(createMockRuntime());
    expect(abortSignals.length).toBeGreaterThanOrEqual(2);
    expect(abortSignals.every((s) => !s.aborted)).toBe(true);

    session.dispose();
    await startPromise;

    expect(session.isDisposed()).toBe(true);
    expect(session.getStatus()).toBe('disposed');
    expect(abortSignals.every((s) => s.aborted)).toBe(true);
    expect(transport.connectCalls).toBe(0);
    expect(getDisposeCalls()).toBe(1);
    expect(systemWs.isDisposed()).toBe(true);
    expect(timers.activeIntervals.size).toBe(0);
  } finally {
    timers.restore();
  }
});

test('SessionLifecycle disposes cleanly after rpc.connect() before worker ready', async () => {
  const timers = trackTimers();
  try {
    const transport = new SpyRpcTransport();
    const { client: systemWs, getDisposeCalls } = createSpySystemWsClient();
    const session = new SessionLifecycle({
      transport,
      systemWsClient: systemWs,
      fetch: createQuickProbeFetch('/tmp/ws-pre-ready'),
    });

    await session.start(createMockRuntime());
    expect(transport.connectCalls).toBe(1);
    expect(session.isConnected()).toBe(false);

    session.dispose();

    expect(session.isDisposed()).toBe(true);
    expect(transport.closeCalls).toBe(1);
    expect(transport.persistCalls).toBe(1);
    expect(getDisposeCalls()).toBe(1);
    expect(systemWs.isDisposed()).toBe(true);
    expect(timers.activeIntervals.size).toBe(0);

    // Late ready event after dispose must not attach UI or mark connected
    transport.emitReady();
    expect(transport.sent.length).toBe(0);
    expect(session.isConnected()).toBe(false);
  } finally {
    timers.restore();
  }
});

test('SessionLifecycle disposes cleanly mid-attachUi without post-dispose lua or timers', async () => {
  const timers = trackTimers();
  try {
    const transport = new SpyRpcTransport();
    const { client: systemWs, getDisposeCalls } = createSpySystemWsClient();
    const session = new SessionLifecycle({
      transport,
      systemWsClient: systemWs,
      fetch: createQuickProbeFetch('/tmp/ws-mid-attach'),
    });

    await session.start(createMockRuntime());
    transport.emitReady();

    // nvim_ui_attach should be in flight, not yet answered
    expect(transport.sent.length).toBe(1);
    const attachReq = decodeMsgpack(transport.sent[0]) as [number, number, string, unknown[]];
    expect(attachReq[0]).toBe(0);
    expect(attachReq[2]).toBe('nvim_ui_attach');
    expect(session.isConnected()).toBe(false);

    session.dispose();

    // Even if a late response frame arrives, it must not set connected or push workspace root
    const lateResponse = encodeMsgpack([1, attachReq[1], null, null]);
    transport.emitBytes(lateResponse);
    await Promise.resolve();

    expect(session.isDisposed()).toBe(true);
    expect(session.isConnected()).toBe(false);
    expect(transport.sent.length).toBe(1); // no nvim_exec_lua sent
    expect(transport.closeCalls).toBe(1);
    expect(transport.persistCalls).toBe(1);
    expect(getDisposeCalls()).toBe(1);
    expect(systemWs.isDisposed()).toBe(true);
    expect(timers.activeIntervals.size).toBe(0);
    expect(timers.activeTimeouts.size).toBe(0);
  } finally {
    timers.restore();
  }
});

test('SessionLifecycle.dispose() is idempotent across repeated calls', async () => {
  const timers = trackTimers();
  try {
    const transport = new SpyRpcTransport();
    const { client: systemWs, getDisposeCalls } = createSpySystemWsClient();
    const session = new SessionLifecycle({
      transport,
      systemWsClient: systemWs,
      fetch: createQuickProbeFetch('/tmp/ws-idempotent'),
    });

    await session.start(createMockRuntime());
    session.dispose();
    session.dispose();

    expect(session.isDisposed()).toBe(true);
    expect(session.getStatus()).toBe('disposed');
    expect(transport.closeCalls).toBe(1);
    expect(transport.persistCalls).toBe(1);
    expect(getDisposeCalls()).toBe(1);
    expect(timers.activeIntervals.size).toBe(0);
  } finally {
    timers.restore();
  }
});

test('SessionLifecycle tracks exit and close state cleanly', async () => {
  const transport = new SpyRpcTransport();
  const { client: systemWs } = createSpySystemWsClient();
  const core = createMockCore();
  const exitCodes: number[] = [];
  let closeCount = 0;

  const session = new SessionLifecycle({
    transport,
    systemWsClient: systemWs,
    fetch: createQuickProbeFetch('/tmp/ws-exit'),
    onExit: (code) => exitCodes.push(code),
    onClose: () => {
      closeCount += 1;
    },
  });

  await session.start(createMockRuntime(core));
  transport.emitReady();
  const attachReq = decodeMsgpack(transport.sent[0]) as [number, number, string, unknown[]];
  transport.emitBytes(encodeMsgpack([1, attachReq[1], null, null]));
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(session.isConnected()).toBe(true);
  expect(session.getStatus()).toBe('connected');

  transport.emitExit(42);
  expect(exitCodes).toEqual([42]);
  expect(closeCount).toBe(1);
  expect(session.getExitCode()).toBe(42);
  expect(session.getStatus()).toBe('exited');
  expect(session.isConnected()).toBe(false);
  expect(core.clearStreamCalls).toBe(2); // once on open, once on close

  session.dispose();
  expect(session.getStatus()).toBe('disposed');
});

test('SessionLifecycle replies with RPC error on request handler throw and supports flushWatches', async () => {
  const transport = new SpyRpcTransport();
  const { client: systemWs } = createSpySystemWsClient();
  const session = new SessionLifecycle({
    transport,
    systemWsClient: systemWs,
    fetch: createQuickProbeFetch('/tmp/ws-req-err'),
    isClipboardSyncEnabled: () => {
      throw new Error('clipboard sync exploded');
    },
  });

  // Before start, flushWatches resolves cleanly
  await expect(session.flushWatches()).resolves.toBeUndefined();

  await session.start(createMockRuntime());
  transport.emitReady();
  const attachReq = decodeMsgpack(transport.sent[0]) as [number, number, string, unknown[]];
  transport.emitBytes(encodeMsgpack([1, attachReq[1], null, null]));
  await new Promise((resolve) => setTimeout(resolve, 0));

  // flushWatches resolves cleanly with no pending watch dispatches
  await expect(session.flushWatches()).resolves.toBeUndefined();

  // Incoming RPC request whose handler throws must reply with an RPC error instead of hanging
  const msgid = 77;
  transport.emitBytes(encodeMsgpack([0, msgid, 'webnvim_clipboard_get', []]));
  await new Promise((resolve) => setTimeout(resolve, 0));

  const decodedSent = transport.sent.map((bytes) => decodeMsgpack(bytes) as unknown[]);
  const rpcResp = decodedSent.find((msg) => msg[0] === 1 && msg[1] === msgid);
  expect(rpcResp).toEqual([1, msgid, 'clipboard sync exploded', null]);

  session.dispose();
  await expect(session.flushWatches()).resolves.toBeUndefined();
});

test('SessionLifecycle resolves and exposes hostFs flag option', () => {
  expect(resolveHostFsFlag()).toBe(false);
  expect(resolveHostFsFlag({ hostFs: false })).toBe(false);
  expect(resolveHostFsFlag({ hostFs: true })).toBe(true);

  const defaultSession = new SessionLifecycle({ systemWsUrl: false });
  expect(defaultSession.isHostFsEnabled()).toBe(false);
  defaultSession.dispose();

  const hostFsSession = new SessionLifecycle({ systemWsUrl: false, hostFs: true });
  expect(hostFsSession.isHostFsEnabled()).toBe(true);
  hostFsSession.dispose();
});
