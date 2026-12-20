import {
  MsgpackRpcStream,
  encodeRpcNotification,
  encodeRpcRequest,
  encodeRpcResponse,
} from './msgpackRpc';
import { SabStdinChannel } from './sabStdin';
import { VfsMount, gunzipBytes, parseTar } from './vfs';
import { ShadowWasiShim, WasiExitError } from './wasiShim';

export interface WorkerInitMessage {
  type: 'init';
  wasmUrl: string;
  runtimeTarUrl: string;
  stdinSab: SharedArrayBuffer;
  args?: string[];
  env?: Record<string, string>;
}

export type WorkerOutboundMessage =
  | {
      type: 'ready';
      metrics: {
        fetchMs: number;
        untarMs: number;
        wasmCompileMs: number;
        bootStartMs: number;
        totalBootMs: number;
      };
    }
  | { type: 'rpc_response'; msgid: number; error: unknown; result: unknown }
  | { type: 'rpc_redraw'; rawFrame: Uint8Array; params: unknown[] }
  | { type: 'rpc_notification'; method: string; params: unknown[]; rawFrame: Uint8Array }
  | { type: 'rpc_request'; msgid: number; method: string; params: unknown[]; rawFrame: Uint8Array }
  | { type: 'stderr'; text: string }
  | { type: 'exit'; code: number }
  | { type: 'error'; message: string; stack?: string };

interface WorkerScopeLike {
  postMessage: (msg: WorkerOutboundMessage, transfer?: Transferable[]) => void;
  onmessage: ((ev: MessageEvent<WorkerInitMessage>) => void) | null;
}

const workerScope = globalThis as unknown as WorkerScopeLike;
const textDecoder = new TextDecoder();

async function bootWorker(msg: WorkerInitMessage): Promise<void> {
  const bootT0 = performance.now();
  const stdin = SabStdinChannel.fromBuffer(msg.stdinSab);

  const fetchT0 = performance.now();
  const [wasmResp, tarResp] = await Promise.all([
    fetch(msg.wasmUrl),
    fetch(msg.runtimeTarUrl),
  ]);
  if (!wasmResp.ok) {
    throw new Error(`Failed to fetch WASM (${wasmResp.status}): ${msg.wasmUrl}`);
  }
  if (!tarResp.ok) {
    throw new Error(`Failed to fetch runtime tar (${tarResp.status}): ${msg.runtimeTarUrl}`);
  }
  const [wasmBytes, rawTarOrGzBytes] = await Promise.all([
    wasmResp.arrayBuffer(),
    tarResp.arrayBuffer().then((ab) => new Uint8Array(ab)),
  ]);
  const fetchMs = performance.now() - fetchT0;

  const untarT0 = performance.now();
  const isGzip =
    rawTarOrGzBytes.length >= 2 && rawTarOrGzBytes[0] === 0x1f && rawTarOrGzBytes[1] === 0x8b;
  const tarBytes = isGzip ? await gunzipBytes(rawTarOrGzBytes) : rawTarOrGzBytes;
  const tarEntries = parseTar(tarBytes);
  const vfs = new VfsMount();
  vfs.mkdirp('/nvim/home');
  vfs.mkdirp('/tmp');
  vfs.mountTar('/nvim', tarEntries);
  const untarMs = performance.now() - untarT0;

  const compileT0 = performance.now();
  const module = await WebAssembly.compile(wasmBytes);
  const wasmCompileMs = performance.now() - compileT0;

  const rpcStream = new MsgpackRpcStream({
    onResponse: (msgid, error, result) => {
      workerScope.postMessage({ type: 'rpc_response', msgid, error, result });
    },
    onRedrawFrame: (rawFrame, params) => {
      const copy = rawFrame.slice();
      workerScope.postMessage(
        { type: 'rpc_redraw', rawFrame: copy, params },
        [copy.buffer],
      );
    },
    onNotification: (method, params, rawFrame) => {
      const copy = rawFrame.slice();
      workerScope.postMessage(
        { type: 'rpc_notification', method, params, rawFrame: copy },
        [copy.buffer],
      );
    },
    onRequest: (msgid, method, params, rawFrame) => {
      const copy = rawFrame.slice();
      workerScope.postMessage(
        { type: 'rpc_request', msgid, method, params, rawFrame: copy },
        [copy.buffer],
      );
    },
    onDecodeError: (error) => {
      const errMsg = error instanceof Error ? error.message : String(error);
      workerScope.postMessage({ type: 'stderr', text: `[rpc decode error] ${errMsg}\n` });
    },
  });

  const shim = new ShadowWasiShim({
    vfs,
    preopens: ['/nvim', '/tmp'],
    args: msg.args ?? ['nvim', '--embed', '-u', 'NORC', '--noplugin', '-i', 'NONE', '-n'],
    env: {
      VIMRUNTIME: '/nvim/runtime',
      HOME: '/nvim/home',
      TERM: 'xterm-256color',
      TMPDIR: '/tmp',
      ...(msg.env ?? {}),
    },
    stdin,
    onStdout: (chunk) => {
      rpcStream.push(chunk);
    },
    onStderr: (chunk) => {
      workerScope.postMessage({
        type: 'stderr',
        text: textDecoder.decode(chunk),
      });
    },
    onExit: (code) => {
      workerScope.postMessage({ type: 'exit', code });
    },
  });

  const instance = await WebAssembly.instantiate(module, shim.imports);
  const exports = instance.exports as {
    memory?: WebAssembly.Memory;
    _start?: () => void;
  };
  if (!exports.memory || typeof exports._start !== 'function') {
    throw new Error('WASM module missing required memory or _start export');
  }
  shim.bindMemory(exports.memory);

  const bootStartMs = performance.now() - compileT0;
  const totalBootMs = performance.now() - bootT0;

  // Post ready right before entering the synchronous _start() event loop,
  // and notify main thread if _start() exits or traps.
  workerScope.postMessage({
    type: 'ready',
    metrics: {
      fetchMs,
      untarMs,
      wasmCompileMs,
      bootStartMs,
      totalBootMs,
    },
  });

  try {
    exports._start();
  } catch (err) {
    if (err instanceof WasiExitError) {
      return;
    }
    throw err;
  }
}

workerScope.onmessage = (ev: MessageEvent<WorkerInitMessage>) => {
  const msg = ev.data;
  if (!msg || msg.type !== 'init') {
    return;
  }
  void bootWorker(msg).catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    const stack = err instanceof Error ? err.stack : undefined;
    workerScope.postMessage({ type: 'error', message, stack });
  });
};

export { encodeRpcNotification, encodeRpcRequest, encodeRpcResponse };
