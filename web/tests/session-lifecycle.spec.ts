import { decode as decodeMsgpack, encode as encodeMsgpack } from '@msgpack/msgpack';
import { expect, test } from '@playwright/test';
import { KeyboardController } from '../src/input';
import {
  API_HEALTH_ROUTE,
  SystemWsClient,
  WS_CLOSED,
  WS_CONNECTING,
  WS_OPEN,
  WorkerTransport,
  type WebSocketLike,
} from '../src/net';
import { describeSessionEnd } from '../src/ui/exitOverlay';
import { LoadingOverlay } from '../src/ui/loadingOverlay';
import {
  SessionLifecycle,
  type SessionCoreTarget,
  type SessionRuntime,
} from '../src/ui/sessionLifecycle';
import { MockRpcTransport, MockWorker } from './helpers';

class SpyRpcTransport extends MockRpcTransport {
  connectCalls = 0;
  closeCalls = 0;

  override connect(): void {
    this.connectCalls += 1;
    super.connect();
  }

  override close(): void {
    this.closeCalls += 1;
    super.close();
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
} {
  const controlFrames: Uint8Array[] = [];
  return {
    clearStreamCalls: 0,
    clear_rpc_stream() {
      this.clearStreamCalls += 1;
      controlFrames.length = 0;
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
    title_id() {
      return 0;
    },
    title() {
      return '';
    },
    bell_count() {
      return 0;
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
    const [fn, delay, ...rest] = args;
    let id: ReturnType<typeof setTimeout>;
    const wrapped =
      typeof fn === 'function'
        ? (...cbArgs: unknown[]) => {
            activeTimeouts.delete(id);
            (fn as (...innerArgs: unknown[]) => void)(...cbArgs);
          }
        : fn;
    id = origSetTimeout(wrapped as Parameters<typeof setTimeout>[0], delay, ...rest);
    activeTimeouts.add(id);
    return id;
  }) as unknown as typeof setTimeout;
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
    expect(abortSignals.length).toBeGreaterThanOrEqual(1);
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
  expect(core.clearStreamCalls).toBe(1); // once on close

  session.dispose();
  expect(session.getStatus()).toBe('disposed');
});

test('SessionLifecycle replies with RPC error on request handler throw', async () => {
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

  await session.start(createMockRuntime());
  transport.emitReady();
  const attachReq = decodeMsgpack(transport.sent[0]) as [number, number, string, unknown[]];
  transport.emitBytes(encodeMsgpack([1, attachReq[1], null, null]));
  await new Promise((resolve) => setTimeout(resolve, 0));

  // Incoming RPC request whose handler throws must reply with an RPC error instead of hanging
  const msgid = 77;
  transport.emitBytes(encodeMsgpack([0, msgid, 'webnvim_clipboard_get', []]));
  await new Promise((resolve) => setTimeout(resolve, 0));

  const decodedSent = transport.sent.map((bytes) => decodeMsgpack(bytes) as unknown[]);
  const rpcResp = decodedSent.find((msg) => msg[0] === 1 && msg[1] === msgid);
  expect(rpcResp).toEqual([1, msgid, 'clipboard sync exploded', null]);

  session.dispose();
});

async function connectWorkerSession(options?: {
  onExit?: (code: number) => void;
  onClose?: () => void;
  onError?: (message: string) => void;
  isClipboardSyncEnabled?: () => boolean;
}): Promise<{
  session: SessionLifecycle;
  transport: WorkerTransport;
  worker: MockWorker;
  systemWs: SystemWsClient;
  timers: ReturnType<typeof trackTimers>;
}> {
  const timers = trackTimers();
  const workers: MockWorker[] = [];
  const transport = new WorkerTransport({
    createWorker: () => {
      const w = new MockWorker();
      workers.push(w);
      return w;
    },
  });
  const { client: systemWs } = createSpySystemWsClient();
  const session = new SessionLifecycle({
    transport,
    systemWsClient: systemWs,
    fetch: createQuickProbeFetch('/tmp/ws-worker'),
    onExit: options?.onExit,
    onClose: options?.onClose,
    onError: options?.onError,
    isClipboardSyncEnabled: options?.isClipboardSyncEnabled,
  });

  const core = createMockCore();
  await session.start(createMockRuntime(core));
  const worker = workers[0];
  expect(worker).toBeDefined();

  // Emit worker ready and answer nvim_ui_attach
  worker.emitMessage({ type: 'ready' });
  const initMsg = worker.posted[0] as { sab: SharedArrayBuffer; cap: number };
  const ringState = new Int32Array(initMsg.sab, 0, 3);
  const ringData = new Uint8Array(initMsg.sab, 12, initMsg.cap);
  const head = Atomics.load(ringState, 0);
  const tail = Atomics.load(ringState, 1);
  const attachFrame = ringData.slice(tail, head);
  const attachReq = decodeMsgpack(attachFrame) as [number, number, string, unknown[]];
  expect(attachReq[2]).toBe('nvim_ui_attach');

  const attachResp = encodeMsgpack([1, attachReq[1], null, null]);
  worker.emitMessage({ type: 'stdout', bytes: attachResp });
  await new Promise((resolve) => setTimeout(resolve, 0));

  return { session, transport, worker, systemWs, timers };
}

test('SessionLifecycle transitions to error, clears timers, terminates worker, and reports disconnected on post-connect worker error', async () => {
  const errors: string[] = [];
  let closeCalls = 0;
  const { session, transport, worker, timers } = await connectWorkerSession({
    onError: (msg) => errors.push(msg),
    onClose: () => {
      closeCalls += 1;
    },
  });

  try {
    expect(session.isConnected()).toBe(true);
    expect(session.getStatus()).toBe('connected');
    expect(timers.activeIntervals.size).toBe(0);

    worker.emitMessage({ type: 'error', message: 'RuntimeError: memory access out of bounds' });

    expect(errors).toEqual(['RuntimeError: memory access out of bounds']);
    expect(closeCalls).toBe(1);
    expect(session.isConnected()).toBe(false);
    expect(session.getStatus()).toBe('error');
    expect(session.getLastError()).toBe('RuntimeError: memory access out of bounds');
    expect(transport.isOpen()).toBe(false);
    expect(worker.terminated).toBe(true);
    expect(timers.activeIntervals.size).toBe(0);
    expect(timers.activeTimeouts.size).toBe(0);
  } finally {
    session.dispose();
    timers.restore();
  }
});

test('SessionLifecycle transitions to error on post-connect worker.onerror and terminates worker', async () => {
  const errors: string[] = [];
  const { session, transport, worker, timers } = await connectWorkerSession({
    onError: (msg) => errors.push(msg),
  });

  try {
    expect(session.isConnected()).toBe(true);
    worker.emitError('Uncaught worker crash');

    expect(errors).toEqual(['Uncaught worker crash']);
    expect(session.isConnected()).toBe(false);
    expect(session.getStatus()).toBe('error');
    expect(session.getLastError()).toBe('Uncaught worker crash');
    expect(transport.isOpen()).toBe(false);
    expect(worker.terminated).toBe(true);
    expect(timers.activeIntervals.size).toBe(0);
  } finally {
    session.dispose();
    timers.restore();
  }
});

test('SessionLifecycle handles synchronous rpc.connect() failure without leaking timers', async () => {
  const timers = trackTimers();
  try {
    const transport = new SpyRpcTransport();
    transport.connect = () => {
      const msg = 'SharedArrayBuffer is unavailable';
      transport.emitError(msg);
      throw new Error(msg);
    };
    const { client: systemWs, sockets } = createSpySystemWsClient();
    const errors: string[] = [];

    const session = new SessionLifecycle({
      transport,
      systemWsClient: systemWs,
      fetch: createQuickProbeFetch('/tmp/ws-sync-connect-err'),
      onError: (msg) => errors.push(msg),
    });

    await session.start(createMockRuntime());

    expect(session.isConnected()).toBe(false);
    expect(session.getStatus()).toBe('error');
    expect(session.getLastError()).toBe('SharedArrayBuffer is unavailable');
    expect(errors).toEqual(['SharedArrayBuffer is unavailable']);
    expect(sockets.length).toBe(0);
    expect(timers.activeIntervals.size).toBe(0);
    expect(timers.activeTimeouts.size).toBe(0);

    session.dispose();
  } finally {
    timers.restore();
  }
});

test('SessionLifecycle stays connected on non-fatal RPC handler error while WorkerTransport remains open', async () => {
  const errors: string[] = [];
  const { session, transport, worker, timers } = await connectWorkerSession({
    onError: (msg) => errors.push(msg),
    isClipboardSyncEnabled: () => {
      throw new Error('transient clipboard error');
    },
  });

  try {
    expect(session.isConnected()).toBe(true);
    // Simulate incoming RPC request whose sync/async handler errors while transport stays open
    worker.emitMessage({
      type: 'stdout',
      bytes: encodeMsgpack([0, 99, 'webnvim_clipboard_get', []]),
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Also emit non-fatal oversized queue error directly on transport while open
    expect(transport.send(new Uint8Array(32 * 1024 * 1024))).toBe(false);

    expect(session.isConnected()).toBe(true);
    expect(session.getStatus()).toBe('connected');
    expect(worker.terminated).toBe(false);
    expect(timers.activeIntervals.size).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    session.dispose();
    timers.restore();
  }
});

test('WorkerTransport terminates worker on exited event without posting shutdown', async () => {
  const workers: MockWorker[] = [];
  const transport = new WorkerTransport({
    createWorker: () => {
      const w = new MockWorker();
      workers.push(w);
      return w;
    },
  });

  const exits: number[] = [];
  transport.onExit((code) => exits.push(code));
  transport.connect();
  const w = workers[0];
  w.emitMessage({ type: 'ready' });
  const postedBeforeExit = w.posted.length;

  w.emitMessage({ type: 'exited', code: 0 });
  expect(exits).toEqual([0]);
  expect(transport.isOpen()).toBe(false);
  expect(w.terminated).toBe(true);
  expect(w.posted.length).toBe(postedBeforeExit);
});

test('SessionLifecycle sets connected=false inside onExit(0) and clears timers', async () => {
  let connectedDuringExit: boolean | null = null;
  let exitCodeObserved: number | null = null;
  const { session, worker, timers } = await connectWorkerSession({
    onExit: (code) => {
      exitCodeObserved = code;
      connectedDuringExit = session.isConnected();
    },
  });

  try {
    worker.emitMessage({ type: 'exited', code: 0 });
    expect(exitCodeObserved).toBe(0);
    expect(connectedDuringExit).toBe(false);
    expect(session.isConnected()).toBe(false);
    expect(session.getStatus()).toBe('exited');
    expect(session.getExitCode()).toBe(0);
    expect(timers.activeIntervals.size).toBe(0);
  } finally {
    session.dispose();
    timers.restore();
  }
});

test('KeyboardController blur() and isPaused allow Enter/Space activation without forwarding to dead session', () => {
  const listeners = new Map<string, Set<(ev: unknown) => void>>();
  const target = {
    addEventListener(type: string, cb: (ev: unknown) => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(cb);
    },
    removeEventListener(type: string, cb: (ev: unknown) => void) {
      listeners.get(type)?.delete(cb);
    },
    emit(type: string, event: Record<string, unknown>) {
      let defaultPrevented = false;
      let propagationStopped = false;
      const ev = {
        preventDefault() {
          defaultPrevented = true;
        },
        stopPropagation() {
          propagationStopped = true;
        },
        ...event,
      };
      for (const cb of [...(listeners.get(type) ?? [])]) {
        cb(ev);
      }
      return { defaultPrevented, propagationStopped };
    },
  };

  let blurCalls = 0;
  let focusCalls = 0;
  const inputElement = {
    value: 'x',
    addEventListener: () => {},
    removeEventListener: () => {},
    focus: () => {
      focusCalls += 1;
    },
    blur: () => {
      blurCalls += 1;
    },
  };

  const origDoc = (globalThis as { document?: unknown }).document;
  (globalThis as { document: unknown }).document = {
    activeElement: inputElement,
    addEventListener: () => {},
    removeEventListener: () => {},
    visibilityState: 'visible',
  };

  const sent: string[] = [];
  let paused = false;
  const controller = new KeyboardController({
    target: target as unknown as Window,
    inputElement: inputElement as unknown as HTMLTextAreaElement,
    onInput: (keys) => sent.push(keys),
    keyboardLock: false,
    isPaused: () => paused,
  });

  try {
    controller.focus();
    expect(focusCalls).toBe(1);

    const activeEnter = target.emit('keydown', {
      key: 'Enter',
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      metaKey: false,
      target: inputElement,
    });
    expect(activeEnter.defaultPrevented).toBe(true);
    expect(sent).toEqual(['<CR>']);

    paused = true;
    controller.blur();
    expect(blurCalls).toBe(1);
    expect(inputElement.value).toBe('');

    controller.focus();
    expect(focusCalls).toBe(1); // does not re-focus while paused

    const pausedEnter = target.emit('keydown', {
      key: 'Enter',
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      metaKey: false,
      target: null,
    });
    const pausedSpace = target.emit('keydown', {
      key: ' ',
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      metaKey: false,
      target: null,
    });
    expect(pausedEnter.defaultPrevented).toBe(false);
    expect(pausedEnter.propagationStopped).toBe(false);
    expect(pausedSpace.defaultPrevented).toBe(false);
    expect(pausedSpace.propagationStopped).toBe(false);
    expect(sent).toEqual(['<CR>']);
  } finally {
    controller.dispose();
    (globalThis as { document?: unknown }).document = origDoc;
  }
});

test('describeSessionEnd distinguishes clean exit from non-zero exit, fatal error, and unexpected close', () => {
  const clean = describeSessionEnd({ status: 'exited', exitCode: 0, lastError: null });
  expect(clean.kind).toBe('exited');
  expect(clean.title).toMatch(/exited/i);

  const nonZero = describeSessionEnd({ status: 'exited', exitCode: 1, lastError: null });
  expect(nonZero.kind).toBe('error');
  expect(nonZero.message).toContain('1');
  expect(nonZero.title).not.toBe(clean.title);

  const crashed = describeSessionEnd({
    status: 'error',
    exitCode: null,
    lastError: 'RuntimeError: unreachable',
  });
  expect(crashed.kind).toBe('error');
  expect(crashed.message).toContain('RuntimeError: unreachable');
  expect(crashed.title).not.toBe(clean.title);

  const closed = describeSessionEnd({ status: 'closed', exitCode: null, lastError: null });
  expect(closed.kind).toBe('error');
  expect(closed.title).not.toBe(clean.title);
});

test('MouseController ignores click, pointerdown, and wheel when isPaused() is true', async () => {
  const { MouseController } = await import('../src/input');
  const listeners = new Map<string, Set<(ev: unknown) => void>>();
  const canvas = {
    addEventListener(type: string, cb: (ev: unknown) => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(cb);
    },
    removeEventListener(type: string, cb: (ev: unknown) => void) {
      listeners.get(type)?.delete(cb);
    },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
    focus: () => {},
  };
  const emit = (type: string, extra: Record<string, unknown>) => {
    let defaultPrevented = false;
    const ev = {
      preventDefault() {
        defaultPrevented = true;
      },
      clientX: 10,
      clientY: 10,
      ...extra,
    };
    for (const cb of [...(listeners.get(type) ?? [])]) {
      cb(ev);
    }
    return { defaultPrevented };
  };

  let paused = false;
  let focusCalls = 0;
  const mouseEvents: unknown[] = [];
  const controller = new MouseController({
    canvas: canvas as unknown as HTMLCanvasElement,
    hitTest: () => ({ gridId: 1, row: 1, col: 1 }),
    hitTestGrid: () => ({ gridId: 1, row: 1, col: 1 }),
    isPaused: () => paused,
    onFocusEditor: () => {
      focusCalls += 1;
    },
    onMouseInput: (...args) => mouseEvents.push(args),
  });

  try {
    emit('pointerdown', { button: 0, pointerId: 1, pointerType: 'mouse' });
    emit('pointerup', { button: 0, pointerId: 1, pointerType: 'mouse' });
    expect(focusCalls).toBe(1);
    expect(mouseEvents).toHaveLength(2);

    paused = true;
    const pd = emit('pointerdown', { button: 0, pointerId: 2, pointerType: 'mouse' });
    const wh = emit('wheel', { deltaY: 100, deltaX: 0, deltaMode: 0 });
    emit('click', { pointerType: 'mouse' });
    expect(pd.defaultPrevented).toBe(false);
    expect(wh.defaultPrevented).toBe(false);
    expect(focusCalls).toBe(1);
    expect(mouseEvents).toHaveLength(2);
  } finally {
    controller.dispose();
  }
});

test('SessionLifecycle probes /api/health without /api/nvim-config or IDBFS timers and runs checktime on focus', async () => {
  const timers = trackTimers();
  const origWindow = (globalThis as { window?: unknown }).window;
  const origDoc = (globalThis as { document?: unknown }).document;
  const origNow = performance.now.bind(performance);
  let fakeNow = 1000;
  performance.now = () => fakeNow;

  const makeTarget = () => {
    const listeners = new Map<string, Set<() => void>>();
    return {
      addEventListener(type: string, cb: () => void) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(cb);
      },
      removeEventListener(type: string, cb: () => void) {
        listeners.get(type)?.delete(cb);
      },
      dispatchEvent(ev: Event) {
        for (const cb of [...(listeners.get(ev.type) ?? [])]) {
          cb();
        }
        return true;
      },
    };
  };

  const mockWindow = makeTarget();
  const mockDoc = Object.assign(makeTarget(), { visibilityState: 'visible' });
  (globalThis as { window: unknown }).window = mockWindow;
  (globalThis as { document: unknown }).document = mockDoc;

  const countChecktimeRequests = (transport: SpyRpcTransport, startIdx: number): [number, [number, number, string, unknown[]][]] => {
    const decoded = transport.sent
      .slice(startIdx)
      .map((bytes) => decodeMsgpack(bytes) as [number, number, string, unknown[]]);
    const matches = decoded.filter(
      (msg) =>
        msg[2] === 'nvim_exec_lua' &&
        typeof msg[3]?.[0] === 'string' &&
        msg[3][0].includes('checktime'),
    );
    return [matches.length, matches];
  };

  try {
    const requestedUrls: string[] = [];
    const fetchOn = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      requestedUrls.push(url);
      if (url === API_HEALTH_ROUTE) {
        return new Response(
          JSON.stringify({ status: 'ok', workspace_root: '/tmp/ws-on', home_dir: '/tmp/home-on' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const transport = new SpyRpcTransport();
    const { client: sysWs } = createSpySystemWsClient();
    const session = new SessionLifecycle({
      transport,
      systemWsClient: sysWs,
      fetch: fetchOn,
    });

    const probes = await session.probeHost();
    expect(probes.workspaceRoot).toBe('/tmp/ws-on');
    expect(probes.homeDir).toBe('/tmp/home-on');
    expect(requestedUrls).toEqual([API_HEALTH_ROUTE]);

    await session.start(createMockRuntime());
    expect(timers.activeIntervals.size).toBe(0);

    transport.emitReady();
    const attachReq = decodeMsgpack(transport.sent[0]) as [number, number, string, unknown[]];
    transport.emitBytes(encodeMsgpack([1, attachReq[1], null, null]));
    await new Promise((resolve) => setTimeout(resolve, 0));

    // 1. Back-to-back visibilitychange (visible) and focus send exactly one checktime synchronously
    const sentBeforeFirst = transport.sent.length;
    mockDoc.dispatchEvent(new Event('visibilitychange'));
    const [countAfterVis, reqsAfterVis] = countChecktimeRequests(transport, sentBeforeFirst);
    expect(countAfterVis).toBe(1);
    mockWindow.dispatchEvent(new Event('focus'));
    expect(countChecktimeRequests(transport, sentBeforeFirst)[0]).toBe(1);

    // 2. Even after cooldown elapses, a second event is suppressed while the first RPC is still in flight
    fakeNow += 500;
    mockWindow.dispatchEvent(new Event('focus'));
    expect(countChecktimeRequests(transport, sentBeforeFirst)[0]).toBe(1);

    // 3. Once the in-flight RPC settles (and cooldown already elapsed), a later focus triggers again
    transport.emitBytes(encodeMsgpack([1, reqsAfterVis[0][1], null, null]));
    await new Promise((resolve) => setTimeout(resolve, 0));

    const sentBeforeSecond = transport.sent.length;
    mockWindow.dispatchEvent(new Event('focus'));
    const [countSecond, reqsSecond] = countChecktimeRequests(transport, sentBeforeSecond);
    expect(countSecond).toBe(1);

    // 4. Reverse order (focus followed immediately by visibilitychange) also deduplicates
    mockDoc.dispatchEvent(new Event('visibilitychange'));
    expect(countChecktimeRequests(transport, sentBeforeSecond)[0]).toBe(1);

    // 5. Even if RPC settles immediately, duplicate within cooldown window is suppressed
    transport.emitBytes(encodeMsgpack([1, reqsSecond[0][1], null, null]));
    await new Promise((resolve) => setTimeout(resolve, 0));
    fakeNow += 50;
    mockWindow.dispatchEvent(new Event('focus'));
    expect(countChecktimeRequests(transport, sentBeforeSecond)[0]).toBe(1);

    // 6. After cooldown elapses, focus triggers again
    fakeNow += 500;
    mockWindow.dispatchEvent(new Event('focus'));
    expect(countChecktimeRequests(transport, sentBeforeSecond)[0]).toBe(2);

    // 7. dispose() unbinds listeners and leaves no timers
    session.dispose();
    expect(timers.activeIntervals.size).toBe(0);

    fakeNow += 500;
    const sentBeforeDisposed = transport.sent.length;
    mockWindow.dispatchEvent(new Event('focus'));
    mockDoc.dispatchEvent(new Event('visibilitychange'));
    expect(transport.sent.length).toBe(sentBeforeDisposed);
  } finally {
    performance.now = origNow;
    (globalThis as { window?: unknown }).window = origWindow;
    (globalThis as { document?: unknown }).document = origDoc;
    timers.restore();
  }
});

test('LoadingOverlay shows initially, toggles visibility cleanly, and cleans up on dispose()', () => {
  interface MockEl {
    tagName: string;
    className: string;
    hidden: boolean;
    textContent: string;
    children: MockEl[];
    attrs: Record<string, string>;
    removed: boolean;
    setAttribute(name: string, value: string): void;
    getAttribute(name: string): string | null;
    append(...nodes: MockEl[]): void;
    remove(): void;
  }

  const origDoc = (globalThis as { document?: unknown }).document;
  const created: MockEl[] = [];
  (globalThis as { document: unknown }).document = {
    createElement(tag: string): MockEl {
      const el: MockEl = {
        tagName: tag.toUpperCase(),
        className: '',
        hidden: false,
        textContent: '',
        children: [],
        attrs: {},
        removed: false,
        setAttribute(name: string, value: string) {
          this.attrs[name] = value;
        },
        getAttribute(name: string) {
          return this.attrs[name] ?? null;
        },
        append(...nodes: MockEl[]) {
          this.children.push(...nodes);
        },
        remove() {
          this.removed = true;
        },
      };
      created.push(el);
      return el;
    },
  };

  try {
    const overlay = new LoadingOverlay();
    const root = overlay.element as unknown as MockEl;
    expect(overlay.isVisible()).toBe(true);
    expect(root.className).toBe('editor-loading-overlay');
    expect(root.hidden).toBe(false);
    expect(root.getAttribute('role')).toBe('status');
    expect(root.getAttribute('aria-busy')).toBe('true');

    const textEl = created.find((el) => el.className === 'editor-loading-text');
    expect(textEl?.textContent).toBe('Loading Neovim...');

    overlay.hide();
    expect(overlay.isVisible()).toBe(false);
    expect(root.hidden).toBe(true);
    expect(root.getAttribute('aria-busy')).toBe('false');

    overlay.show('Restarting Neovim...');
    expect(overlay.isVisible()).toBe(true);
    expect(root.hidden).toBe(false);
    expect(root.getAttribute('aria-busy')).toBe('true');
    expect(textEl?.textContent).toBe('Restarting Neovim...');

    overlay.dispose();
    expect(overlay.isVisible()).toBe(false);
    expect(root.removed).toBe(true);

    overlay.show();
    expect(overlay.isVisible()).toBe(false);
    expect(root.hidden).toBe(false);
  } finally {
    (globalThis as { document?: unknown }).document = origDoc;
  }
});

test('SessionLifecycle notifies onRedrawFlush on first flush and handles early error/exit before redraw flush', async () => {
  const timers = trackTimers();
  try {
    // 1. First redraw flush invokes onRedrawFlush
    const transport1 = new SpyRpcTransport();
    const core1 = createMockCore();
    core1.process_rpc_stream = () => true;
    let flushCount = 0;
    const session1 = new SessionLifecycle({
      transport: transport1,
      systemWsUrl: false,
      fetch: createQuickProbeFetch('/tmp/ws-flush'),
    });
    const runtime1 = createMockRuntime(core1);
    runtime1.onRedrawFlush = () => {
      flushCount += 1;
    };
    await session1.start(runtime1);
    transport1.emitReady();
    transport1.emitBytes(new Uint8Array([1, 2, 3]));
    expect(flushCount).toBe(1);
    session1.dispose();

    // 2. Early error before ready fires onError without invoking onRedrawFlush
    const transport2 = new SpyRpcTransport();
    let earlyFlushes = 0;
    const errors: string[] = [];
    const session2 = new SessionLifecycle({
      transport: transport2,
      systemWsUrl: false,
      fetch: createQuickProbeFetch('/tmp/ws-early-err'),
      onError: (msg) => errors.push(msg),
    });
    const runtime2 = createMockRuntime();
    runtime2.onRedrawFlush = () => {
      earlyFlushes += 1;
    };
    await session2.start(runtime2);
    transport2.emitError('early init error');
    expect(earlyFlushes).toBe(0);
    expect(errors).toEqual(['early init error']);
    expect(session2.getStatus()).toBe('error');
    session2.dispose();

    // 3. Early exit before ready fires onExit without invoking onRedrawFlush
    const transport3 = new SpyRpcTransport();
    const exits: number[] = [];
    const session3 = new SessionLifecycle({
      transport: transport3,
      systemWsUrl: false,
      fetch: createQuickProbeFetch('/tmp/ws-early-exit'),
      onExit: (code) => exits.push(code),
    });
    const runtime3 = createMockRuntime();
    runtime3.onRedrawFlush = () => {
      earlyFlushes += 1;
    };
    await session3.start(runtime3);
    transport3.emitExit(3);
    expect(earlyFlushes).toBe(0);
    expect(exits).toEqual([3]);
    expect(session3.getStatus()).toBe('exited');
    session3.dispose();
  } finally {
    timers.restore();
  }
});
